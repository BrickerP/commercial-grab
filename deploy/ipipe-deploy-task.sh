#!/bin/sh
# 这是 iPipe 流水线 aws-ecr 第四步「部署到 EKS」任务里的脚本副本（执行脚本插件，静态资源 Agent「aws 推送」）。
# 真正执行的是 iPipe 任务配置里的那份；改这里之后要把内容同步粘贴到 iPipe，反之亦然。

set -eu
# 部署到 EKS：把本次构建的镜像 tag 写进 metabase 命名空间里 medo-radar 的 Deployment 与两个 CronJob。
# 只做 set image + 等待滚动，不 apply 清单（清单变更由仓库 deploy/kubernetes.yaml 手工 apply）。脚本只碰 ns metabase。
export AWS_DEFAULT_REGION=us-west-2
NS=metabase
SRC=$(printf '%s' "$AGILE_DOCKER_IMAGE_URL" | jq -r 'to_entries[0].value')
TAG=${SRC##*:}
case "$TAG" in ""|null) echo "AGILE_DOCKER_IMAGE_URL 里没有镜像 tag: $AGILE_DOCKER_IMAGE_URL"; exit 1;; esac
ECR="194625740635.dkr.ecr.us-west-2.amazonaws.com/miaoda-public/extension/medo-radar:$TAG"
echo "deploy image: $ECR (commit ${AGILE_REVISION:-unknown})"
KC=$(mktemp); trap 'rm -f "$KC"' EXIT
aws eks update-kubeconfig --name eks-sandbox-md-001 --kubeconfig "$KC" >/dev/null
K="kubectl --kubeconfig $KC -n $NS"
$K get deployment/medo-radar cronjob/medo-radar-hourly cronjob/medo-radar-daily -o name
$K set image deployment/medo-radar api="$ECR"
$K set image cronjob/medo-radar-hourly collect="$ECR"
$K set image cronjob/medo-radar-daily collect="$ECR"
$K annotate deployment/medo-radar medo.dev/image-tag="$TAG" medo.dev/revision="${AGILE_REVISION:-unknown}" medo.dev/ipipe-build="${AGILE_PIPELINE_BUILD_NUMBER:-0}" --overwrite >/dev/null
$K rollout status deployment/medo-radar --timeout=240s
echo "running image: $($K get deployment/medo-radar -o jsonpath='{.spec.template.spec.containers[0].image}')"
