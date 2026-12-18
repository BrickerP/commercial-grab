#!/bin/bash
# 用候选运行包在本机起一个预览用的 API 进程，连正式库看界面改动：关闭启动建表，只监听 127.0.0.1。
# 预览不起 worker，不跑任务，也不改正式实例的任务状态。
# 预览和正式实例用同一个库，只能用来读：不记跟进进度、不改策略和预算、不手动跑任务（排进队列的任务会由正式实例的 worker 执行）。
# 用法：deploy/wizstar/preview.sh start <解压目录> | stop | status
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
PORT="${WIZSTAR_PREVIEW_PORT:-8794}"
TMP="${TMPDIR:-/tmp}"
STATE="${TMP%/}/wizstar-preview-$PORT"
running() { [ -f "$STATE.pid" ] && kill -0 "$(cat "$STATE.pid")" 2>/dev/null; }

case "${1:-}" in
  start)
    APP="$(cd "${2:?用法：preview.sh start <解压目录>}" && pwd)"
    [ -f "$APP/apps/api/dist/main.js" ] && [ -f "$APP/COMMIT" ] || { echo "$APP 不是解压后的运行包" >&2; exit 1; }
    [ "$PORT" != 8792 ] || { echo "8792 是正式实例的端口" >&2; exit 1; }
    ! running || { echo "预览已在运行（PID $(cat "$STATE.pid")），先 stop" >&2; exit 1; }
    [ -z "$(lsof -nP -t -iTCP:"$PORT" -sTCP:LISTEN 2>/dev/null)" ] || { echo "端口 $PORT 已被占用" >&2; exit 1; }
    WIZSTAR_APP="$APP" PORT="$PORT" MEDO_RADAR_AUTO_DDL=0 MEDO_RADAR_COOKIE_SECURE=0 \
      nohup "$HERE/run.sh" api >"$STATE.log" 2>&1 &
    echo "$!" >"$STATE.pid"
    for _ in $(seq 1 30); do
      sleep 1
      if curl -fs -o /dev/null "http://127.0.0.1:$PORT/api/health"; then
        echo "预览 http://127.0.0.1:${PORT}，运行包 $(cat "$APP/COMMIT")，日志 $STATE.log"
        exit 0
      fi
      running || break
    done
    echo "预览没有起来，看 $STATE.log" >&2
    exit 1
    ;;
  stop)
    if running; then
      kill "$(cat "$STATE.pid")"
      echo "已停止 PID $(cat "$STATE.pid")"
    else
      echo "预览没有在运行"
    fi
    rm -f "$STATE.pid"
    ;;
  status)
    if running; then echo "运行中：PID $(cat "$STATE.pid")，http://127.0.0.1:${PORT}，日志 $STATE.log"; else echo "预览没有在运行"; fi
    ;;
  *)
    echo "用法：preview.sh start <解压目录> | stop | status" >&2
    exit 1
    ;;
esac
