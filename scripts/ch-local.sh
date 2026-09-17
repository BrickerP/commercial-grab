#!/bin/sh
# 本地开发 / 测试用 ClickHouse（Docker，数据不持久化）。用法：scripts/ch-local.sh up|down
set -e
case "${1:-up}" in
  up)
    docker rm -f radar-ch >/dev/null 2>&1 || true
    docker run -d --name radar-ch -p 127.0.0.1:18123:8123 -e CLICKHOUSE_USER=xm -e CLICKHOUSE_PASSWORD=xmpass clickhouse/clickhouse-server:latest >/dev/null
    until curl -sf -m 2 http://127.0.0.1:18123/ping >/dev/null; do sleep 2; done
    echo "ClickHouse ready at 127.0.0.1:18123 (user xm)";;
  down) docker rm -f radar-ch >/dev/null 2>&1 && echo "removed";;
  *) echo "usage: $0 up|down"; exit 1;;
esac
