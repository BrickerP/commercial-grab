#!/usr/bin/env python3
"""
MeDo 雷达简报分发：把雷达已经生成好的日报写进 KU，再往如流群推一条要点；每周三另推一条周报（网页链接 + HTML 下载链接）。

在开发机上跑：雷达所在的 AWS 集群访问不到 KU，雷达网页又挂了登录，所以这里直接用只读账号读 ClickHouse 里的简报，
不调模型、不改雷达的数据。KU 用 ku-doc-manage 的 CLI，如流用电子小 MeDo（原名电子林师傅）这个如流应用的身份发消息。

  radar_dist.py run [--day YYYY-MM-DD] [--force]   定时任务入口：缺什么补什么，已经做过的跳过
  radar_dist.py preview [--day YYYY-MM-DD]          只打印 KU 正文与群消息，不写不发

--day 是北京时间的「今天」：日报统计的是前一天；周三另推上周三到本周二的周报（雷达网页「周报」页，正文是模型写的 HTML，只在雷达里存，不写 KU）。
"""
import argparse
import base64
import datetime as dt
import hashlib
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

HOME = Path.home()
CONFIG = HOME / ".config/medo-radar"
STATE = HOME / ".local/state/medo-radar-dist/state.json"
KU_BIN = HOME / ".claude/skills/ku-doc-manage/bin/ku"
BRIDGE_CONFIG = HOME / ".infoflow-agent-bridge/config.yaml"
INFOFLOW = "https://api.im.baidu.com"
CST = dt.timezone(dt.timedelta(hours=8))

# KU 目录（MeDo 雷达，2026-11-12 起在组织知识库 d_kyvU8t2G）。文档 id 不是秘密，写在这里；要换位置时改 dist.env
DEFAULTS = {
    "KU_USERNAME": "zhangbaolin",
    "KU_GROUP": "v-C2neowkw",
    "KU_REPO": "d_kyvU8t2G",
    "KU_HOME": "LIPeh4v3LRZbr8",
    "KU_LATEST_DAILY": "98ZhEg3m9c2QHF",
    "KU_ARCHIVE_DAILY": "Itn2b41sZ_qrRd",
    "RADAR_URL": "https://radar.dev.medo.dev",
    "GROUP_ID": "12912940",
    "ADMIN": "zhangbaolin",
    "PUSH_AFTER": "09:00",
    "GIVE_UP_AFTER": "10:00",
}
SIGNAL_ORDER = ["产品动作", "领域事件", "可学做法", "需求", "卡点", "口碑"]
MSG_LIMIT = 2000


class Retry(Exception):
    """简报还没生成：这轮先不做，下一轮定时再来。"""


def load_env(path):
    out = {}
    if path.exists():
        for line in path.read_text().splitlines():
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                out[k.strip()] = v.strip()
    return out


def settings():
    s = dict(DEFAULTS)
    s.update(load_env(CONFIG / "dist.env"))
    s.update(load_env(CONFIG / "reader.env"))
    return s


# ---------- ClickHouse（只读账号） ----------
def ch(cfg, sql):
    url = f"https://{cfg['MEDO_RADAR_CH_HOST']}:{cfg.get('MEDO_RADAR_CH_PORT', '8443')}/?database={cfg.get('MEDO_RADAR_CH_DB', 'medo_radar')}"
    auth = base64.b64encode(f"{cfg['MEDO_RADAR_CH_USER']}:{cfg['MEDO_RADAR_CH_PASS']}".encode()).decode()
    req = urllib.request.Request(url, data=(sql + " FORMAT JSONEachRow").encode(), headers={"Authorization": "Basic " + auth})
    last = None
    for i in range(3):   # ClickHouse Cloud 偶发 TLS 握手失败，重试即可
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                return [json.loads(x) for x in r.read().decode().splitlines() if x.strip()]
        except urllib.error.HTTPError as e:
            raise RuntimeError(f"ClickHouse {e.code}: {e.read().decode()[:300]}") from None
        except OSError as e:
            last = e
            time.sleep(3 * (i + 1))
    raise RuntimeError(f"ClickHouse 连不上：{last}")


def report(cfg, kind, period_start):
    rows = ch(cfg, f"""SELECT report_type, period_start, argMax(period_end, built_at) AS period_end, argMax(summary_md, built_at) AS summary_md,
        argMax(stats, built_at) AS stats, max(built_at) AS built_last FROM reports_public
        WHERE report_type = '{kind}' AND period_start = '{period_start}' GROUP BY report_type, period_start""")
    if not rows or not rows[0]["summary_md"].strip():
        return None
    r = rows[0]
    r["stats"] = json.loads(r["stats"]) if isinstance(r["stats"], str) else r["stats"]
    return r


def periods(day):
    """北京时间的某一天 → 要发的日报（前一天）与周报（周三才发，统计上周三到本周二，id 用上周三的日期）。"""
    daily = (day - dt.timedelta(days=1)).isoformat()
    weekly = (day - dt.timedelta(days=7)).isoformat() if day.weekday() == 2 else None
    return daily, weekly


def weekly_report(cfg, week_start):
    """雷达周报的最新版（只读账号读 weekly_reports；不取正文，推送只要标题、一句话和统计范围）。"""
    rows = ch(cfg, f"""SELECT doc_id, title, headline, period_start, period_end, version FROM weekly_reports
        WHERE doc_id = 'w-{week_start}' ORDER BY version DESC LIMIT 1""")
    return rows[0] if rows and rows[0]["headline"].strip() else None


def cn_date(s):
    d = dt.date.fromisoformat(s[:10])
    return f"{d.month} 月 {d.day} 日"


# ---------- 渲染 ----------
def topic_links(cfg, ids):
    """话题要点在雷达网页上要登录才看得到：KU 和群里改成链到这个话题最有代表性的那条原文，并带上条数与人数。"""
    if not ids:
        return {}
    inlist = ",".join("'" + re.sub(r"[^A-Za-z0-9_-]", "", i) + "'" for i in ids)
    rows = ch(cfg, f"""SELECT t.topic_id AS topic_id, t.title AS title, t.c AS c, t.p AS p, m.url AS url FROM
        (SELECT topic_id, if(argMax(title_override, updated_at) != '', argMax(title_override, updated_at), argMax(title, updated_at)) AS title,
                argMax(mention_count, updated_at) AS c, argMax(author_count, updated_at) AS p, arrayElement(argMax(sample_ids, updated_at), 1) AS s
         FROM topics WHERE topic_id IN ({inlist}) GROUP BY topic_id) AS t
        LEFT JOIN (SELECT concat(platform, ':', external_id) AS k, any(url) AS url FROM mentions
                   WHERE (platform, external_id) IN (SELECT splitByChar(':', s)[1], substring(s, position(s, ':') + 1) FROM
                     (SELECT arrayElement(argMax(sample_ids, updated_at), 1) AS s FROM topics WHERE topic_id IN ({inlist}) GROUP BY topic_id)) GROUP BY k) AS m
        ON m.k = t.s""")
    return {r["topic_id"]: r for r in rows}


def highlight_lines(cfg, stats, md_link):
    hs = stats.get("highlights") or []
    topics = topic_links(cfg, [h["topic_id"] for h in hs if h.get("topic_id")])
    out = []
    for h in hs:
        text = h["text"].strip()
        if h.get("url"):
            out.append(f"- {text} {md_link('原文', h['url'])}")
        elif h.get("topic_id") and h["topic_id"] in topics:
            t = topics[h["topic_id"]]
            tail = f"（{t['c']} 条 / {t['p']} 人）"
            out.append(f"- {text}{tail} {md_link('原文示例', t['url'])}" if t.get("url") else f"- {text}{tail}")
        else:
            out.append(f"- {text}")
    return out


def counts_line(stats):
    c = stats.get("counts") or {}
    sig = c.get("signals") or {}
    parts = [f"{k} {sig[k]}" for k in SIGNAL_ORDER if sig.get(k)]
    return f"抓到 {c.get('total', 0)} 条，相关 {c.get('relevant', 0)} 条，有用 {c.get('useful', 0)} 条" + (f"（{'、'.join(parts)}）" if parts else "") + "。"


def period_text(r):
    s, e = str(r["period_start"])[:10], str(r["period_end"])[:10]
    return cn_date(s) if s == e else f"{cn_date(s)} ～ {cn_date(e)}"


def ku_body(cfg, r, kind, links):
    """KU 正文：标题、要点、数量、简报全文、往期入口。不带花费。"""
    stats = r["stats"]
    name = "日报" if kind == "daily" else "周报"
    md = lambda label, url: f"[{label}]({url})"
    lines = [f"# MeDo 雷达 · {name} · {period_text(r)}", "",
             f"统计范围：{period_text(r)}（UTC）。数据来自 X、Reddit、Hacker News、Product Hunt 和各产品的更新页与博客。", "",
             f"## {stats.get('headline', '').strip()}", ""]
    lines += highlight_lines(cfg, stats, md) + ["", counts_line(stats), ""]
    body = re.sub(r"^## ", "### ", r["summary_md"].strip(), flags=re.M)
    lines += ["## 完整简报", "", body, "", "---", ""]
    nav = [f"往期：{md('日报归档', links['archive_daily'])}"] if links.get("archive_daily") else []
    if links.get("home"):
        nav.append(md("关于 MeDo 雷达", links["home"]))
    lines.append("　".join(nav))
    return "\n".join(lines).strip() + "\n"


def group_message(cfg, daily, daily_url):
    """如流 Markdown 消息：标题 + 要点 + KU 全文链接，控制在 2000 字以内。"""
    md = lambda label, url: f"[{label}]({url})"
    head = f"**MeDo 雷达日报 · {period_text(daily)}**\n{daily['stats'].get('headline', '').strip()}"
    tail = [f"全文：{md('KU 最新日报', daily_url)}"]
    items = highlight_lines(cfg, daily["stats"], md)
    while items:
        msg = "\n".join([head, "", *items, "", *tail])
        if len(msg) <= MSG_LIMIT:
            return msg
        items = items[:-1]
    return "\n".join([head, "", *tail])[:MSG_LIMIT]


def weekly_urls(cfg, w):
    base = cfg["RADAR_URL"].rstrip("/")
    return f"{base}/weekly/{w['doc_id']}", f"{base}/api/weekly/{w['doc_id']}/download"


def weekly_message(cfg, w):
    """周三推给群的周报：标题、一句话、网页（带一键长截图）和 HTML 下载。机器人不能发文件，所以给下载链接。"""
    page, download = weekly_urls(cfg, w)
    return "\n".join([f"**MeDo 雷达周报 · {period_text(w)}**", w["headline"].strip(), "",
                      f"在线阅读（页面右上角可一键长截图）：{page}", f"下载 HTML 文件：{download}"])[:MSG_LIMIT]


# ---------- KU ----------
def ku(cfg, *args):
    env = dict(os.environ, SANDBOX_USERNAME=cfg["KU_USERNAME"], KU_USERNAME=cfg["KU_USERNAME"])
    p = subprocess.run([str(KU_BIN), *args], capture_output=True, text=True, env=env, timeout=180)
    out = p.stdout
    start = out.find("{")   # CLI 先打几行 [DEBUG]，JSON 在后面
    try:
        data = json.loads(out[start:]) if start >= 0 else {}
    except json.JSONDecodeError:
        data = {}
    if p.returncode != 0 or not data.get("success", data.get("status") == 200):
        raise RuntimeError(f"ku {args[0]} 失败：{(p.stderr or out)[-400:]}")
    return data.get("result") or {}


def ku_children(cfg, parent):
    r = ku(cfg, "query-repo-dir", "--repo-id", cfg["KU_REPO"], "--parent-doc-id", parent)
    return {c["name"]: c for c in r.get("data", [])}


def ku_ensure(cfg, parent, title, placeholder):
    """父目录下按标题找文档，没有就建。建文档要带内容：空文档模式建出来的之后覆盖不进去。"""
    found = ku_children(cfg, parent).get(title)
    if found:
        return found["docGuid"], found["url"]
    try:
        r = ku(cfg, "create-doc", "--repo-id", cfg["KU_REPO"], "--parent-doc-id", parent, "--title", title,
               "--create-mode", "content", "--content", placeholder, "--username", cfg["KU_USERNAME"])
    except RuntimeError:
        r = {}
    if r.get("docGuid"):
        return r["docGuid"], r.get("url") or ku_url(cfg, r["docGuid"])
    # 接口偶尔返回解析失败但其实建成了：重查一次，不重复建（目录接口有几秒延迟，等一下再查）
    time.sleep(5)
    found = ku_children(cfg, parent).get(title)
    if found:
        return found["docGuid"], found["url"]
    raise RuntimeError(f"KU 建文档失败：{title} {json.dumps(r, ensure_ascii=False)[:200]}")


def ku_cover(cfg, doc_id, markdown):
    ku(cfg, "edit-mdsl-content", "--doc-id", doc_id, "--username", cfg["KU_USERNAME"],
       "--operation", json.dumps({"mode": "cover", "markdown": markdown}, ensure_ascii=False))
    ku(cfg, "publish-doc", "--doc-id", doc_id, "--username", cfg["KU_USERNAME"])


def ku_url(cfg, doc_id):
    return f"https://ku.baidu-int.com/knowledge/HFVrC7hq1Q/{cfg['KU_GROUP']}/{cfg['KU_REPO']}/{doc_id}"


def archive_dirs(cfg, st):
    """日报归档目录：dist.env 里配了就用，没配按标题在首页下面找或建，记进状态。"""
    st.setdefault("dirs", {})
    if not cfg.get("KU_ARCHIVE_DAILY"):
        cfg["KU_ARCHIVE_DAILY"] = st["dirs"].get("KU_ARCHIVE_DAILY") or ku_ensure(cfg, cfg["KU_HOME"], "日报归档", "MeDo 雷达每天的日报，按月分目录。")[0]
        st["dirs"]["KU_ARCHIVE_DAILY"] = cfg["KU_ARCHIVE_DAILY"]


def publish_ku(cfg, st, r):
    """写一篇日报归档、再整篇覆盖「最新日报」。返回最新那篇与归档那篇的链接。"""
    archive_dirs(cfg, st)
    start = str(r["period_start"])[:10]
    links = {"archive_daily": ku_url(cfg, cfg["KU_ARCHIVE_DAILY"]), "home": ku_url(cfg, cfg["KU_HOME"])}
    body = ku_body(cfg, r, "daily", links)
    month_dir = st["dirs"].get("m:" + start[:7]) or ku_ensure(cfg, cfg["KU_ARCHIVE_DAILY"], start[:7], f"{start[:7]} 的日报。")[0]
    st["dirs"]["m:" + start[:7]] = month_dir
    doc, _ = ku_ensure(cfg, month_dir, f"MeDo 雷达日报 · {start}", "生成中")
    ku_cover(cfg, doc, body)
    ku_cover(cfg, cfg["KU_LATEST_DAILY"], body)
    return ku_url(cfg, cfg["KU_LATEST_DAILY"]), ku_url(cfg, doc)


# ---------- 如流 ----------
def bridge_app(cfg):
    """电子小 MeDo 的如流应用凭据在桥接配置里，只读进内存。"""
    vals = {}
    for line in BRIDGE_CONFIG.read_text().splitlines():
        m = re.match(r"^\s*(appId|appSecret)\s*:\s*['\"]?([^'\"#\s]+)", line)
        if m:
            vals[m.group(1)] = m.group(2)
    if len(vals) != 2:
        raise RuntimeError("桥接配置里没有 appId / appSecret")
    return vals["appId"], vals["appSecret"]


def infoflow_token(cfg):
    key, secret = bridge_app(cfg)
    body = json.dumps({"app_key": key, "app_secret": hashlib.md5(secret.encode()).hexdigest()}).encode()
    req = urllib.request.Request(INFOFLOW + "/api/v1/auth/app_access_token", data=body, headers={"Content-Type": "application/json; charset=utf-8"})
    with urllib.request.urlopen(req, timeout=30) as r:
        d = json.loads(r.read().decode())
    tok = (d.get("data") or {}).get("app_access_token") or d.get("app_access_token")
    if not tok:
        raise RuntimeError(f"如流取 token 失败：{d.get('code')} {str(d.get('msg', ''))[:100]}")
    return "Bearer-" + tok


def infoflow_post(path, token, payload):
    req = urllib.request.Request(INFOFLOW + path, data=json.dumps(payload, ensure_ascii=False).encode(),
                                 headers={"Authorization": token, "Content-Type": "application/json; charset=utf-8"})
    with urllib.request.urlopen(req, timeout=30) as r:
        d = json.loads(r.read().decode())
    code = d.get("code", d.get("errcode"))
    if code not in ("ok", 0, "0", None):
        raise RuntimeError(f"如流发送失败：{json.dumps(d, ensure_ascii=False)[:300]}")
    return d


def send_group(cfg, text):
    token = infoflow_token(cfg)
    return infoflow_post("/api/v1/robot/msg/groupmsgsend", token, {"message": {
        "header": {"toid": int(cfg["GROUP_ID"]), "totype": "GROUP", "msgtype": "MD", "clientmsgid": int(time.time() * 1000), "role": "robot"},
        "body": [{"type": "MD", "content": text}]}})


def notify_admin(cfg, text):
    try:
        token = infoflow_token(cfg)
        infoflow_post("/api/v1/app/message/send", token, {"touser": cfg["ADMIN"], "msgtype": "text", "text": {"content": text[:1800]}})
    except Exception as e:   # 通知失败只记日志，不掩盖原来的错误
        print(f"通知管理员失败：{e}", file=sys.stderr)


# ---------- 状态与入口 ----------
def load_state():
    return json.loads(STATE.read_text()) if STATE.exists() else {}


def save_state(st):
    STATE.parent.mkdir(parents=True, exist_ok=True)
    tmp = STATE.with_suffix(".tmp")
    tmp.write_text(json.dumps(st, ensure_ascii=False, indent=1))
    tmp.replace(STATE)


def hhmm(s):
    h, m = s.split(":")
    return int(h) * 60 + int(m)


def run(cfg, day, now, force=False):
    st = load_state()
    done = st.setdefault("done", {})
    daily_ps, weekly_ps = periods(day)
    minute = now.hour * 60 + now.minute
    missing = []

    d = report(cfg, "daily", daily_ps)
    if not d:
        missing.append(f"日报（{daily_ps}）")
    else:
        key = f"daily:{daily_ps}"
        if key not in done or force:
            latest, archive = publish_ku(cfg, st, d)
            done[key] = {"latest": latest, "archive": archive, "at": now.isoformat(timespec="seconds")}
            save_state(st)
            print(f"KU 已更新 {key}：{archive}")
        push_key = f"push:{day.isoformat()}"
        if push_key not in done and minute >= hhmm(cfg["PUSH_AFTER"]):
            msg = group_message(cfg, d, done[key]["latest"])
            send_group(cfg, msg)
            done[push_key] = {"at": now.isoformat(timespec="seconds"), "chars": len(msg)}
            save_state(st)
            print(f"已推送到群 {cfg['GROUP_ID']}（{len(msg)} 字）")

    # 周三：周报由雷达的 morning 流水线在日报之后生成；生成好了单独推一条，日报先到的话不等它
    if weekly_ps:
        w = weekly_report(cfg, weekly_ps)
        wkey = f"weekly-push:{weekly_ps}"
        if not w:
            missing.append(f"周报（{weekly_ps}）")
        elif wkey not in done and minute >= hhmm(cfg["PUSH_AFTER"]):
            msg = weekly_message(cfg, w)
            send_group(cfg, msg)
            done[wkey] = {"at": now.isoformat(timespec="seconds"), "version": w["version"]}
            save_state(st)
            print(f"周报已推送到群 {cfg['GROUP_ID']}：{w['doc_id']}")

    if missing:
        late_key = f"late:{day.isoformat()}"
        if minute >= hhmm(cfg["GIVE_UP_AFTER"]) and late_key not in done:
            notify_admin(cfg, f"MeDo 雷达分发：{day.isoformat()} 到 {cfg['GIVE_UP_AFTER']} 还没等到{'、'.join(missing)}，对应的群消息没有发。查一下雷达 morning 流水线的 digest / weekly_report 任务。")
            done[late_key] = {"at": now.isoformat(timespec="seconds")}
            save_state(st)
        raise Retry("还没生成：" + "、".join(missing))


def preview(cfg, day):
    daily_ps, weekly_ps = periods(day)
    links = {"archive_daily": ku_url(cfg, cfg.get("KU_ARCHIVE_DAILY") or "日报归档"), "home": ku_url(cfg, cfg["KU_HOME"])}
    d = report(cfg, "daily", daily_ps)
    if d:
        print("=" * 20, "KU 日报", "=" * 20)
        print(ku_body(cfg, d, "daily", links))
        msg = group_message(cfg, d, ku_url(cfg, cfg["KU_LATEST_DAILY"]))
        print("=" * 20, f"群消息（{len(msg)} 字）", "=" * 20)
        print(msg)
    else:
        print(f"日报 {daily_ps} 还没生成")
    if weekly_ps:
        w = weekly_report(cfg, weekly_ps)
        print("=" * 20, "周报群消息", "=" * 20)
        print(weekly_message(cfg, w) if w else f"周报 w-{weekly_ps} 还没生成")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("cmd", choices=["run", "preview"])
    ap.add_argument("--day", help="北京时间的日期，默认今天")
    ap.add_argument("--force", action="store_true", help="已经写过的 KU 日报也重写一遍（不会重复推群）")
    a = ap.parse_args()
    cfg = settings()
    now = dt.datetime.now(CST)
    day = dt.date.fromisoformat(a.day) if a.day else now.date()
    if a.cmd == "preview":
        preview(cfg, day)
        return 0
    try:
        run(cfg, day, now, a.force)
    except Retry as e:
        print(e)
        return 0
    except Exception as e:
        st = load_state()
        key = f"error:{day.isoformat()}"
        if key not in st.setdefault("done", {}):
            notify_admin(cfg, f"MeDo 雷达分发出错（{day.isoformat()}）：{str(e)[:600]}。群里没有发半成品，修好后会在下一轮自动补。")
            st["done"][key] = {"at": now.isoformat(timespec="seconds")}
            save_state(st)
        print(f"出错：{e}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
