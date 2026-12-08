#!/bin/sh
# 编译阶段真实构建（iPipe 云端编译与本机都可跑）：装依赖 → lint / 类型检查 → 构建三个包 → 组装 output/
# 编译环境在百度内网，公网 registry 不可达，这里统一走厂内 npm registry。
set -eu

REGISTRY="${NPM_REGISTRY:-http://registry.npm.baidu-int.com}"
export npm_config_registry="$REGISTRY"
export COREPACK_ENABLE_STRICT=0

if ! command -v pnpm >/dev/null 2>&1; then
  npm install -g pnpm@10.17.1 --registry="$REGISTRY" --no-audit --no-fund
fi
pnpm --version

pnpm install --frozen-lockfile --registry="$REGISTRY"
# shared 必须先构建：api / web 的类型检查引用的是 shared 的 dist 类型声明，干净环境里没有它会 TS2307
pnpm --filter @medo-radar/shared run build
pnpm run lint
pnpm run typecheck
pnpm --filter web run build
pnpm --filter api run build

# 组装 output：api 的生产依赖（pnpm deploy 只带 api 及其 workspace 依赖）+ 网页构建产物 + DDL + 提示词
rm -rf output
# 按 lockfile 装 api 的生产依赖（要求 injectWorkspacePackages，见 pnpm-workspace.yaml）；不用 --legacy：它会重新解析整个工作区
pnpm --filter api deploy --prod output/api
rm -rf output/api/test output/api/src
cp -r apps/web/dist output/web
cp -r apps/api/ddl output/ddl
cp -r apps/api/prompts output/prompts

echo "output assembled: $(du -sh output | cut -f1)"
