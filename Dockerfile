# 两个阶段共用同一正式版本，支持 --build-arg DERP_VERSION=vX.Y.Z。
ARG DERP_VERSION=v1.106.5

FROM golang:latest AS builder
WORKDIR /src
ARG DERP_VERSION

# 从指定的 Tailscale 模块编译 derper。
RUN bash -c '[[ $DERP_VERSION =~ ^v[0-9]+[.][0-9]+[.][0-9]+$ ]]' \
    && go mod init builder \
    && go get tailscale.com/cmd/derper@"${DERP_VERSION}"

# Go 模块没有 Git 元数据，核对源码自带的版本后写入静态程序。
RUN module=$(go list -m -f '{{.Dir}}' tailscale.com) \
    && version=$(cat "$module/VERSION.txt") \
    && test "v$version" = "$DERP_VERSION" \
    && CGO_ENABLED=0 go build -trimpath \
        -ldflags="-s -w -X tailscale.com/version.shortStamp=$version -X tailscale.com/version.longStamp=$version" \
        -o /derper tailscale.com/cmd/derper

FROM debian:bookworm-slim
ARG DERP_VERSION

# 安装运行时依赖
RUN apt-get update && apt-get install -y --no-install-recommends \
    iptables ca-certificates curl \
    && curl -fsSL https://pkgs.tailscale.com/stable/debian/bookworm.noarmor.gpg -o /usr/share/keyrings/tailscale-archive-keyring.gpg \
    && curl -fsSL https://pkgs.tailscale.com/stable/debian/bookworm.tailscale-keyring.list -o /etc/apt/sources.list.d/tailscale.list \
    && apt-get update && apt-get install -y --no-install-recommends "tailscale=${DERP_VERSION#v}" \
    && apt-mark manual iptables ca-certificates tailscale \
    && apt-get purge -y --auto-remove curl \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/*

# 从 builder 阶段复制我们编译好的、可独立运行的静态二进制文件
COPY --from=builder /derper /usr/local/bin/derper

# 复制初始化脚本并设置执行权限
COPY init.sh /init.sh
RUN chmod +x /init.sh

# 暴露端口
EXPOSE 444/tcp
EXPOSE 3478/udp

# 设置入口点
ENTRYPOINT ["/init.sh"]
