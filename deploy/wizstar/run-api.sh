#!/bin/bash
# Wizstar 正式实例的启动脚本。launchd 作业 com.wizstar.radar.api（模板 deploy/wizstar/com.wizstar.radar.api.plist）
# 执行装在 ~/.config/wizstar-radar/run-api.sh 的副本；deploy/wizstar/preview.sh 用环境变量覆盖运行包目录、端口和开关，
# 用它起预览进程。凭据只从本机受控文件读进本进程环境，不打印、不落盘。
set -euo pipefail
ROOT="$HOME/.local/share/wizstar-radar"
APP="${WIZSTAR_APP:-$ROOT/app}"
set -a
# Monid 与模型的 Key、端点和模型名
. "$HOME/.config/medo-radar/local.env"
# ClickHouse 连接、会话签名、首个管理员、日报令牌
. "$HOME/.config/wizstar-radar/prod.env"
set +a
export NODE_ENV=production MEDO_RADAR_HOST=127.0.0.1 PORT="${PORT:-8792}" \
  MEDO_RADAR_SCHEDULER="${MEDO_RADAR_SCHEDULER:-1}" MEDO_RADAR_AUTO_DDL="${MEDO_RADAR_AUTO_DDL:-1}" \
  MEDO_RADAR_COOKIE_SECURE="${MEDO_RADAR_COOKIE_SECURE:-1}" MEDO_RADAR_TRUST_PROXY=0 MEDO_RADAR_CLIENT_IP_HEADER=cf-connecting-ip \
  MEDO_RADAR_DDL_DIR="$APP/apps/api/ddl" MEDO_RADAR_PROMPT_DIR="$APP/apps/api/prompts" MEDO_RADAR_EVAL_DIR="$APP/apps/api/evals" \
  MEDO_RADAR_WEB_DIST="$APP/apps/web/dist" MEDO_RADAR_BACKUP_DISK=backups \
  MEDO_RADAR_BACKUP_DIR="$ROOT/backups" MEDO_RADAR_BACKUP_COPY_DIR="$ROOT/backups-copy"
cd "$APP/apps/api"
exec /opt/homebrew/bin/node --max-http-header-size=65536 dist/main.js
