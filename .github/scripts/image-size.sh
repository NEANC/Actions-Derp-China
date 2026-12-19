#!/usr/bin/env bash
# 输入为 skopeo copy 到 dir: 的单平台镜像。输出 manifest digest、分发字节、解压层字节。
set -euo pipefail
cd "$1"
arch=${2:?missing architecture}

config=$(jq -ber '.config.digest | strings | select(test("^sha256:[0-9a-f]{64}\\z"))' manifest.json)
jq -e --arg arch "$arch" '.os == "linux" and .architecture == $arch' "${config#sha256:}" >/dev/null
layers=$(jq -ber '
  if .schemaVersion != 2 or (.layers | type != "array" or length == 0) then
    error("expected one non-empty image manifest")
  else
    .layers[] | [.digest, .size, .mediaType] | @tsv
  end
' manifest.json)

declare -A seen=()
compressed=0
unpacked=0
while IFS=$'\t' read -r digest size media; do
    [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ && "$size" =~ ^[1-9][0-9]*$ ]]
    blob=${digest#sha256:}
    [[ $(wc -c < "$blob") -eq $size ]]
    if [[ ! -v "seen[$blob]" ]]; then
        compressed=$((compressed + size))
        seen[$blob]=1
    fi
    # 解压只数 tar 流字节，不写入文件树，不包含 config、manifest 或容器可写层。
    case "$media" in
        *tar+gzip|*tar.gzip) bytes=$(gzip -dc "$blob" | wc -c) ;;
        *tar+zstd) bytes=$(zstd -dc "$blob" | wc -c) ;;
        *tar) bytes=$size ;;
        *) echo "Unsupported layer type: $media" >&2; exit 1 ;;
    esac
    unpacked=$((unpacked + bytes))
done <<< "$layers"
(( unpacked > 0 ))
manifest=$(sha256sum manifest.json)
printf 'sha256:%s %d %d\n' "${manifest%% *}" "$compressed" "$unpacked"
