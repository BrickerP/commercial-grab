#!/bin/bash
# 确认 Wizstar 正式实例没有在跑的任务。进程启动时会把库里仍标着运行中的任务记为失败
# （apps/api/src/tasks/tasks.service.ts 的 sweepInterrupted），所以重启正式实例、或在同一个库上起预览进程之前先查一次。
# 管理员账号从 prod.env 读进子进程，不打印。退出码：0 空闲，1 有任务在跑，2 查不了。
set -euo pipefail
(
  set -a
  . "$HOME/.config/wizstar-radar/prod.env"
  set +a
  WIZSTAR_PORT="${WIZSTAR_PORT:-8792}" node --input-type=module - <<'JS'
const base = `http://127.0.0.1:${process.env.WIZSTAR_PORT}`;
try {
  const login = await fetch(`${base}/api/admin/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ user: process.env.MEDO_RADAR_ADMIN_USER, password: process.env.MEDO_RADAR_ADMIN_PASSWORD }),
  });
  if (!login.ok) throw new Error(`登录返回 HTTP ${login.status}`);
  const cookie = login.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  const res = await fetch(`${base}/api/admin/tasks?limit=1`, { headers: { cookie } });
  if (!res.ok) throw new Error(`任务列表返回 HTTP ${res.status}`);
  const { running } = await res.json();
  if (running.length) {
    console.error(`正式实例正在跑：${running.join('、')}`);
    process.exit(1);
  }
  console.log('正式实例没有在跑的任务');
} catch (e) {
  console.error(`查不了 ${base} 的任务：${e.cause?.code ?? e.message}`);
  process.exit(2);
}
JS
)
