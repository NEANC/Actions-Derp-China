#!/usr/bin/env bash
# 仅从 stable 的 Linux 静态包索引解析版本，避免其他平台的发布进度造成错配。
set -euo pipefail
arch=${1:?missing architecture}
case "$arch" in amd64|arm64) ;; *) echo "Unsupported architecture: $arch" >&2; exit 1 ;; esac
base=https://pkgs.tailscale.com/stable
# 读取官方索引或校验文件，限制每次请求的等待时间。
fetch() {
    curl -fsSL --proto '=https' --proto-redir '=https' \
        --connect-timeout 10 --max-time 120 --retry 2 --retry-delay 5 "$1"
}
index=$(fetch "$base/?mode=json")
version=$(jq -ber '.TarballsVersion | strings | select(test("^[0-9]+[.][0-9]+[.][0-9]+\\z"))' <<< "$index")
file="tailscale_${version}_${arch}.tgz"
jq -e --arg arch "$arch" --arg file "$file" '.Tarballs[$arch] == $file' <<< "$index" >/dev/null
sha=$(fetch "$base/$file.sha256")
[[ "$sha" =~ ^[0-9a-f]{64}$ ]] || { echo "Invalid SHA-256 for $file" >&2; exit 1; }
printf 'TAILSCALE_VERSION=%s\nTAILSCALE_ARCHIVE=%s\nTAILSCALE_SHA256=%s\n' "$version" "$file" "$sha"
