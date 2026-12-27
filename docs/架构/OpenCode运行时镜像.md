# OpenCode 运行时镜像

本文说明现行两套 OpenCode 镜像、bio 运行时内部结构，以及沙箱依赖的外部服务。总拓扑见 [架构.md](架构.md)；密钥边界见 [沙箱密钥隔离.md](沙箱密钥隔离.md)。打包命令与 CCR 门禁仍以 [`deploy/opencode-bio/README.md`](../../deploy/opencode-bio/README.md) 为准。

`resource/bio-harness/` 是构建输入和评测材料，不是沙箱现行文件的充分证明。增量构建只窄路径拷贝需要热修的文件。`cases/*/eval_only/` 含标准答案，禁止入镜；`.dockerignore` 已排除这些目录。

---

## 1. 两套镜像，不要混用

| | 本地 sidecar | 预发 / 生产沙箱 |
|---|---|---|
| 镜像 | `deploy/opencode/Dockerfile` 封装的 `ghcr.io/anomalyco/opencode:2.4.3` | `ccr.ccs.tencentyun.com/innoscale/innoscale-opencode-runtime:v2.4.3-bio*` |
| 内容 | OpenCode 二进制 + `deploy/opencode/opencode.json` | pin 基座 + 科研软件 + harness + skills + 案例 `input/` |
| 谁用 | compose 服务 `opencode`，`SANDBOX_MODE=off` 或冒烟 | Broker 按 AGS 工具拉起；本地 `remote` 也用密封配置里声明的 runtime 镜像 |
| 默认 agent | `build` | 不传 `INNOSCALE_DEFAULT_AGENT` 时是 `bioeval`（禁用 skill）；产品环境传 `bioresearch` |

不要在 sidecar 薄封装上重装 bio 依赖。不要把 `resource/bio-harness/` 整目录拷进任何应用镜像。

各环境当前声明的 tag 写在 `config/secrets/docker.<slug>.env` 的 `SANDBOX_RUNTIME_IMAGE`。AGS 实际拉起的镜像以该环境工具模板为准；CI 发布按密封配置对齐工具镜像。已在跑的沙箱不会因为改 tag 自动更换。

---

## 2. bio 运行时分层

```text
v2.4.3 pin 基座
  OpenCode 2.4.3 二进制（禁止改）+ envd + Ubuntu 24.04
        │
        ▼
科研软件层
  /opt/innoscale/bio-python venv
  生信 CLI、中文字体、ADMET-AI / innoscale-admet
        │
        ▼
harness  /opt/innoscale/bio-harness
  AGENTS.md · harness-config.json · plugins · bio_tools.py
  tencent_search_mcp.py · 启动说明
        │
        ▼
skills   /opt/innoscale/skills
  产品对话启用；bioeval 评测模式禁用
        │
        ▼
案例     /opt/innoscale/bio-cases/<case>/input
  只读题面与附件；不得包含 eval_only / 答案 / 轨迹
        │
        ▼
入口     /usr/local/bin/innoscale-opencode-entrypoint
  root 渲染只读配置 → 降权 uid 1000 → opencode serve
```

`/workspace` 与 `/data/opencode` 是挂载点。构建期写进去的文件会在挂载后被挡住，所以固化代码必须放在 `/opt/innoscale/`。工作区里的 `bio_tools.py` 与 `.skills` 由入口在启动时补种。

`/data/opencode` 存放 SQLite，**不要**挂 COS：virtiofs 上 `chmod` 会失败。工作区可以挂本环境约定的 COS 前缀。

---

## 3. Harness 内部

仓库 `resource/bio-harness/` 是构建输入与评测材料，不是沙箱里正在跑的那份文件的充分证明。增量 Dockerfile 只窄路径拷贝需要热修的文件。判断现行行为时，以目标镜像内 `/opt/innoscale/bio-harness/` 为准。

| 组件 | 作用 |
|------|------|
| `AGENTS.md` | 科研方法、答题格式、verifier 规则 |
| `harness-config.json` | 默认 agent、MCP、权限、系统提示 |
| `plugins/bench-guard` | 路径规范化；案例目录只放行 `input/`；拦截公开 benchmark 裸查 |
| `plugins/budget-guard` | 步数 / 时间预算与收尾 |
| `plugins/search-guard` | 检索结果清洗与截断 |
| `plugins/seq-options` | 多命题选择题逐项盲审 |
| `plugins/sync-subagent` | 阻塞等待 `verifier` 返回后再收尾 |
| `plugins/pdf-guard` / `img-fit` / `flatten-alpha` | PDF 与图像读取约束 |
| `bio_tools.py` | 文献、专利、数据库、PDF、图像、序列、克隆 |
| `tencent_search_mcp.py` | `web_search`。现行只走控制面 `/search/v1`，用沙箱已有的 `INNOSCALE_RELAY_API_KEY` |
| 入口脚本 | 按环境渲染 `/etc/opencode` 配置；搜索凭据不进 OpenCode 主进程环境 |

`v2.4.3-bio24-search` 在 bio24 上去掉了 `deepseek_search` MCP 与入口里的本地 deepseek 搜索分支，并把检索说明换成 [`deploy/opencode-bio/search-note-bio24.md`](../../deploy/opencode-bio/search-note-bio24.md)。模型应使用当轮工具列表里的 `web_search`，不要再找 `deepseek_search`。

产品环境必须设置 `SANDBOX_DEFAULT_AGENT=bioresearch`。否则入口按 `bioeval` 启动，skills 不可用。

---

## 4. 外部依赖

```mermaid
flowchart TB
  subgraph sandbox [AGS 沙箱]
    OC[OpenCode]
    H[harness / skills / bio_tools]
    OC --- H
  end

  subgraph cp [本环境控制面 api]
    Relay["/relay/v1"]
    Search["/search/v1"]
    Scp["/scp/v1"]
  end

  subgraph egress [本环境出网]
    Squid[Squid :3128]
  end

  H -->|短时令牌| Relay
  H -->|短时令牌| Search
  H -->|短时令牌| Scp
  H -->|HTTP_PROXY| Squid
  Relay --> LLM[上游模型]
  Search --> WSA[腾讯云 SearchPro]
  Scp --> Hub[SCP Hub]
  Squid --> Sites[白名单站点]
```

| 依赖 | 沙箱侧配置 | 失败时常见表现 |
|------|------------|----------------|
| 控制面 Relay | `INNOSCALE_RELAY_BASE_URL` 必须含 `/v1`，并列入 `NO_PROXY` | 模型零调用 |
| 搜索代持 | `INNOSCALE_SEARCH_URL`；控制面缺 WSA 凭据时不应下发该地址 | `web_search` 不可用或 503 |
| SCP 代持 | `INNOSCALE_SCP_BASE_URL`；缺省时 compose 服务名 `api` 在 AGS 里解析失败 | skill 看到 403 或连错代理 |
| Squid | 工具或实例 env 的 `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY` | 文献抓取与 `webfetch` 失败；`web_search` 仍可走内网代持 |
| 工作区 COS | 工具挂载桶必须与 `SANDBOX_AGS_WORKSPACE_STORAGE` 一致 | `/workspace` 不存在 |

沙箱在 VPC 模式，默认没有公网路由。出网走本环境 Squid，CONNECT 只到 443，不解密 TLS。`NO_PROXY` 必须包含本环境控制面内网 IP，否则 Relay / Search / SCP 会被错误地交给 Squid。

SCP 端点可用性见 [SCP-Hub可用性明细.md](../验收/SCP-Hub可用性明细.md)。Squid 放行名单见 `deploy/squid/allowed-domains.txt`。

---

## 5. 构建与发布边界

- 应用镜像 `web` / `api` 由 CI 构建。bio 运行时镜像在 `deploy/opencode-bio/` 单独构建并推 CCR，不随一次普通应用发布自动重打。
- 推送后用不可变 digest 更新该环境 AGS 工具镜像，并同步密封配置里的 `SANDBOX_RUNTIME_IMAGE`。
- 平行预发（pre2 / pre3）一个环境只认一个工具名 `innoscale-opencode-2-4-3-<slug>`。换镜像改这个工具的 `CustomConfiguration.Image`，不要另建工具：CAM 只授权这一只工具的 ARN。
- 交付门禁：`deploy/opencode-bio/scripts/verify-image.py`。其中第 6 项扫描镜像内硬编码密钥和答案文件名。
- `resource/bio-harness/cases/*/eval_only/` 含标准答案，只供评测侧阅读，禁止进入镜像。`.dockerignore` 排除这些目录。

本地 sidecar 的 pin、官方 App 静态目录见 [开发说明.md](../运维/开发说明.md)「Agent 运行时：OpenCode」与 [OpenCode-App构建物交接.md](../交接/OpenCode-App构建物交接.md)。
