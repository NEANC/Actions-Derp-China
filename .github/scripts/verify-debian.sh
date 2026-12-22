#!/usr/bin/env bash
# 保留完整命令的退出码，只比对三个程序各自报告的首行版本。
set -euo pipefail
image=$1
version=${2#v}
for binary in tailscale tailscaled derper; do
    output=$(docker run --rm --network none --cap-drop ALL --entrypoint "$binary" "$image" --version)
    actual=${output%%$'\n'*}
    printf '%s  %s\n' "$binary" "$actual"
    if [[ $actual != "$version" ]]; then
        echo "::error::$binary 预期 $version，实际 $actual" >&2
        exit 1
    fi
done
