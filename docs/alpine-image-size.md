# Alpine 镜像如何从 77.80 MiB 缩小到 26.58 MiB

在 `linux/amd64` 上，Tailscale `v1.106.5` 的 Alpine 镜像比原 Debian 镜像少传输 **65.83%** 的数据，解压后的分层总大小减少 **62.11%**。主要收益来自改用 Alpine 运行环境，以及让 `tailscale` 和 `tailscaled` 共用一个可执行文件。

## 三种构建方案的实测体积

| 构建方案 | 压缩后大小 | 解压后分层总大小 |
| --- | ---: | ---: |
| [Debian + 官方安装包](../Dockerfile) | 77.80 MiB | 178.86 MiB |
| Alpine + [官方静态 tgz](https://pkgs.tailscale.com/stable/tailscale_1.106.5_amd64.tgz) | 51.71 MiB | 104.90 MiB |
| [Alpine + 同版本源码合并编译](../Dockerfile-alpine) | **26.58 MiB** | **67.76 MiB** |

两种 Alpine 方案使用相同的运行依赖、入口脚本和 `derper`。用合并编译的程序替换官方静态包中的两个程序后，压缩体积再减少 **25.13 MiB**，解压分层再减少 **37.14 MiB**。这组差值包含合并编译、功能裁剪和链接方式变化的共同效果。

压缩体积按镜像层摘要去重后求和，解压体积逐层累计原始 tar 字节数。两项统计均不含镜像清单、配置和容器可写层。按原始字节计算，相比 Debian 共减少 51.21 MiB 和 111.10 MiB。计算方法见 [镜像分层检查脚本](../.github/scripts/image-layers.sh)。

## 三条命令如何共用两个程序

官方静态包分别提供 `tailscale` 命令行工具和 `tailscaled` 守护进程。两个独立的 Go 程序各自包含运行时和部分相同的依赖。构建时启用 `ts_include_cli`，将命令行功能编入 `tailscaled`，再用软链接保留原来的命令路径。

```text
/usr/bin/tailscale  ->  /usr/sbin/tailscaled
/usr/local/bin/derper
```

Tailscale 会检查启动时的程序名。执行 `tailscale up` 时进入命令行模式，执行 `tailscaled` 时启动守护进程。两者仍可同时运行，磁盘上只需保存一份程序。`derper` 从同一份源码独立静态编译，负责 DERP 中继与 STUN 服务。

具体实现见 Tailscale 的 [命令行入口](https://github.com/tailscale/tailscale/blob/v1.106.5/cmd/tailscaled/with_cli.go) 和 [启动模式判断](https://github.com/tailscale/tailscale/blob/v1.106.5/cmd/tailscaled/tailscaled.go)。

## 编译时裁剪了哪些功能

```dockerfile
ENV TS_TAGS=netcgo,ts_omit_aws,ts_omit_kube,ts_include_cli
```

| 编译标签 | 作用与影响 |
| --- | --- |
| `ts_include_cli` | 保留命令行功能，省去独立的 `tailscale` 二进制文件。 |
| `ts_omit_aws` | 不编入 [AWS SSM 状态存储](https://github.com/tailscale/tailscale/blob/v1.106.5/ipn/store/awsstore/store_aws.go) 和 [Parameter Store 密钥读取](https://github.com/tailscale/tailscale/blob/v1.106.5/feature/awsparamstore/awsparamstore.go) 等集成。 |
| `ts_omit_kube` | 不编入使用 [Kubernetes Secrets 保存节点状态](https://github.com/tailscale/tailscale/blob/v1.106.5/ipn/store/kubestore/store_kube.go) 的功能。 |
| `netcgo` | 为合并后的程序启用系统 DNS 解析支持，配合 Alpine 的 musl 使用。 |

本仓库的 [入口脚本](../init.sh) 将节点状态保存在 `/var/lib/tailscale/tailscaled.state`，通过环境变量读取认证密钥。这两项云服务集成的裁剪不影响该用法。依赖 AWS SSM 或 Kubernetes Secrets 直接存取状态的部署，需要重新启用相应功能。

构建还使用 `-trimpath` 去除构建路径信息，通过 [Go 链接参数](https://pkg.go.dev/cmd/link) `-s -w` 省去符号表和调试信息。代价是可供调试器使用的信息减少。程序保留了版本号和源码提交标识，未使用 UPX 压缩。

## 发布镜像清理了什么

发布阶段采用 `alpine:3.24`，只显式安装三个运行依赖。

```dockerfile
RUN apk add --no-cache --no-logfile ca-certificates iptables iproute2-minimal
```

| 内容 | 处理方式 |
| --- | --- |
| Debian 基础系统、APT 和 Tailscale 软件源 | 由 Alpine 基础系统和直接复制的程序替代。 |
| Go 编译器、GCC、Git、开发头文件和源码 | 仅在构建阶段使用。 |
| Go 模块和编译缓存 | 使用 BuildKit 缓存挂载，供后续构建复用。 |
| APK 索引、安装包缓存和安装日志 | 用 `--no-cache` 和 `--no-logfile` 避免写入发布层。 |
| 协议测试探针 | 从独立的 `probe` 目标导出，仅供验证使用。 |

原 Debian 构建已经清理了 APT 缓存。Alpine 构建进一步逐层检查安装和编译残留，避免文件在后续层删除后仍占用早期层的空间。运行时保留 CA 证书、APK 数据库、签名密钥、`iptables` 和 `ip` 命令。

## 最终镜像的空间分布

| 组成 | 解压大小 | 占比 |
| --- | ---: | ---: |
| 合并后的 `tailscaled` | 38.28 MiB | 56.5% |
| 独立的 `derper` | 16.96 MiB | 25.0% |
| Alpine、运行依赖、入口脚本及分层开销 | 12.52 MiB | 18.5% |
| **合计** | **67.76 MiB** | **100%** |

两个程序合计占解压分层体积的 **81.5%**。继续清理系统文件能节省的空间有限。

## 验证范围

两次构建均通过 [离线验证](../.github/scripts/verify-alpine.sh)，包括命令分流、版本与提交核对、LocalAPI 就绪、STUN、TLS 和双向 DERP 转发。第二次禁用构建层缓存，两次生成的两个程序分别具有相同的内容摘要。

离线测试仅在隔离容器的回环接口上运行。真实 tailnet 入网、成员鉴权与未授权拒绝、强制远端中继、性能及有状态回退仍需独立测试环境验证。
