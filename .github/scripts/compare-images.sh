#!/usr/bin/env bash
# 在发布前保存现有镜像的目标平台 manifest，避免 latest 移动后与自身比较。
set -euo pipefail
dir=${1:?missing candidate directory}
arch=${2:?missing architecture}
shift 2
script_dir=$(dirname "$0")
candidate=$(bash "$script_dir/image-size.sh" "$dir" "$arch")
read -r digest compressed unpacked <<< "$candidate"

# 根据原始字节显示 MiB，同时保留字节数。
format_size() {
    awk -v size="$1" 'BEGIN { printf "%.2f MiB (%.0f B)", size / 1048576, size }'
}

# 计算相对已有镜像的变化率，负值表示缩小。
change() {
    awk -v size="$1" -v baseline="$2" 'BEGIN { printf "%+.2f%%", 100 * (size / baseline - 1) }'
}

printf '### 镜像体积 · linux/%s\n\n' "$arch"
printf '| 镜像 | 压缩分发 | 解压后分层 | 平台 manifest |\n| --- | ---: | ---: | --- |\n'
printf '| 本次构建 | %s | %s | %s |\n' "$(format_size "$compressed")" "$(format_size "$unpacked")" "$digest"
for ref in "$@"; do
    dest=$(mktemp -d "$RUNNER_TEMP/baseline-XXXXXXXX")
    if skopeo --override-os linux --override-arch "$arch" copy --quiet --preserve-digests \
        "docker://$ref" "dir:$dest" &&
        baseline=$(bash "$script_dir/image-size.sh" "$dest" "$arch"); then
        read -r old_digest old_compressed old_unpacked <<< "$baseline"
        printf '| %s | %s | %s | %s |\n' "$ref" \
            "$(format_size "$old_compressed")" "$(format_size "$old_unpacked")" "$old_digest"
        printf '| 本次相对该镜像 | %s | %s | — |\n' \
            "$(change "$compressed" "$old_compressed")" "$(change "$unpacked" "$old_unpacked")"
    else
        printf '| %s | 无法获取或解析 | — | — |\n' "$ref"
        echo "::warning::Size comparison unavailable for $ref" >&2
    fi
done
printf '\n压缩分发按层 digest 去重，解压后逐层累计 tar 流。负值表示缩小。已有镜像可能使用其他版本或压缩参数。\n'
