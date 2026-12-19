#!/usr/bin/env bash
# 离线检查三个组件及未登录 daemon 的 LocalAPI，不运行正式入口或使用宿主 socket。
set -euo pipefail
image=${1:?missing image}
expected=${2:?missing version}
name="verify-${GITHUB_RUN_ID:-local}-${GITHUB_RUN_ATTEMPT:-1}-$$"
trap 'exit 130' INT
trap 'exit 143' TERM
container=$(docker run -d --name "$name" --network none --cap-drop ALL \
    --entrypoint /usr/sbin/tailscaled "$image" \
    --tun=userspace-networking --no-logs-no-support \
    --state=/var/lib/tailscale/tailscaled.state --socket=/var/run/tailscale/tailscaled.sock)
# 只清理由本次 docker run 创建的容器，并将清理失败传给 CI。
trap 'docker rm -f "$container" >/dev/null || exit 1' EXIT

deadline=$((SECONDS + 30))
docker exec "$container" sh -ec '
    test -x /init.sh
    sh -n /init.sh
    test -s /etc/ssl/certs/ca-certificates.crt
    ip -V
    iptables --version
    ip6tables --version
'
for path in /usr/bin/tailscale /usr/sbin/tailscaled /usr/local/bin/derper; do
    output=$(docker exec "$container" "$path" --version)
    printf '%s\n%s\n' "$path" "$output"
    first=${output%%$'\n'*}
    [[ "$first" =~ ^v?([0-9]+\.[0-9]+\.[0-9]+)(-[a-zA-Z0-9.-]+)?$ ]]
    actual=${BASH_REMATCH[1]}
    printf '%s=%s\n' "${path##*/}" "$actual" >> "$GITHUB_OUTPUT"
    if [[ "$actual" != "$expected" ]]; then
        echo "::error::$path expected $expected, got $actual"
        exit 1
    fi
done

# 先检查 CLI 原始退出码，再解析 JSON。socket 文件存在本身不能证明服务就绪。
while (( SECONDS < deadline )); do
    if status=$(timeout 2s docker exec "$container" /usr/bin/tailscale \
        --socket=/var/run/tailscale/tailscaled.sock status --json) &&
        jq -e '.BackendState == "NeedsLogin"' <<< "$status" >/dev/null; then
        echo "LocalAPI ready (NeedsLogin)"
        exit 0
    fi
    sleep 1
done
echo "::error::LocalAPI did not reach NeedsLogin within 30s"
exit 1
