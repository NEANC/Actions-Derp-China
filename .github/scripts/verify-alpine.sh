#!/usr/bin/env bash
# 只使用隔离容器的回环网络，不运行会尝试入网的正式入口。
set -euo pipefail
image=${1:?missing image}
version=${2#v}
commit=${3:?missing commit}
probe=${4:?missing probe}
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && $commit =~ ^[0-9a-f]{40}$ ]]
long="$version-t${commit:0:12}"

container=$(docker run -d --network none --cap-drop ALL --entrypoint /usr/sbin/tailscaled \
    "$image" --tun=userspace-networking --no-logs-no-support \
    --state=/var/lib/tailscale/tailscaled.state --socket=/var/run/tailscale/tailscaled.sock)
trap 'docker rm -f "$container" >/dev/null || exit 1' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

docker exec "$container" sh -ec '
    test -x /init.sh
    sh -n /init.sh
    test -s /etc/ssl/certs/ca-certificates.crt
    test -s /lib/apk/db/installed
    test -s /etc/apk/world
    test -n "$(ls /etc/apk/keys/)"
    apk --no-network info -e ca-certificates iptables iproute2-minimal
    test "$(readlink /usr/bin/tailscale)" = /usr/sbin/tailscaled
    ldd /usr/sbin/tailscaled
    tailscale --help >/dev/null
    ip -V
    iptables --version
    ip6tables --version
'

# 版本号相同仍可能来自不同的源码提交。
for program in tailscale tailscaled derper; do
    output=$(docker exec "$container" "$program" --version 2>&1)
    printf '%s\n%s\n' "$program" "$output"
    [[ $output != *ERR-BuildInfo* ]]
    if [[ $program == derper ]]; then
        [[ $output == "$long" ]]
    else
        [[ ${output%%$'\n'*} == "$version" ]]
        grep -Fxq "  tailscale commit: $commit" <<< "$output"
        grep -Fxq "  long version: $long" <<< "$output"
    fi
done

deadline=$((SECONDS + 30))
until status=$(timeout 3s docker exec "$container" tailscale status --json) &&
    jq -e '.BackendState == "NeedsLogin"' <<< "$status" >/dev/null; do
    if (( SECONDS >= deadline )); then
        echo 'LocalAPI 未就绪' >&2
        exit 1
    fi
    sleep 1
done
echo 'LocalAPI NeedsLogin'

# 仅在断网容器内关闭成员验证。临时证书由 derper 为回环地址生成。
docker cp "$probe" "$container:/tmp/derp-probe"
docker exec -d "$container" derper --a=127.0.0.1:1444 --http-port=-1 --stun-port=3478 \
    --hostname=127.0.0.1 --certmode=manual --certdir=/tmp --c=/tmp/derp.json --verify-clients=false
timeout 20s docker exec "$container" /tmp/derp-probe
