# syntax=docker/dockerfile:1
# 本地构建默认固定版本。CI 从官方 stable 索引传入同一版本与目标架构的 SHA-256。
ARG DERP_VERSION=v1.106.5

FROM --platform=$BUILDPLATFORM golang:1.27.5 AS build-base
ARG DERP_VERSION
ARG TARGETARCH
WORKDIR /src
SHELL ["/bin/bash", "-o", "pipefail", "-c"]
RUN case "$TARGETARCH" in amd64|arm64) ;; *) echo "Unsupported architecture: $TARGETARCH" >&2; exit 1 ;; esac \
    && [[ "$DERP_VERSION" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]

# 仅 Derper 从源码构建，确认 Go 实际解析出的模块版本与静态包一致。
FROM build-base AS builder
ENV GOTOOLCHAIN=local
RUN go mod init builder \
    && go get "tailscale.com/cmd/derper@${DERP_VERSION}" \
    && test "$(go list -m -f '{{.Version}}' tailscale.com)" = "$DERP_VERSION" \
    && CGO_ENABLED=0 GOOS=linux GOARCH="$TARGETARCH" \
       go build -trimpath -ldflags="-s -w" -o /derper tailscale.com/cmd/derper

# 下载和解包只在构建阶段进行。未提供校验值时读取同一归档的官方 .sha256。
FROM build-base AS static
ARG TAILSCALE_SHA256
RUN <<'EOF'
set -eu
base="tailscale_${DERP_VERSION#v}_${TARGETARCH}"
url="https://pkgs.tailscale.com/stable/$base.tgz"
# 从官方包站下载，重试连接和服务端的短暂故障。
fetch() {
    curl -fsSL --proto '=https' --proto-redir '=https' \
        --connect-timeout 10 --max-time 120 --retry 2 --retry-delay 5 "$@"
}
sha="${TAILSCALE_SHA256:-}"
if [ -z "$sha" ]; then
    sha=$(fetch "$url.sha256")
fi
[[ "$sha" =~ ^[0-9a-f]{64}$ ]]
fetch -o package.tgz "$url"
printf '%s  package.tgz\n' "$sha" | sha256sum -c -

# 只接受两个指定的普通文件，直接输出到固定路径，忽略 systemd 等其他成员。
for bin in tailscale tailscaled; do
    member=$(tar -tvzf package.tgz "$base/$bin")
    [[ "$member" == -* && "$member" != *$'\n'* ]]
    tar -xOzf package.tgz "$base/$bin" > "/$bin"
    test -s "/$bin"
done
EOF

FROM alpine:3.24
ARG DERP_VERSION
LABEL org.opencontainers.image.version="$DERP_VERSION"
# 使用该 Alpine 稳定分支的维护版本，避免依赖已从仓库轮换掉的修订号。
# hadolint ignore=DL3018
RUN apk add --no-cache ca-certificates iptables iproute2-minimal \
    && mkdir -p /var/lib/tailscale /var/run/tailscale

COPY --from=static --chmod=755 /tailscale /usr/bin/tailscale
COPY --from=static --chmod=755 /tailscaled /usr/sbin/tailscaled
COPY --from=builder /derper /usr/local/bin/derper
COPY --chmod=755 init.sh /init.sh

EXPOSE 444/tcp 3478/udp
ENTRYPOINT ["/init.sh"]
