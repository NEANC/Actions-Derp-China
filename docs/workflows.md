# 镜像构建与发布流程

向 `main` 提交 PR 时，Debian 和 Alpine 并行构建。合并后，两条工作流各自检查正式标签，优先[复用 PR 已验证的镜像](#两种镜像如何复用-pr-产物)。只有独立的上游镜像工作流按周运行。

| 流程图 | 触发条件 | 工作流文件 |
| --- | --- | --- |
| [Renovate 自动合并](#renovate-自动合并) | Debian 或 Alpine 工作流完成，或在 `main` 手动指定 PR 编号 | [renovate-automerge.yml](../.github/workflows/renovate-automerge.yml) |
| [Debian 发布](#debian-发布) | 目标为 `main` 的 PR、推送到 `main`、手动或自动派发 | [Builds-derpinchina.yml](../.github/workflows/Builds-derpinchina.yml) |
| [Alpine 发布](#alpine-发布) | 同 Debian，另支持 `codex/refactor/alpine-build` 分支的推送与手动构建 | [Builds-derpinchina-alpine.yml](../.github/workflows/Builds-derpinchina-alpine.yml) |
| [独立上游镜像](#独立上游镜像) | 每周一上海时间 00:00，或手动触发 | [Builds-derpinchinanew.yml](../.github/workflows/Builds-derpinchinanew.yml) |

## Renovate 自动合并

Renovate 从 Tailscale 官方 Debian Bookworm 仓库选择 amd64 稳定包，在同一个 PR 中更新两份 Dockerfile 的 `DERP_VERSION`。它还跟踪 Action、Go 和 Alpine 的主版本。

[仓库配置](../renovate.json)关闭了依赖面板、配置错误和凭据缺失的 Issue 通知。依赖更新仍通过 PR 提交。

```mermaid
flowchart TD
    A["Renovate 提交更新 PR"] --> B["Debian 验证"]
    A --> C["Alpine 验证"]
    B -->|成功| D["用 main 上的脚本检查 PR"]
    C -->|成功| D
    E["手动输入 pr_number"] --> D
    D --> F{"来源、标签和改动合规？"}
    F -->|否| G["跳过自动合并"]
    F -->|是| H{"同一提交两项都通过？"}
    H -->|否| I["等待下次成功事件"]
    H -->|是| J["复核提交后 squash 合并"]
    J -->|合并成功| K["取得合并提交 SHA"]
    K --> L["派发 Debian 正式发布"]
    K --> M["派发 Alpine 正式发布"]
```

只有 `renovate[bot]` 从同仓 `renovate/` 分支向 `main` 提交的开放、非草稿 PR 才能自动合并。手动触发也执行相同检查。

| 更新内容 | PR 标签 | 处理方式 |
| --- | --- | --- |
| 两份 Dockerfile 同步升级 Tailscale 补丁或次版本 | `renovate`、`tailscale` | 双构建通过后自动合并 |
| 同一个 Action 的引用统一升级到更高的主版本 | `renovate`、`github-actions` | 双构建通过后自动合并 |
| Tailscale、Go 或 Alpine 主版本升级 | `renovate`、`major` | 人工合并 |

额外标签或无关改动会暂停自动合并。具体规则见[改动检查](../.github/scripts/renovate-changes.mjs)和[合并与派发脚本](../.github/scripts/renovate-automerge.mjs)。

**单侧派发失败时**，在 Actions 里选择失败的镜像工作流，在 `main` 手动运行，填写日志中的 `merge_commit_sha`。另一侧的派发结果保留，无需再次合并。

## 两种镜像如何复用 PR 产物

普通合并通过 `main` 的推送触发发布。自动合并使用 `GITHUB_TOKEN`，合并成功后显式派发两条工作流。指定 `merge_commit_sha` 时，工作流会在检出前确认该提交属于 `main` 的历史。

```mermaid
flowchart TD
    A["核对版本及正式发布"] --> B{"正式标签已存在？"}
    B -->|是| C["保留正式镜像，跳过构建"]
    B -->|否| D{"同仓 PR 且文件树相同？"}
    D -->|是| E{"最新双构建通过？"}
    E -->|是| F{"推送记录匹配且有效？"}
    D -->|否| G["单独重建并验证"]
    E -->|否| G
    F -->|否| G
    F -->|是| H["按摘要读取 GHCR 清单"]
    H -->|清单缺失| G
    H -->|摘要一致| I["复用镜像，跳过编译"]
    H -->|摘要不一致| J["阻止发布"]
```

- 只有合并提交能关联到唯一的同仓 PR，且两者的 Git 文件树完全相同，才考虑复用。找不到对应 PR，或合并时引入了其他改动，就会重新构建。
- PR 推送成功后会把镜像清单的 SHA-256 摘要记录在 `published-...` 产物名中，保留 **1 天**。记录绑定预览标签和运行轮次，Alpine 还绑定 Tailscale 源码提交。
- [复用脚本](../.github/scripts/pr-image.mjs)核对[两项运行记录](../.github/scripts/pr-builds.mjs)，再按清单摘要从固定的 GHCR 仓库复制镜像。复用时无需传输构建归档。即使预览标签被覆盖，复制来源也保持不变。
- 鉴权、网络或清单完整性错误会中止发布。正式写入前再次检查标签，避免并发运行或补跑覆盖已有版本。

## Debian 发布

[Debian 构建文件](../Dockerfile)按固定版本编译 `derper`，APT 精确安装同版本的 Tailscale。完整构建会[断网检查](../.github/scripts/verify-debian.sh) `tailscale`、`tailscaled` 和 `derper` 的实际版本。

```mermaid
flowchart TD
    A["读取并核对 DERP_VERSION"] --> B{"运行来源"}
    B -->|PR| C["构建并验证三个程序"]
    C --> D{"可推送预览镜像？"}
    D -->|否| E["仅报告验证结果"]
    D -->|是| F["推送 PR 标签，记录摘要"]
    B -->|main 推送或派发| G{"正式标签与复用检查"}
    G -->|需重建| H["构建并验证三个程序"]
    G -->|可复用| I["按摘要选取 PR 镜像"]
    H --> J["复查并补齐正式标签"]
    I --> J
    G -->|已存在| K{"是主线当前最高版本？"}
    J --> K
    K -->|否| L["保留 latest"]
    K -->|是| M["按需更新 latest"]
```

Debian 正式发布串行执行。只有目标版本等于 `main` 的固定版本，且为 GHCR 中最高的正式版本时，才会补建或更新 `latest`。已有版本也会执行这项检查，历史补跑不会把 `latest` 降级。

## Alpine 发布

[Alpine 构建文件](../Dockerfile-alpine)使用同一份 Tailscale 源码编译镜像和协议探针。完整构建执行[版本、LocalAPI、TLS、STUN 和 DERP 离线验证](../.github/scripts/verify-alpine.sh)和[分层检查与体积对比](../.github/scripts/compare-images.sh)。探针只用于测试，详见[镜像体积分析](alpine-image-size.md)。

```mermaid
flowchart TD
    A["核对版本与上游提交"] --> B{"运行来源"}
    B -->|main 推送或派发| C{"正式标签与复用检查"}
    C -->|已存在| D["保留正式镜像，跳过构建"]
    C -->|可复用| E["按摘要选取 PR 镜像"]
    C -->|需重建| F["测试并构建镜像和探针"]
    B -->|PR 或指定开发分支| F
    F --> G["运行离线协议探针"]
    G --> H["核对镜像身份、分层残留和体积"]
    H --> I{"发布目标"}
    I -->|外部 PR 或 Dependabot| J["仅报告验证结果"]
    I -->|其他同仓 PR| K["推送预览并记录摘要"]
    I -->|开发分支| L["推送测试标签"]
    I -->|main| M["复查并补齐正式标签"]
    E --> M
    D --> N{"是主线当前最高 Alpine 版本？"}
    M --> N
    N -->|否| O["保留 latest-alpine"]
    N -->|是| P["按需更新 latest-alpine"]
```

Alpine 正式发布串行执行。只有版本与 `main` 的 `Dockerfile-alpine` 一致，且为 GHCR 中最高的 `vX.Y.Z-alpine` 正式版时，才会更新 `latest-alpine`。如果版本标签已存在，工作流直接沿用该镜像补齐 `latest-alpine`。两个标签的清单摘要相同时跳过推送。

### 两种镜像的标签

两种镜像共用 `ghcr.io/neanc/derpin-china`。PR 在创建、重新打开或更新提交时触发验证。外部仓库和 Dependabot 的 PR 只验证。下表用 PR #42、提交前七位 `abcdef0` 举例。

| 场景 | Debian | Alpine |
| --- | --- | --- |
| 可发布的同仓 PR | `vX.Y.Z-pr42-abcdef0` | `vX.Y.Z-pr42-alpine` |
| 正式发布 | `vX.Y.Z` | `vX.Y.Z-alpine` |
| 最新版 | `latest` | `latest-alpine` |
| 指定开发分支 | 无 | `vX.Y.Z-alpine-test` |

## 独立上游镜像

此流程单独构建 [lansepeach/Derp-China-new](https://github.com/lansepeach/Derp-China-new)，发布到 `ghcr.io/neanc/lansepeach/derpin-china-new`。它直接查询 Tailscale 最新正式发布，独立于本仓库的固定版本和双构建流程。

```mermaid
flowchart TD
    A["周一零点或手动运行"] --> B["登录 GHCR 并核对版本"]
    B --> C{"版本标签已存在？"}
    C -->|是| D["主动以失败状态终止"]
    C -->|否| E["克隆上游仓库并构建镜像"]
    E --> F{"容器内版本匹配？"}
    F -->|否| G["停止推送，报告失败"]
    F -->|是| H["推版本标签再推 latest"]
    D --> I["退出 GHCR 并生成摘要"]
    G --> I
    H --> I
```

如果摘要显示“镜像已存在”，这条工作流会返回退出码 `1`。若版本标签已推送而 `latest` 推送失败，摘要会标明“部分成功”。
