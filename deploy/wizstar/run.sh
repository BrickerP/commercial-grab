#!/bin/bash
# Wizstar 正式实例的启动脚本，API 与 worker 共用。launchd 作业 com.wizstar.radar.api 与 com.wizstar.radar.worker
# （模板 deploy/wizstar/com.wizstar.radar.api.plist、deploy/wizstar/com.wizstar.radar.worker.plist）执行装在
# ~/.config/wizstar-radar/run.sh 的副本；deploy/wizstar/preview.sh 用环境变量覆盖运行包目录、端口和开关，用它起预览的 API 进程。
# 凭据只从本机受控文件读进本进程环境，不打印、不落盘。
# 用法：run.sh api | run.sh worker
set -euo pipefail
case "${1:-}" in
  api) MAIN=dist/main.js ;;
  worker) MAIN=dist/worker.js ;;
  *) echo "用法：run.sh api | run.sh worker" >&2; exit 64 ;;
esac
ROOT="$HOME/.local/share/wizstar-radar"
# 按启动时 app 链接指向的版本目录解析成真实路径：worker 换版前用旧版本跑完手上的任务，
# 期间 app 链接已经指向新版本，提示词和评测文件不能跟着换。
APP="$(cd "${WIZSTAR_APP:-$ROOT/app}" && pwd -P)"
set -a
# Monid 与模型的 Key、端点和模型名
. "$HOME/.config/medo-radar/local.env"
# ClickHouse 连接、会话签名、首个管理员、日报令牌
. "$HOME/.config/wizstar-radar/prod.env"
set +a
# PORT、MEDO_RADAR_AUTO_DDL 和网页相关的只有 API 读，MEDO_RADAR_SCHEDULER 只有 worker 读
export NODE_ENV=production MEDO_RADAR_HOST=127.0.0.1 PORT="${PORT:-8792}" \
  MEDO_RADAR_SCHEDULER="${MEDO_RADAR_SCHEDULER:-1}" MEDO_RADAR_AUTO_DDL="${MEDO_RADAR_AUTO_DDL:-1}" \
  MEDO_RADAR_COOKIE_SECURE="${MEDO_RADAR_COOKIE_SECURE:-1}" MEDO_RADAR_TRUST_PROXY=0 MEDO_RADAR_CLIENT_IP_HEADER=cf-connecting-ip \
  MEDO_RADAR_DDL_DIR="$APP/apps/api/ddl" MEDO_RADAR_PROMPT_DIR="$APP/apps/api/prompts" MEDO_RADAR_EVAL_DIR="$APP/apps/api/evals" \
  MEDO_RADAR_WEB_DIST="$APP/apps/web/dist" MEDO_RADAR_BACKUP_DISK=backups \
  MEDO_RADAR_BACKUP_DIR="$ROOT/backups" MEDO_RADAR_BACKUP_COPY_DIR="$ROOT/backups-copy"
cd "$APP/apps/api"
exec /opt/homebrew/bin/node --max-http-header-size=65536 "$MAIN"
