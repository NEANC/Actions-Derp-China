#!/usr/bin/env bash
# 验证、统计和发布使用同一份 Skopeo 目录。对照镜像读取失败时仍保留本次实测结果。
set -euo pipefail
dir=$1
archive=$2
image=$3
shift 3
script_dir=$(dirname "${BASH_SOURCE[0]}")
candidate=$(bash "$script_dir/image-layers.sh" "$dir")
read -r digest compressed unpacked <<< "$candidate"

# Docker 的镜像 ID 可能是清单摘要，直接核对归档配置与运行时的有序层摘要。
config=$(jq -ber '.config.digest | ltrimstr("sha256:")' "$dir/manifest.json")
path=$(tar -xOf "$archive" manifest.json | jq -ber 'select(length == 1) | .[0].Config')
[[ $path == "blobs/sha256/$config" || $path == "$config.json" ]]
hash=$(tar -xOf "$archive" "$path" | sha256sum)
[[ ${hash%% *} == "$config" ]]
rootfs=$(docker image inspect --format '{{json .RootFS.Layers}}' "$image")
jq -e --argjson layers "$rootfs" '.rootfs.diff_ids == $layers' "$dir/$config" >/dev/null

# 同时保留精确字节数和便于阅读的二进制单位。
size() {
    awk -v n="$1" 'BEGIN {printf "%.2f MiB (%.0f B)", n / 1048576, n}'
}

# 负值表示相对已有镜像缩小。
change() {
    awk -v n="$1" -v base="$2" 'BEGIN {printf "%+.2f%%", (n / base - 1) * 100}'
}

printf '### 镜像体积 · linux/amd64\n\n'
printf '| 镜像 | 压缩分发 | 解压后分层 | 平台清单摘要 |\n| --- | ---: | ---: | --- |\n'
printf '| 本次构建 | %s | %s | %s |\n' "$(size "$compressed")" "$(size "$unpacked")" "$digest"
for ref in "$@"; do
    dest=$(mktemp -d "$RUNNER_TEMP/baseline-XXXXXXXX")
    if skopeo --override-os linux --override-arch amd64 copy --quiet --preserve-digests \
        "docker://$ref" "dir:$dest" &&
        baseline=$(bash "$script_dir/image-layers.sh" "$dest" --baseline); then
        read -r old_digest old_compressed old_unpacked <<< "$baseline"
        printf '| %s | %s | %s | %s |\n' "$ref" "$(size "$old_compressed")" "$(size "$old_unpacked")" "$old_digest"
        printf '| 本次相对该镜像 | %s | %s | — |\n' "$(change "$compressed" "$old_compressed")" "$(change "$unpacked" "$old_unpacked")"
    else
        printf '| %s | 无法获取或解析 | — | — |\n' "$ref"
        echo "::warning::无法对比 $ref" >&2
    fi
done
printf '\n压缩层按摘要去重，解压分层逐层累计 tar 字节。不同版本和压缩参数仅作参考。\n'
