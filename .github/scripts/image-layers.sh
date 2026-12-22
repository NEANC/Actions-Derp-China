#!/usr/bin/env bash
# 读取 Skopeo dir 单平台镜像。逐层检查，不把不受信任的 tar 展开到文件系统。
set -euo pipefail
cd "${1:?missing image directory}"
tmp=$(mktemp -d)
trap 'rm -f "$tmp/layer.tar" "$tmp/paths"; rmdir "$tmp"' EXIT

# 校验内容寻址，禁止用清单字段拼接任意路径。
verify_digest() {
    [[ $1 =~ ^sha256:[0-9a-f]{64}$ ]]
    printf '%s  %s\n' "${1#sha256:}" "$2" | sha256sum --check --status
}

config=$(jq -ber '.config.digest' manifest.json)
verify_digest "$config" "${config#sha256:}"
layers=$(jq -ber --slurpfile cfg "${config#sha256:}" '
  $cfg[0] as $c | select(.schemaVersion == 2 and $c.os == "linux" and $c.architecture == "amd64"
    and (.layers | length) == ($c.rootfs.diff_ids | length) and (.layers | length) > 0)
  | .layers | to_entries[]
  | [.value.digest, .value.size, .value.mediaType, $c.rootfs.diff_ids[.key]] | @tsv
' manifest.json)

declare -A seen=()
compressed=0
unpacked=0
while IFS=$'\t' read -r digest size media diff; do
    blob=${digest#sha256:}
    verify_digest "$digest" "$blob"
    [[ $size =~ ^[1-9][0-9]*$ && $(wc -c < "$blob") -eq $size ]]
    case "$media" in
        *tar+gzip|*tar.gzip) gzip -dc "$blob" ;;
        *tar+zstd) zstd -dc "$blob" ;;
        *tar) cat "$blob" ;;
        *) echo "未知分层格式 $media" >&2; exit 1 ;;
    esac > "$tmp/layer.tar"
    verify_digest "$diff" "$tmp/layer.tar"
    # 传输相同 blob 只需一次，解压后每次出现的层都计入。
    if [[ ! -v "seen[$blob]" ]]; then
        compressed=$((compressed + size))
        seen[$blob]=1
    fi
    unpacked=$((unpacked + $(wc -c < "$tmp/layer.tar")))
    if [[ ${2:-} == --baseline ]]; then
        continue
    fi
    tar -tf "$tmp/layer.tar" > "$tmp/paths"
    if grep -E -e '(^|/)(APKINDEX[^/]*|[^/]+\.apk|apk\.log|derp-probe)$' \
        -e '^([.]/)?(etc/apk/cache|var/cache/apk|tmp|var/tmp|go|src|usr/local/go|root/\.cache/go-build)/.+' \
        -e '^([.]/)?usr/bin/(cc|gcc|git|go|make|curl)$' "$tmp/paths" >&2; then
        echo "镜像层 $digest 包含安装或构建残留" >&2
        exit 1
    fi
done <<< "$layers"
manifest=$(sha256sum manifest.json)
printf 'sha256:%s %d %d\n' "${manifest%% *}" "$compressed" "$unpacked"
