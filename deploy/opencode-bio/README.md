# InnoScale Bio OpenCode 运行时镜像打包与发布手册

> **最新交付版本（2026-12-26）**：`ccr.ccs.tencentyun.com/innoscale/innoscale-opencode-runtime:v2.4.3-bio27`（由 [`Dockerfile.bio27`](Dockerfile.bio27) 直接基于 `main` PR #145 的 `v2.4.3-bio24-search` 构建：完整保留 182 干净技能库、`probe_scp`、Relay header 鉴权搜索、冷恢复 `web` MCP 搜索指引清理与 `deepseek_search_mcp.py` 移除，并统一合入 `bio25`/`bio26` 对话模式逐项盲审双插件同步、多模态 Turn-2 预算同步与 `images/` 图表检测修复；支持紧急回退开关 `BIOAGENT_CONV_SEQ_OPTIONS=0`）  
> **全量构建基线参考**：`v2.4.3-bio17`（下方第 1–8 节记录从 `v2.4.3` Pin 镜像全量构建 `bio15 -> bio17` 的完整规范与避坑指南）  
> **适用人群**：生物 Agent / 沙箱运行时 / 预发与线上部署维护同学  
> **配套环境变量与密钥隔离规范**：[PRE-ENV-VARS.md](../../resource/bio-harness/PRE-ENV-VARS.md)

---

## 1. 概述与镜像演进架构

`innoscale-opencode-runtime:v2.4.3-bio*` 是基于已交付的 `v2.4.3` OpenCode 运行时基镜像逐层叠加的科研沙箱镜像。**所有迭代严格复用底层 `/usr/local/bin/opencode` 二进制（`sha256: 7c057926209cb716e8cacc015db449a4df43d81410b24fd54fcbab6f23efa109`）**，通过多阶段/分层控制确保每一层压缩体积 `< 150 MiB`，避免触发腾讯云 CCR 单层上限。

```mermaid
flowchart LR
    PIN["v2.4.3 Pin 基镜像<br/>(OpenCode 2.4.3 + envd + Ubuntu 24.04)"]
    BIO15["v2.4.3-bio15<br/>(Dockerfile.bio15)<br/>Python venv / 生信 CLI / 中文字体 /<br/>229 skills / T01..T10 仅 input/"]
    BIO17["v2.4.3-bio17 (当前基线)<br/>(Dockerfile.bio17)<br/>torch 拆层 + ADMET-AI 2.0.1 + 6 层通用 CLI +<br/>Tencent WSA MCP + bio17 harness 加固"]
    BIO18["v2.4.3-bio18+ (日常迭代)<br/>(Dockerfile.incremental.example)<br/>增量新增软件 / Python 包 / R 包 / 热修"]

    PIN -->|"全量重打 (--mode full)"| BIO15
    BIO15 -->|"复现 bio17 (--mode bio17)"| BIO17
    BIO17 -->|"推荐日常增量构建"| BIO18
```

---

## 2. 仓库目录结构与文件职责

本分支（`feature/bio-image-build`）已完整同步 `v2.4.3-bio17` 对应的 [`resource/bio-harness/`](../../resource/bio-harness/) 与全量 229 个 [`skills/`](../../skills/)，所有镜像打包资产收口在 `deploy/opencode-bio/`：

| 路径 | 职责说明 |
|---|---|
| `deploy/opencode-bio/README.md` | 本工程手册（架构、三条构建路径、7 条硬规范、门禁与 CCR 推送） |
| `deploy/opencode-bio/Dockerfile.bio15` | 从 `v2.4.3` Pin Digest 重建 `v2.4.3-bio15` 的全量 Dockerfile（分层 pip、生信 CLI、中文字体、只读权限与 `T01..T10` `input/`-only 构建期断言） |
| `deploy/opencode-bio/Dockerfile.bio17` | 基于 `BASE_IMAGE`（默认 `v2.4.3-bio15`）构建 `v2.4.3-bio17`：`torch/lib` 多阶段拆层、`bio16-overlay`（ADMET-AI）、6 层通用 CLI（无 `docker`）、`bio17` harness、`entrypoint.bio17.sh` 与 `opencode` 用户构建期自检 |
| `deploy/opencode-bio/Dockerfile.incremental.example` | 供日常构建 `v2.4.3-bio18+` 的标准增量模板（含 apt 分层、pip 约束安装、R 包示例、harness/skill 热修与必跑自检） |
| `deploy/opencode-bio/bio-software.sh` | `bio15` 阶段分块安装生信 CLI、MCP 客户端、RDKit、pydna、中文字体、matplotlib 样式表及 `.pyc` 预编译脚本 |
| `deploy/opencode-bio/entrypoint.base.sh` | 上游 `v2.4.3` Pin 原始入口脚本（历史对照参考） |
| `deploy/opencode-bio/entrypoint.bio17.sh` | `v2.4.3-bio17` 正式入口脚本（root 渲染只读配置、Tencent WSA MCP 凭据隔离、workspace 补种、自动降权 `uid 1000`） |
| `deploy/opencode-bio/bio16-overlay/` | ADMET-AI 2.0.1 / `chemprop` / `torch==2.15.0+cpu` 依赖锁、`innoscale-admet` CLI、`innoscale_mcp_compat.py` 兼容垫片、重写后的 ADMET 技能与构建期校验脚本 |
| `deploy/opencode-bio/scripts/build-bio-image.py` | 跨平台（Linux / macOS / Windows）统一构建器：临时目录 staging、自动 LF 转换、构建前全量语法与防泄题检查、`--dry-run` 预演 |
| `deploy/opencode-bio/scripts/build-bio17.sh` | 调用 `build-bio-image.py` 的轻量 Bash 包装脚本（支持 `DOCKER_BIN` 环境变量覆盖） |
| `deploy/opencode-bio/scripts/verify-image.py` | 跨平台交付门禁脚本：**零宿主机挂载**，8 大项端到端校验镜像元数据、二进制哈希、权限、防泄题、无密钥、ADMET-AI 与 `uid 1000` 运行态 |
| `deploy/opencode-bio/scripts/push-ccr.py` | 跨平台 CCR 推送与回拉校验脚本：零硬编码凭据、临时 `--config`、重试退避、远端 OCI 压缩层体积校验、按 `@sha256` 回拉校验 |
| `deploy/opencode-bio/scripts/push.sh` | 加固版 Bash CCR 推送脚本（同样使用临时 `DOCKER_CONFIG`，不污染 `~/.docker/config.json`） |
| `deploy/opencode-bio/scripts/{make-harness-config,patch-entrypoint,patch-plugins}.py` | 早期 `bio12`–`bio15` 演进阶段用于将上游 harness 转换为 OpenCode `2.4.3` 格式的历史参考脚本 |
| `deploy/opencode-bio/test/` | 保留的离线 scripted-relay 行为回归套件与说明（见 [test/README.md](test/README.md)） |

---

## 3. 环境前置要求

- **Docker**：Docker 24+（启用 BuildKit，`DOCKER_BUILDKIT=1`），Linux / macOS / Windows Docker Desktop 均可。
- **Python**：Python 3.10+（运行构建、门禁、推送脚本，仅依赖标准库）。
- **Node.js**：Node 18+（构建前自动对 8 个 OpenCode 插件执行 `node --check`）。
- **国内加速镜像源（均支持参数覆盖）**：
  - PyPI：`--pip-index-url https://pypi.tuna.tsinghua.edu.cn/simple`（默认）
  - PyTorch CPU Wheel：`--torch-wheels https://mirrors.aliyun.com/pytorch-wheels/cpu/`（默认；避免 PyPI 拉入数 GB CUDA 依赖）
  - Ubuntu apt：基镜像已指向国内镜像源
- **仓库资产自包含**：本分支已自带最新 `resource/bio-harness/`（含 `bio_tools.py`、`tencent_search_mcp.py`、`harness-config.json`、8 个插件与 `T01..T10` 样例）和全量 229 个 `skills/`，无需再跨分支拼接 checkout。

---

## 4. 三条打包路径（可直接执行）

### 路径 A（推荐，日常增量迭代如 `v2.4.3-bio18`）

适用于在 `v2.4.3-bio17` 之上新增工具包、R/Python 依赖或热修 `bio_tools.py` / `SKILL.md` / `entrypoint`：

1. 复制模板并按需取消注释对应区块：

```bash
cp deploy/opencode-bio/Dockerfile.incremental.example deploy/opencode-bio/Dockerfile.bio18
```

2. 编辑 `Dockerfile.bio18`（务必遵循第 5 节的 7 条硬规范，每个 apt/pip 层压缩后 `< 150 MiB`）。
3. 使用 BuildKit 构建并打上新标签（**绝不要覆盖 `:v2.4.3`**）：

```bash
DOCKER_BUILDKIT=1 docker build \
  -f deploy/opencode-bio/Dockerfile.bio18 \
  --build-arg BASE_IMAGE=ccr.ccs.tencentyun.com/innoscale/innoscale-opencode-runtime:v2.4.3-bio17 \
  --build-arg BIO_TAG=v2.4.3-bio18 \
  -t innoscale-opencode-runtime:v2.4.3-bio18 \
  deploy/opencode-bio
```

4. 执行第 6 节门禁验收与第 7 节 CCR 推送。

---

### 路径 B（复现 `v2.4.3-bio17`）

在已拉取或本地存在 `v2.4.3-bio15` 基镜像时，从仓库根目录运行：

```bash
# 1. 先做干跑校验（在临时目录完成 staging、LF 检查、node --check、py_compile、cases 隔离检查）
python3 deploy/opencode-bio/scripts/build-bio-image.py --mode bio17 --dry-run

# 2. 正式构建（默认基于 CCR 的 v2.4.3-bio15；也可通过 --base-image 指定本地 bio15）
python3 deploy/opencode-bio/scripts/build-bio-image.py \
  --mode bio17 \
  --tag innoscale-opencode-runtime:v2.4.3-bio17
```

Linux/macOS 也可使用包装脚本（支持 `DOCKER_BIN="sudo -n docker"`）：

```bash
bash deploy/opencode-bio/scripts/build-bio17.sh --mode bio17 --tag innoscale-opencode-runtime:v2.4.3-bio17
```

> 若本地已存在 `innoscale-opencode-runtime:v2.4.3-bio15`，可加 `--base-image innoscale-opencode-runtime:v2.4.3-bio15` 避免联网拉取。

---

### 路径 C（从 `v2.4.3` 基镜像全量重打）

当需要修改 `bio15` 底层（如调整生信 CLI、中文字体、全量 229 skills 或 `bio-cases`）时，使用 `--mode full` 按 `v2.4.3 Pin Digest -> bio15-local -> bio17` 两段全量构建：

```bash
# 干跑检查
python3 deploy/opencode-bio/scripts/build-bio-image.py --mode full --dry-run

# 全量构建
python3 deploy/opencode-bio/scripts/build-bio-image.py \
  --mode full \
  --tag innoscale-opencode-runtime:v2.4.3-bio17 \
  --with-bio-software 1
```

---

## 5. 必须遵守的 7 条打包硬性规范（踩坑总结）

1. **CCR 单层压缩体积严格 `< 150 MiB`**
   - **根因**：腾讯云 CCR 在接收约 `~200 MiB` 压缩 blob 的最终 PUT 校验阶段会返回 `502 Bad Gateway`（实测 `203 MiB` 连续失败，`< 150 MiB` 稳定成功；偶发 EOF 可重试恢复）。
   - **做法**：
     - **大型 Python 包多阶段拆层**：参考 `Dockerfile.bio17` 对 `torch==2.15.0+cpu` 的做法，在 staging stage 使用 `pip install --no-deps --no-compile --root /stage-torch`，把 `torch/lib`（约 `122 MiB` 压缩）与其余文件（约 `76 MiB` 压缩）分两次 `COPY` 到最终镜像。
     - **apt 按功能拆层**：`build-essential`、`nodejs/npm`、`default-jre-headless`、`r-base-core`、`libreoffice-core-nogui`、`libreoffice-writer/calc/impress-nogui` 各占一层，且每层末尾必须 `apt-get clean && rm -rf /var/lib/apt/lists/*`。
     - **清理 EMBOSS 冗余索引**：`bio-software.sh` 删掉 `450 MB` 的 TAXONOMY/OBO 索引，仅保留打分矩阵与密码子表。
     - **严禁对 `/opt/innoscale/bio-python/venv` 执行 `chown -R` / `chmod -R`**：会触发 overlayfs copy-up，把整棵 venv 重写进新层（实测单层暴涨至 `320 MiB` 导致推不上 CCR）。
     - **保留 `.pyc` 字节码缓存**：`/opt/innoscale` 对 `uid 1000` 只读，运行时无法写 `.pyc`；新增 Python 包后必须显式运行 `python -m compileall -q`。

2. **严禁修改 `/usr/local/bin/opencode` 二进制**
   - 任何 bio 迭代均不得重编或覆盖 OpenCode 可执行文件。每次构建与推送回拉都必须校验：
     `sha256sum /usr/local/bin/opencode == 7c057926209cb716e8cacc015db449a4df43d81410b24fd54fcbab6f23efa109`。

3. **`uid 1000` (`opencode`) 只读权限与构建期自检**
   - `/opt/innoscale` 下所有文件/目录必须归属 `root:root`，**零 `world-writable`（`-perm -0002`）且零 `uid 1000` 属主**；`COPY` 务必带 `--chown=root:root --chmod=0644`（可执行文件/入口为 `0755`）；`/opt/innoscale/bio-harness/tests` 必须为 `0700`，`README.md` 为 `0600`。
   - 所有依赖导入、CLI 运行与技能可读性校验必须在构建阶段用 `su -s /bin/sh opencode -c ...` 以 `uid 1000` 实测通过，且镜像内**严禁安装 `docker` CLI**。

4. **`/opt/innoscale/bio-cases/` 仅含 `input/`，严防答案泄漏**
   - 容器运行时 Agent 的 `shell` 为 `uid 1000`，任何随镜像打包的参考答案都会被读取。
   - `/opt/innoscale/bio-cases/` 只能包含 10 个 `T[0-9][0-9]_*` 目录，且每个目录下**严格仅有 `input/`**（含非空 `input/prompt.txt`），严禁出现 `eval_only/`、`output/`、`ground_truth*`、`trajectory.*`、`README.md`、`v65_answer*`。

5. **零密钥入镜规范**
   - 严禁把任何真实 API Key、AK/SK、密码、Token 写入 Dockerfile、脚本、配置或镜像环境变量。
   - 完整环境变量契约与密钥隔离方案见 [PRE-ENV-VARS.md](../../resource/bio-harness/PRE-ENV-VARS.md)。
   - `bio17` 启用 Tencent WSA MCP 搜索时，`entrypoint.bio17.sh` 会仅将搜索凭据写入 root 只读配置的 `.mcp.servers.web.environment`，随后从 OpenCode 主进程与 `envd` 进程中彻底 `unset`；生产/预发强烈推荐走控制面 `/search/v1/SearchPro` 代理 + 短效令牌，使沙箱内保持 **0 长期静态密钥**。

6. **禁止将运行时文件写入 `/workspace` 或 `/data`**
   - `/workspace` 与 `/data/opencode` 在预发/线上由 COS/CFS/本地卷动态挂载，镜像构建期写入其中的文件会在挂载后被直接遮蔽。
   - 所有固化代码、技能、配置、Python venv 必须放在 `/opt/innoscale/` 下并通过绝对路径引用；工作区所需的 `bio_tools.py`、`.skills` 软链由 `entrypoint.bio17.sh` 在容器启动时按需补种。

7. **Windows 构建与验证注意事项**
   - 所有 `.sh`、`Dockerfile*`、`.py`、`.js`/`.mjs`、`.json`、`.md` 必须使用 **LF** 换行符（Windows CRLF 会导致 `bash` 报 `$'\r': command not found` 或 shebang 失效）；`build-bio-image.py` 已自动转换并校验 LF。
   - 在 Windows Docker Desktop 下验证镜像时，避免依赖 `-v C:/...:/t:ro` 宿主机挂载路径转换，优先使用零挂载的 `verify-image.py`（通过 stdin 传入 UTF-8 LF 脚本）。

---

## 6. 交付门禁验证

每次构建完新镜像，推送 CCR 之前**必须**执行交付门禁：

```bash
python3 deploy/opencode-bio/scripts/verify-image.py \
  innoscale-opencode-runtime:v2.4.3-bio17 \
  --expected-tag v2.4.3-bio17 \
  --check-layers
```

门禁自动执行以下 8 大项校验（全部 `PASS` 且退出码为 `0` 才允许推送）：

| 编号 | 检查项 | 关键断言 |
|---|---|---|
| 1 | 镜像元数据 | `ai.innoscale.opencode.bio-tag` 匹配目标 tag，`harness`、`pin=v2.4.3`、`version=2.4.3` 完整 |
| 2 | OpenCode 二进制哈希 | `/usr/local/bin/opencode` 的 SHA256 与 Pin 字节级一致 |
| 3 | `/opt/innoscale` 权限 | `root:root` 属主、零 `world-writable`、零 `uid 1000` 属主、`tests=0700`、`README.md=0600` |
| 4 | `bio-cases` 隔离 | 恰好 10 个 `T01..T10` 目录、严格仅 `input/`、`input/prompt.txt` 非空、零答案/评测文件 |
| 5 | Harness 语法完整性 | 入口 `bash -n`、`bio_tools.py`/`tencent_search_mcp.py` `py_compile`、8 个插件 `node --check`、`harness-config.json` `jq` 校验 |
| 6 | 零密钥与零泄漏扫描 | `/opt/innoscale` 与入口零硬编码密钥、ADMET 技能无遗留失效 Key、无 world-readable 答案文件名线索 |
| 7 | `uid 1000` (`opencode`) 运行态 | venv 18 个核心包导入 + `.pyc >= 700`、`innoscale-admet` 推理冒烟、`bio_tools.py --help`、182 个干净 skills 全量可读（`bio17` 基线为 229）、CJK 字体、29 个生信与通用 CLI 全在 PATH 且 `docker` 不存在 |
| 8 | 层结构概览（`--check-layers`） | 输出本地层数与最大未压缩层（真实压缩大小在推送时由 `push-ccr.py` 对远端 OCI manifest 强制校核） |

> 如需在 Linux/macOS 上针对插件行为（`budget-guard`、`config-tamper`、`verifier` 等）做离线 Mock Relay 回归，参见 [test/README.md](test/README.md)。

---

## 7. 推送到腾讯云 CCR 仓库

### 为什么不能直接用 `docker login ccr.ccs.tencentyun.com`？

实测腾讯云 CCR 鉴权端点拒绝无 `scope` 的令牌请求，直接 `docker login` 会返回：

```text
401 unauthorized: no scope specify
```

而带 `scope=repository:<repo>:pull,push` 的 `docker push` / `docker pull` 可以正常拿到短效令牌。因此推送脚本不调用 `docker login`，而是把 Base64 凭据写入**临时目录**的 `config.json`，通过 `docker --config <tmpdir>`（或 `DOCKER_CONFIG=<tmpdir>`）传入，执行完毕在 `finally` / `trap` 中彻底销毁，**既不会报错，也不会污染 `~/.docker/config.json` 或 `/root/.docker/config.json`**。

### 标准推送方式（推荐：`push-ccr.py`）

> **安全提醒**：`CCR_USER` 与 `CCR_PASS` 仅通过环境变量临时传入，**严禁**提交到 Git 或写入文档/脚本。

**Linux / macOS**：

```bash
CCR_USER="<your-ccr-account-id>" \
CCR_PASS="<your-ccr-password>" \
python3 deploy/opencode-bio/scripts/push-ccr.py \
  --local innoscale-opencode-runtime:v2.4.3-bio17 \
  --remote ccr.ccs.tencentyun.com/innoscale/innoscale-opencode-runtime:v2.4.3-bio17 \
  --retries 5
```

**Windows PowerShell**：

```powershell
$env:CCR_USER = "<your-ccr-account-id>"
$env:CCR_PASS = "<your-ccr-password>"
python deploy/opencode-bio/scripts/push-ccr.py `
  --local innoscale-opencode-runtime:v2.4.3-bio17 `
  --remote ccr.ccs.tencentyun.com/innoscale/innoscale-opencode-runtime:v2.4.3-bio17 `
  --retries 5
Remove-Item Env:CCR_USER, Env:CCR_PASS
```

**Bash 备选脚本（`push.sh`）**：

```bash
CCR_USER="<your-ccr-account-id>" \
CCR_PASS="<your-ccr-password>" \
bash deploy/opencode-bio/scripts/push.sh \
  innoscale-opencode-runtime:v2.4.3-bio17 \
  ccr.ccs.tencentyun.com/innoscale/innoscale-opencode-runtime:v2.4.3-bio17
```

### 推送脚本内置安全护栏

- **绝对禁止覆盖 `:v2.4.3`**：即使传入 `--allow-overwrite` 也会被无条件拒绝。
- **默认禁止覆盖已有远端 tag**：推送前先查远端 manifest，目标 tag 已存在时直接报错中止（推荐递增新版本号如 `bio18`；确需覆盖测试 tag 才显式加 `--allow-overwrite`）。
- **自动指数退避重试**：默认最多重试 5 次应对 CCR 偶发 EOF / 502。
- **推送后自动验证**：
  1. 查询远端 OCI manifest，确认**每一层压缩体积 `< 150 MiB`**（`> 150 MiB` 告警、`> 200 MiB` 报错）。
  2. 移除本地 tag 别名，按远端返回的 **`@sha256:...` digest 回拉**并重新校验 `/usr/local/bin/opencode` SHA256 与 Pin 一致。

---

## 8. 预发 / 线上（AGS）接入清单

推送完成并拿到不可变 `@sha256:...` 后，按以下清单切换预发/线上环境（完整变量定义、密钥托管与 Squid 出口白名单以 [PRE-ENV-VARS.md](../../resource/bio-harness/PRE-ENV-VARS.md) 为准）：

1. **创建或更新 AGS 工具模板**
   - 镜像填写刚推送验证的不可变 digest（强烈推荐按 `@sha256:...` 固定，防止 tag 漂移）：
     `ccr.ccs.tencentyun.com/innoscale/innoscale-opencode-runtime@sha256:<pushed-digest>`
   - AGS 工具模板保持 `INNOSCALE_ENVD=on`（49983 探针）、4C/8Gi 规格、COS 工作区挂载（`/data/opencode` 严禁挂 COS，留空或用 CFS）。
2. **更新控制面配置**
   - `SANDBOX_AGS_TOOL_NAME`：指向新建的 AGS 工具模板名（灰度验证通过后再切流量）。
   - `SANDBOX_RUNTIME_IMAGE`：同步更新为对应镜像 tag 或 `@sha256:...`（用于控制面解析 pin 与端口）。
   - `SANDBOX_DEFAULT_AGENT=bioresearch`：必须设为 `bioresearch` 以对终端用户启用 `bio21`/`bio27` 的 182 个干净科研 skills（不传时镜像内默认为评测态 `bioeval`）。
3. **核对必需环境变量与密钥隔离**
   - 模型中继：`SANDBOX_RELAY_BASE_URL` / `INNOSCALE_RELAY_BASE_URL`（须含 `/v1`）、短效 `INNOSCALE_RELAY_API_KEY`、`INNOSCALE_RELAY_MODEL`（默认输出上限已为 `32768`）。
   - 联网搜索（`bio21` / `bio27` 标准路径）：注入控制面内网搜索代理 `INNOSCALE_SEARCH_URL`，`tencent_search_mcp.py` 复用 **`INNOSCALE_RELAY_API_KEY`** 通过 Header 鉴权（控制面沙箱白名单已拒绝单独注入 `INNOSCALE_SEARCH_API_KEY`，且严禁将永久 `TENCENTCLOUD_SECRET_*` 直接透传进沙箱）。
   - 代理与直连：`HTTP_PROXY` / `HTTPS_PROXY` 指向预发机 Squid，`NO_PROXY` 必须包含 `127.0.0.1,localhost,::1,<控制面内网IP>`。
   - 全部控制面与沙箱变量清单、STS 过渡方案及 Squid 放行域名请查阅 [PRE-ENV-VARS.md](../../resource/bio-harness/PRE-ENV-VARS.md)。
