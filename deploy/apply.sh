#!/bin/sh
# 渲染并 apply deploy/kubernetes.yaml（清单结构变更时用；日常发版走 iPipe 第四步，不用本脚本）。
# 用法：
#   deploy/apply.sh            # 沿用线上 Deployment 当前的镜像 tag
#   deploy/apply.sh <tag>      # 指定 tag（例如回滚到某次构建的时间戳）
#   RENDER_ONLY=1 deploy/apply.sh [tag]   # 只输出渲染后的清单，不 apply
set -eu
NS=metabase
REPO=194625740635.dkr.ecr.us-west-2.amazonaws.com/miaoda-public/extension/medo-radar
DIR=$(cd "$(dirname "$0")" && pwd)

TAG=${1:-}
if [ -z "$TAG" ]; then
  CUR=$(kubectl -n "$NS" get deployment/medo-radar -o jsonpath='{.spec.template.spec.containers[0].image}' 2>/dev/null || true)
  TAG=${CUR##*:}
  [ -n "$CUR" ] && [ "$TAG" != "$CUR" ] || { echo "线上还没有 medo-radar Deployment，首次部署请显式传 tag：deploy/apply.sh <tag>" >&2; exit 1; }
fi
IMAGE="$REPO:$TAG"
echo "image: $IMAGE" >&2

if [ "${RENDER_ONLY:-0}" = "1" ]; then
  sed "s|__IMAGE__|$IMAGE|g" "$DIR/kubernetes.yaml"
  exit 0
fi
sed "s|__IMAGE__|$IMAGE|g" "$DIR/kubernetes.yaml" | kubectl -n "$NS" apply -f -
kubectl -n "$NS" rollout status deployment/medo-radar --timeout=240s
