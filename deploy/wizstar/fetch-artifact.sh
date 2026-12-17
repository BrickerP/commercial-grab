#!/bin/bash
# 下载一次 GitHub Actions 运行产出的 wizstar-radar 运行包，校验后解压，供 deploy.sh 发版或 preview.sh 预览。
# gh run download 在这台机器的网络下会卡住，这里先取签名地址，再分 8 段并行下载，按 GitHub 记录的 SHA-256 校验。
# 用法：deploy/wizstar/fetch-artifact.sh <运行编号> [目录]
set -euo pipefail
RUN="${1:?用法：fetch-artifact.sh <运行编号> [目录]}"
REPO="${WIZSTAR_REPO:-BrickerP/commercial-grab}"
TMP="${TMPDIR:-/tmp}"
DIR="${2:-${TMP%/}/wizstar-run-$RUN}"
[[ "$RUN" =~ ^[0-9]+$ ]] || { echo "运行编号只能是数字：$RUN" >&2; exit 1; }
[ ! -e "$DIR/runtime" ] || { echo "$DIR/runtime 已存在：这次运行已经下载过，直接用它或换一个目录" >&2; exit 1; }

read -r CONCLUSION EVENT BRANCH HEAD <<<"$(gh api "repos/$REPO/actions/runs/$RUN" --jq '"\(.conclusion) \(.event) \(.head_branch) \(.head_sha)"')"
echo "运行 ${RUN}：$EVENT $BRANCH ${HEAD:0:7} $CONCLUSION"
[ "$CONCLUSION" = success ] || { echo "这次运行没有成功结束" >&2; exit 1; }
read -r ART SIZE DIGEST <<<"$(gh api "repos/$REPO/actions/runs/$RUN/artifacts" \
  --jq '.artifacts[] | select(.name == "wizstar-radar" and (.expired | not)) | "\(.id) \(.size_in_bytes) \(.digest)"')"
[ -n "${ART:-}" ] || { echo "这次运行没有可下载的 wizstar-radar 运行包" >&2; exit 1; }
[[ "${DIGEST:-}" == sha256:* ]] || { echo "GitHub 没有记录这个运行包的 SHA-256" >&2; exit 1; }

# 令牌经标准输入交给 curl，不出现在进程参数里
LOC="$(curl -fsS -o /dev/null -w '%{redirect_url}' -H @- "https://api.github.com/repos/$REPO/actions/artifacts/$ART/zip" <<<"Authorization: Bearer $(gh auth token)
Accept: application/vnd.github+json")"
[ -n "$LOC" ] || { echo "没有拿到下载地址" >&2; exit 1; }

mkdir -p "$DIR"
N=8
CHUNK=$(( (SIZE + N - 1) / N ))
PIDS=()
for i in $(seq 0 $((N - 1))); do
  START=$(( i * CHUNK ))
  END=$(( START + CHUNK - 1 ))
  [ "$END" -lt "$SIZE" ] || END=$(( SIZE - 1 ))
  curl -fsS --retry 5 --retry-all-errors -r "$START-$END" -o "$DIR/part.$i" "$LOC" &
  PIDS+=("$!")
done
for p in "${PIDS[@]}"; do wait "$p"; done
for i in $(seq 0 $((N - 1))); do cat "$DIR/part.$i"; done >"$DIR/artifact.zip"
rm -f "$DIR"/part.*
GOT="$(shasum -a 256 "$DIR/artifact.zip" | cut -d' ' -f1)"
[ "sha256:$GOT" = "$DIGEST" ] || { echo "SHA-256 不符：下载的是 ${GOT}，GitHub 记录的是 ${DIGEST#sha256:}" >&2; exit 1; }

unzip -oq "$DIR/artifact.zip" -d "$DIR"
mkdir "$DIR/runtime"
tar -xzf "$DIR/wizstar-radar.tar.gz" -C "$DIR/runtime"
echo "运行包   $DIR/wizstar-radar.tar.gz"
echo "解压目录 $DIR/runtime"
echo "COMMIT   $(cat "$DIR/runtime/COMMIT")"
[ "$EVENT" = push ] || echo "PR 运行的 COMMIT 是 GitHub 生成的预合并提交，这个包只用于预览"
