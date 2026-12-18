#!/bin/bash
# 发布或回滚 Wizstar 正式实例：把 master 的运行包装进 releases/<提交>，原子切换 app 链接，重启 API 并核对新进程已在服务新版本，
# 再通知 worker 换版。worker 收到 SIGHUP 后不再认领排队的任务，手上没有任务时退出，由 launchd 按新版本拉起，在跑的任务不被打断。
# 用法：deploy/wizstar/deploy.sh <提交> [wizstar-radar.tar.gz]
#   releases/<提交> 不存在时要给运行包（fetch-artifact.sh 的输出），并核对该提交在 master 上；已存在时只切换（回滚）。
set -euo pipefail
NAME="${1:?用法：deploy.sh <提交> [wizstar-radar.tar.gz]}"
TAR="${2:-}"
REPO="${WIZSTAR_REPO:-BrickerP/commercial-grab}"
ROOT="$HOME/.local/share/wizstar-radar"
REL="$ROOT/releases/$NAME"
JOB="gui/$(id -u)/com.wizstar.radar.api"
WORKER="gui/$(id -u)/com.wizstar.radar.worker"
BASE="http://127.0.0.1:8792"
pid() { { launchctl print "$JOB" 2>/dev/null || true; } | awk '$1 == "pid" && $2 == "=" { print $3; exit }'; }
asset() { grep -o 'assets/index-[A-Za-z0-9_-]*\.js' | head -1; }

[[ "$NAME" =~ ^[A-Za-z0-9._-]+$ && "$NAME" != .* ]] || { echo "版本目录名不合法：$NAME" >&2; exit 1; }
launchctl print "$WORKER" >/dev/null 2>&1 || { echo "worker 作业没有装，先按 docs/reference/operations.md「本机部署」装好" >&2; exit 1; }
if [ ! -d "$REL" ]; then
  [[ "$NAME" =~ ^[0-9a-f]{40}$ ]] || { echo "$REL 不存在；发布新版本要写完整的 40 位提交" >&2; exit 1; }
  [ -f "$TAR" ] || { echo "$REL 不存在，要给运行包路径" >&2; exit 1; }
  ON="$(gh api "repos/$REPO/compare/$NAME...master" --jq .status)"
  [ "$ON" = identical ] || [ "$ON" = ahead ] || { echo "$NAME 不在 master 上（${ON}），正式实例只跑 master 的运行包" >&2; exit 1; }
  GOT="$(tar -xzOf "$TAR" ./COMMIT | tr -d '\n')"
  [ "$GOT" = "$NAME" ] || { echo "运行包的 COMMIT 是 ${GOT}，不是 $NAME" >&2; exit 1; }
  rm -rf "$REL.partial"
  mkdir "$REL.partial"
  tar -xzf "$TAR" -C "$REL.partial"
  [ -f "$REL.partial/apps/api/dist/main.js" ] && [ -f "$REL.partial/apps/api/dist/worker.js" ] && [ -f "$REL.partial/apps/web/dist/index.html" ] \
    || { echo "运行包缺 API、worker 或网页产物" >&2; exit 1; }
  mv "$REL.partial" "$REL"
fi

PREV="$(basename "$(readlink "$ROOT/app" || echo 无)")"
OLD="$(pid)"
# rename(2) 原子替换链接本身。ln -sfn 是先删后建，中间有一刻没有 app；mv -f 会把新链接挪进旧链接指向的目录。
node -e '
const fs = require("fs");
const [target, link] = process.argv.slice(1);
try { fs.unlinkSync(link + ".next"); } catch (e) { if (e.code !== "ENOENT") throw e; }
fs.symlinkSync(target, link + ".next");
fs.renameSync(link + ".next", link);
' "$REL" "$ROOT/app"
# 先重启 API：新版本的 DDL 在这时执行，worker 换到新版本之前库结构已经就绪
launchctl kickstart -k "$JOB"

NEW=""
for _ in $(seq 1 45); do
  sleep 2
  NEW="$(pid)"
  if [ -n "$NEW" ] && [ "$NEW" != "$OLD" ] && curl -fs -o /dev/null "$BASE/api/health"; then break; fi
  NEW=""
done
[ -n "$NEW" ] || { echo "90 秒内没有起来，看 ~/.local/share/wizstar-radar/logs/api.log。回滚：$0 $PREV" >&2; exit 1; }
WANT="$(asset <"$REL/apps/web/dist/index.html" || true)"
LIVE="$(curl -fsS "$BASE/" | asset || true)"
[ -n "$WANT" ] && [ "$WANT" = "$LIVE" ] || { echo "首页引用 ${LIVE:-无}，运行包里是 ${WANT:-无}" >&2; exit 1; }
echo "已切到 ${NAME}：API PID ${NEW}，首页脚本 $WANT"
# 作业已装好时只有一种失败：worker 此刻没有进程（刚退出、等 launchd 拉起），拉起来就是新版本
if launchctl kill SIGHUP "$WORKER" 2>/dev/null; then
  echo "已通知 worker 换版：手上没有任务时换到新版本，任务页「任务进程」一行显示它的版本"
else
  echo "worker 此刻没有在运行，launchd 拉起时就是新版本"
fi
echo "上一版 ${PREV}，回滚：$0 $PREV"
