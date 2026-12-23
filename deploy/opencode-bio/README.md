# InnoScale Bio OpenCode 运行时镜像打包与发布手册

> **当前基线版本**：`ccr.ccs.tencentyun.com/innoscale/innoscale-opencode-runtime:v2.4.3-bio17`  
> **适用分支**：`feature/bio-image-build`（基于 `feature/bio-opencode-harness` 切出）  
> **适用人群**：生物 Agent / 沙箱运行时 / 预发与线上部署维护同学  
> **配套环境变量与密钥隔离规范**：[PRE-ENV-VARS.md](../../resource/bio-harness/PRE-ENV-VARS.md)

---

## 1. 概述与镜像演进架构

`innoscale-opencode-runtime:v2.4.3-bio*` 是基于已交付的 `v2.4.3` OpenCode 运行时基镜像逐层叠加的科研沙箱镜像。**所有迭代严格复用底层 `/usr/local/bin/opencode` 二进制（`sha256: 7c057926209cb716e8cacc015db449a4df43d81410b24fd54fcbab6f23efa109`）**，通过多阶段/分层控制确保每一层压缩体积 `< 150 MiB`，避免触发腾讯云 CCR 单层上限。

```mermaid
flowchart LR
    PIN["v2.4.3 Pin 基镜像 - OpenCode 2.4.3 + envd + Ubuntu 24.04"]
    BIO15["v2.4.3-bio15 (Dockerfile.bio15) - venv / 生信 CLI / CJK 字体 / 229 skills / T01..T10 input"]
    BIO17["v2.4.3-bio17 基线 (Dockerfile.bio17) - torch 拆层 + ADMET-AI + 6 层通用 CLI + Tencent WSA"]
    BIO18["v2.4.3-bio18+ 迭代 (Dockerfile.incremental.example) - 增量 CLI / Python / R / Conda / 热修"]

    PIN -->|"全量重打 (--mode full)"| BIO15
    BIO15 -->|"复现 bio17 (--mode bio17)"| BIO17
    BIO17 -->|"推荐日常增量构建"| BIO18
```

---

## 2. 仓库目录结构与文件职责

本分支（`feature/bio-image-build`）直接基于 `feature/bio-opencode-harness` 构建，已完整自带 `v2.4.3-bio17` 对应的 [`resource/bio-harness/`](../../resource/bio-harness/)（含 `bio_tools.py`、`tencent_search_mcp.py`、`harness-config.json`、8 个插件与 `T01..T10` 评测题）以及与 `v2.4.3-bio15` 字节级一致的全量 229 个 [`skills/`](../../skills/)（348 文件；经 `bio16-overlay/` 叠加后与 `v2.4.3-bio17` 100% 一致）。所有镜像打包资产收口在 `deploy/opencode-bio/`：

| 路径 | 职责说明 |
|---|---|
| `deploy/opencode-bio/README.md` | 本工程手册（架构、基线清单、CCR 拉取与三条构建路径、7 条硬规范、门禁与本地冒烟、CCR 推送与排障） |
| `deploy/opencode-bio/Dockerfile.bio15` | 从 `v2.4.3` Pin Digest 重建 `v2.4.3-bio15` 的全量 Dockerfile（分层 pip、生信 CLI、中文字体、只读权限与 `T01..T10` `input/`-only 构建期断言） |
| `deploy/opencode-bio/Dockerfile.bio17` | 基于 `BASE_IMAGE`（默认 `v2.4.3-bio15`）构建 `v2.4.3-bio17`：`torch/lib` 多阶段拆层、`bio16-overlay`（ADMET-AI）、6 层通用 CLI（无 `docker`）、`bio17` harness、`entrypoint.bio17.sh` 与 `opencode` 用户构建期自检 |
| `deploy/opencode-bio/Dockerfile.incremental.example` | 供日常构建 `v2.4.3-bio18+` 的标准增量模板（含 apt 分层、pip 约束安装、R 包、micromamba/conda、harness/skill 热修与必跑自检） |
| `deploy/opencode-bio/bio-software.sh` | `bio15` 阶段分块安装生信 CLI、MCP 客户端、RDKit、pydna、中文字体、matplotlib 样式表及 `.pyc` 预编译脚本 |
| `deploy/opencode-bio/entrypoint.base.sh` | 上游 `v2.4.3` Pin 原始入口脚本（历史对照参考） |
| `deploy/opencode-bio/entrypoint.bio17.sh` | `v2.4.3-bio17` 正式入口脚本（root 渲染只读配置、Tencent WSA MCP 凭据隔离、workspace 补种、自动降权 `uid 1000`） |
| `deploy/opencode-bio/bio16-overlay/` | ADMET-AI 2.0.1 / `chemprop` / `torch==2.15.0+cpu` 依赖锁、`innoscale-admet` CLI、`innoscale_mcp_compat.py` 兼容垫片、重写后的 ADMET 技能与构建期校验脚本 |
| `deploy/opencode-bio/scripts/pull-ccr.py` | 跨平台私有 CCR 拉取与只读检视脚本：零硬编码凭据、临时 `--config`（禁用 `docker login`）、支持 `:tag` 与 `@sha256:...` 退避重试拉取、`--tag-as` 本地重打标签、`--inspect-only` 远端层体积只读审计、`--list-tags` 查全量标签 |
| `deploy/opencode-bio/scripts/build-bio-image.py` | 跨平台（Linux / macOS / Windows）统一构建器：临时目录 staging、自动 LF 转换、构建前全量语法与防泄题检查、`--bio-tag` 标签管理、`--dry-run` 预演 |
| `deploy/opencode-bio/scripts/build-bio17.sh` | 调用 `build-bio-image.py` 的轻量 Bash 包装脚本（自动探测 `python3`/`python` 3.10+，支持 `DOCKER_BIN` 覆盖） |
| `deploy/opencode-bio/scripts/verify-image.py` | 跨平台交付门禁脚本：**零宿主机挂载**，8 大项端到端校验镜像元数据、二进制哈希、权限、防泄题、无密钥、ADMET-AI 与 `uid 1000` 运行态（向前兼容 `bio18+` 新增技能与插件） |
| `deploy/opencode-bio/scripts/push-ccr.py` | 跨平台 CCR 推送与回拉校验脚本：零硬编码凭据、临时 `--config`、重试退避、远端 OCI 压缩层体积校验、按 `@sha256` 退避回拉校验 |
| `deploy/opencode-bio/scripts/push.sh` | 加固版 Bash CCR 推送脚本（同样通过 `docker --config <tmpdir>` 隔离凭据，支持 `DOCKER="sudo -n docker"`，不污染 `~/.docker/config.json`） |
| `deploy/opencode-bio/scripts/{make-harness-config,patch-entrypoint,patch-plugins}.py` | 早期 `bio12`–`bio14` 演进阶段将上游 OpenCode 2.1.4 harness 转换为 2.4.3 格式的**历史参考脚本**（**严禁**对已打补丁的 `bio17` 插件/配置/入口重复运行） |
| `deploy/opencode-bio/test/` | 保留的离线 scripted-relay 行为回归套件与 `bio17+` 兼容性说明（见 [test/README.md](test/README.md)） |

---

## 3. 当前 `v2.4.3-bio17` 基线内置软件与层清单

增量开发 `v2.4.3-bio18+` 前，先核对以下已内置清单，避免重复安装导致体积膨胀或版本冲突（总计 **54 OCI 层**，展开约 **5.12 GiB**，**全部单层压缩 `< 150 MiB`**）：

| 层级阶段 | 包含内容与代表版本 | 层数与体积说明 |
|---|---|---|
| **v2.4.3 Pin 基镜像** | Ubuntu 24.04、OpenCode `2.4.3`（固定 SHA256）、`envd v0.5.14`、`tini`、`jq`、`curl`、`git`、`bash`、`opencode` (`uid 1000`) | 复用底层全部 Pin 层（约 731 MB 展开） |
| **bio15 Python venv** (`/opt/innoscale/bio-python/venv`) | Python 3.12：`numpy`、`scipy`、`pandas`、`matplotlib`、`biopython`、`primer3-py`、`pymupdf` (`fitz`)、`pillow`、`beautifulsoup4`、`lxml`、`httpx`、`requests`、`openpyxl`、`python-docx`、`pyxlsb`、`xlrd`、`mcp`、`fastmcp`、`python-pptx`、`rdkit`、`pydna==5.5.16` + 完整 `.pyc` 缓存 | 分 4 层基础 pip + 3 层 bio-software pip + 1 层 pycache（均 `< 150 MiB` 压缩） |
| **bio15 生信 CLI 工具** (16 个 apt 包，21+ 个核心工具) | `blastn` / `blastp` / `makeblastdb` (`ncbi-blast+`)、`hmmsearch` / `hmmbuild` (`hmmer`)、`mafft`、`muscle`、`clustalo`、`fasttree`、`needle` / `transeq` / `infoseq` (`emboss`，已清理 450 MB TAXONOMY/OBO 索引)、`seqtk`、`primer3_core`、`samtools`、`bcftools`、`tabix`、`bedtools`、`bwa`、`minimap2`、`fastp` | 1 层 `bio-software.sh cli` |
| **bio15 中文字体与绘图** | `fonts-noto-cjk`（Noto Sans/Serif/Mono CJK SC）、`fonts-wqy-microhei`、`fonts-droid-fallback`，`matplotlibrc` 与 7 个内置 style sheet 已配置中文回退（`MPLCONFIGDIR=/tmp/.matplotlib`） | 2 层（`fonts` + `styles`） |
| **bio15 资产与隔离样例** | `/opt/innoscale/bio-harness/`（8 插件、`bio_tools.py`、`stage-case.py`、`AGENTS.md`）、`/opt/innoscale/bio-python/`（`sitecustomize.py` + `site/imgfit.py`）、`/opt/innoscale/skills/`（229 技能）、`/opt/innoscale/bio-cases/`（`T01..T10` 严格仅 `input/`） | root 只读（`tests=0700`、`README.md=0600`） |
| **bio17 ADMET-AI + PyTorch** | `torch==2.15.0+cpu`（多阶段拆成 `torch/lib` ~122 MiB 压缩 + 其余 ~76 MiB 压缩）、`admet_ai==2.0.1`、`chemprop==2.2.4`、`scikit-learn`、`seaborn`、`lightning`、`innoscale-admet` CLI、`innoscale_mcp_compat.py` + `.pth`、重写 2 个 ADMET 技能 + 194 个 SCP Hub 不可用提示 | 3 个核心包层 + 技能/脚本小层 |
| **bio17 通用 CLI 运行时** (11 个，分 6 层) | 层 1：`file`、`xz`、`make`、`gcc`、`g++`；层 2：`node`、`npm`；层 3：`java` (`default-jre-headless`)；层 4：`Rscript` (`r-base-core`)；层 5：`libreoffice-common` + `libreoffice-core-nogui`；层 6：`libreoffice-writer/calc/impress-nogui`（**严禁安装 `docker`**） | 6 个独立 `apt` 层（每层 `< 150 MiB` 压缩） |
| **bio17 Harness 加固与检索** | `bio_tools.py`（EPMC/patent 熔断、`clonesim` GenBank/FASTA、`pymupdf` 无警告）、`tencent_search_mcp.py`、`search-note-tencent.md`、`AGENTS.md`、`harness-config.json`、`plugins/bench-guard/index.js`（rootfs 递归扫描防护）、`entrypoint.bio17.sh` | 7 个小文件层 + 1 层构建期自检 |

---

## 4. 环境前置要求

- **Docker**：Docker 24+（启用 BuildKit，`DOCKER_BUILDKIT=1`），Linux / macOS / Windows Docker Desktop 均可。
- **Python**：Python 3.10+（运行构建、门禁、推送脚本，仅依赖标准库）。
- **Node.js**（推荐）：Node 18+（构建前自动对 8 个 OpenCode 插件执行本地 `node --check`；若本机未安装，脚本会自动尝试本地 Docker 镜像校验，最终由 `Dockerfile.bio17` 在容器内强制校验）。
- **国内加速镜像源（均支持参数覆盖）**：
  - PyPI：`--pip-index-url https://pypi.tuna.tsinghua.edu.cn/simple`（默认）
  - PyTorch CPU Wheel：`--torch-wheels https://mirrors.aliyun.com/pytorch-wheels/cpu/`（默认；若需提速可切南京大学镜像 `--torch-wheels https://mirror.nju.edu.cn/pytorch/whl/cpu/torch/`；严禁使用 PyPI 默认源以免拉入数 GB CUDA 依赖）
  - Ubuntu apt：基镜像已指向国内镜像源
- **仓库资产自包含**：本分支已自带最新 `resource/bio-harness/` 和全量 229 个 `skills/`，无需跨分支拼接 checkout。

---

## 5. 端到端打包路径（先拉基镜像，再按需构建）

### Step 0：拉取私有 CCR 基础镜像（禁用 `docker login`）

`ccr.ccs.tencentyun.com/innoscale/innoscale-opencode-runtime` 为私有镜像仓库，且**直接运行 `docker login ccr.ccs.tencentyun.com` 会报 `401 unauthorized: no scope specify`**。在新机器上执行 `docker build` 之前，必须先用 `scripts/pull-ccr.py` 拉取所需基础镜像（仅从环境变量读取 `CCR_USER` / `CCR_PASS`，使用临时 `docker --config <tmpdir>` 并在 `finally` 中自动销毁，不污染 `~/.docker/config.json`）：

> **安全提醒**：`CCR_USER` 与 `CCR_PASS` 仅通过环境变量临时传入，**严禁**硬编码进命令历史脚本、Dockerfile 或 Git 仓库。

**Linux / macOS（按需选择对应路径的基础镜像）**：

```bash
# 路径 A（日常增量迭代 bio18+）：拉取 v2.4.3-bio17 基线
CCR_USER="<your-ccr-account-id>" CCR_PASS="<your-ccr-password>" \
python3 deploy/opencode-bio/scripts/pull-ccr.py \
  --image ccr.ccs.tencentyun.com/innoscale/innoscale-opencode-runtime:v2.4.3-bio17

# 路径 B（复现 v2.4.3-bio17）：拉取 v2.4.3-bio15 并可同步打本地短标签
CCR_USER="<your-ccr-account-id>" CCR_PASS="<your-ccr-password>" \
python3 deploy/opencode-bio/scripts/pull-ccr.py \
  --image ccr.ccs.tencentyun.com/innoscale/innoscale-opencode-runtime:v2.4.3-bio15 \
  --tag-as innoscale-opencode-runtime:v2.4.3-bio15

# 路径 C（--mode full 从 v2.4.3 Pin 全量重打）：按不可变 @sha256 digest 拉取 Pin 基镜像
CCR_USER="<your-ccr-account-id>" CCR_PASS="<your-ccr-password>" \
python3 deploy/opencode-bio/scripts/pull-ccr.py \
  --image ccr.ccs.tencentyun.com/innoscale/innoscale-opencode-runtime@sha256:9c4b79b89a8a0a21d4c8de40e8b11bbbc177df2eef108d2340738dcae19f8aec

# 只读检视远端 OCI manifest 与压缩层体积（不下载 blob，快速核对最大单层是否 < 150 MiB）
CCR_USER="<your-ccr-account-id>" CCR_PASS="<your-ccr-password>" \
python3 deploy/opencode-bio/scripts/pull-ccr.py --inspect-only \
  --image ccr.ccs.tencentyun.com/innoscale/innoscale-opencode-runtime:v2.4.3-bio17

# 只读列出 CCR 仓库已有标签（按字母排序，便于确认最新版本号）
CCR_USER="<your-ccr-account-id>" CCR_PASS="<your-ccr-password>" \
python3 deploy/opencode-bio/scripts/pull-ccr.py --list-tags
```

**Windows PowerShell**：

```powershell
$env:CCR_USER = "<your-ccr-account-id>"
$env:CCR_PASS = "<your-ccr-password>"
python deploy/opencode-bio/scripts/pull-ccr.py `
  --image ccr.ccs.tencentyun.com/innoscale/innoscale-opencode-runtime:v2.4.3-bio17
# 只读检视远端层体积 / 列出远端标签：
python deploy/opencode-bio/scripts/pull-ccr.py --inspect-only `
  --image ccr.ccs.tencentyun.com/innoscale/innoscale-opencode-runtime:v2.4.3-bio17
python deploy/opencode-bio/scripts/pull-ccr.py --list-tags
Remove-Item Env:CCR_USER, Env:CCR_PASS
```

> **提示**：如遇偶发 CCR 拉取超时或 EOF，`pull-ccr.py` 默认自动指数退避重试 5 次（可用 `--retries N` 调整，需 `sudo` 时传 `--docker-bin "sudo -n docker"`）。

---

### 路径 A（推荐，日常增量迭代如 `v2.4.3-bio18`）

适用于在 `v2.4.3-bio17` 之上新增专有科研软件（CLI / Python / R / Conda）或热修 `bio_tools.py` / `SKILL.md` / `entrypoint`：

1. 复制模板并按需取消注释对应区块：

```bash
cp deploy/opencode-bio/Dockerfile.incremental.example deploy/opencode-bio/Dockerfile.bio18
```

2. 按软件类型选择标准增量写法（**每一层压缩后务必 `< 150 MiB`**，完整模板见 `Dockerfile.incremental.example`）：

   - **新增系统 / 生信 CLI（`apt`）**：每类重型工具独立一个 `RUN`，末尾清缓存，严禁装 `docker.io`：
     ```dockerfile
     RUN DEBIAN_FRONTEND=noninteractive apt-get update -qq \
       && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends iqtree cd-hit \
       && apt-get clean && rm -rf /var/lib/apt/lists/*
     ```
   - **新增 Python 包（`/opt/innoscale/bio-python/venv`）**：**必须先 `pip freeze > /tmp/installed.txt` 再 `--constraint`** 锁死既有依赖（防止升级 `numpy`/`rdkit`/`torch`），并在同一层预编译 `.pyc`；单轮下载超 ~120 MiB 压缩体积时采用多阶段 `--root /stage-pkg` 拆层（参考 `Dockerfile.bio17` 的 `torch/lib`）：
     ```dockerfile
     RUN set -eu; \
         "$VENV/bin/pip" freeze > /tmp/installed.txt; \
         "$VENV/bin/pip" install --no-cache-dir --index-url "$PIP_INDEX_URL" \
           --constraint /tmp/installed.txt "anndata==0.11.4" "scanpy==1.11.1"; \
         "$VENV/bin/pip" check; \
         "$VENV/bin/python" -m compileall -q "$SITE_PACKAGES/anndata" "$SITE_PACKAGES/scanpy"; \
         rm -f /tmp/installed.txt
     ```
   - **新增 R 包**：直接装入系统 R 库并清理 `/tmp/Rtmp*`：
     ```dockerfile
     RUN Rscript -e "options(repos = c(CRAN = '${CRAN_MIRROR}')); install.packages(c('ggplot2', 'data.table'), Ncpus = 2)" \
       && rm -rf /tmp/Rtmp*
     ```
   - **新增 Conda / Bioconda 工具（推荐 `micromamba` 隔离目录）**：装在 `/opt/innoscale/conda/<env>`，仅把目标 CLI 软链到 `/usr/local/bin/`，**不要把 conda `bin/` 放到 `PATH` 最前**（以免遮蔽 `/opt/innoscale/bio-python/venv/bin/python`）：
     ```dockerfile
     RUN set -eu; \
         curl -fsSL https://micro.mamba.pm/api/micromamba/linux-64/latest \
           | tar -xj -C /usr/local/bin --strip-components=1 bin/micromamba; \
         micromamba create -y -p /opt/innoscale/conda/bioconda -c conda-forge -c bioconda seqkit=2.9.0; \
         micromamba clean -a -y; \
         ln -sf /opt/innoscale/conda/bioconda/bin/seqkit /usr/local/bin/seqkit; \
         chown -R root:root /opt/innoscale/conda && chmod -R a+rX,go-w /opt/innoscale/conda
     ```

3. 使用 BuildKit 构建并打上新标签（**绝不要覆盖 `:v2.4.3`**；若需要 `COPY` `resource/bio-harness/` 或 `skills/` 中的特定文件，上下文传仓库根目录 `.`，根目录 `.dockerignore` 已自动排除 `.git/` 与本地密钥）：

> **⚠️ 严防评测答案泄漏（重要）**：仓库根目录 `.dockerignore` **不会排除** `resource/bio-harness/cases/`（该目录下含 `eval_only/` 评测参考答案）。若以仓库根目录 `.` 为构建上下文做热更，**只能逐文件 `COPY` 特定白名单文件**（如 `resource/bio-harness/bio_tools.py`、`resource/bio-harness/AGENTS.md`），**严禁执行** `COPY resource/bio-harness/ /opt/innoscale/bio-harness/`（否则会把 `cases/*/eval_only/` 评测答案直接打进镜像！）。`Dockerfile.incremental.example` 末尾已内置构建期防泄题断言。

```bash
DOCKER_BUILDKIT=1 docker build \
  -f deploy/opencode-bio/Dockerfile.bio18 \
  --build-arg BASE_IMAGE=ccr.ccs.tencentyun.com/innoscale/innoscale-opencode-runtime:v2.4.3-bio17 \
  --build-arg BIO_TAG=v2.4.3-bio18 \
  -t innoscale-opencode-runtime:v2.4.3-bio18 \
  .
```

4. 执行第 8 节门禁验收与第 9 节 CCR 推送。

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

Linux / macOS / Windows Git Bash 也可使用包装脚本（支持 `DOCKER_BIN="sudo -n docker"`）：

```bash
bash deploy/opencode-bio/scripts/build-bio17.sh --mode bio17 --tag innoscale-opencode-runtime:v2.4.3-bio17
```

> **提示**：
> - 若本地已存在 `innoscale-opencode-runtime:v2.4.3-bio15`，加 `--base-image innoscale-opencode-runtime:v2.4.3-bio15` 可避免联网拉取。
> - 若本地测试标签不含 `v*-bio*` 后缀（例如 `--tag bio17-repro-audit:test`），`build-bio-image.py` 会自动把 OCI 标签 `ai.innoscale.opencode.bio-tag` 保持为 `v2.4.3-bio17`（如需自定义，显式传 `--bio-tag <tag>`）。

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

## 6. 必须遵守的 7 条打包硬性规范

1. **CCR 单层压缩体积严格 `< 150 MiB`**
   - **根因**：腾讯云 CCR 在接收约 `~200 MiB` 压缩 blob 的最终 PUT 校验阶段会返回 `502 Bad Gateway`（实测 `203 MiB` 连续失败，`< 150 MiB` 稳定成功；偶发 EOF 可重试恢复）。
   - **做法**：
     - **大型 Python 包多阶段拆层**：参考 `Dockerfile.bio17` 对 `torch==2.15.0+cpu` 的做法，在 staging stage 使用 `pip install --no-deps --no-compile --root /stage-torch`，把 `torch/lib`（约 `122 MiB` 压缩）与其余文件（约 `76 MiB` 压缩）分两次 `COPY` 到最终镜像。
     - **apt 按功能拆层**：每类工具独立一层，且每层末尾必须 `apt-get clean && rm -rf /var/lib/apt/lists/*`。
     - **清理冗余大型索引**：例如 `bio-software.sh` 删掉 `450 MB` 的 EMBOSS TAXONOMY/OBO 索引。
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

6. **禁止将运行时文件写入 `/workspace` 或 `/data`**
   - `/workspace` 与 `/data/opencode` 在预发/线上由 COS/CFS/本地卷动态挂载，镜像构建期写入其中的文件会在挂载后被直接遮蔽。
   - 所有固化代码、技能、配置、Python venv 必须放在 `/opt/innoscale/` 下并通过绝对路径引用；工作区所需的 `bio_tools.py`、`.skills` 软链由 `entrypoint.bio17.sh` 在容器启动时按需补种。

7. **Windows 构建与验证注意事项**
   - 所有 `.sh`、`Dockerfile*`、`.py`、`.js`/`.mjs`、`.json`、`.md` 必须使用 **LF** 换行符；`build-bio-image.py` 已自动转换并校验 LF。
   - 在 Windows Docker Desktop 下验证镜像时，避免依赖 `-v C:/...:/t:ro` 宿主机挂载路径转换，优先使用零挂载的 `verify-image.py`（通过 stdin 传入 UTF-8 LF 脚本）。

---

## 7. `bio17` 联网搜索模式与密钥隔离机制

`entrypoint.bio17.sh` 在容器启动时根据环境变量按以下优先级自动选择搜索通道（详情与全部变量契约见 [PRE-ENV-VARS.md](../../resource/bio-harness/PRE-ENV-VARS.md)）：

| 优先级 | 模式 | 触发条件 | 实际生效工具与隔离策略 |
|---|---|---|---|
| 1 | **`deepseek`**（离线评测回放） | `DSH_SEARCH_BASE_URL=http://127.0.0.1:*/v1/tools` 且 `DSH_SEARCH_API_KEY` 非空 | 保留 `mcp.servers.deepseek`（`deepseek_search_mcp.py`），移除 `mcp.servers.web` |
| 2 | **`tencent`**（`bio17` 预发/线上推荐） | 设置 `INNOSCALE_SEARCH_URL`（推荐控制面代理），或 `TENCENT_WSA_API_KEY`，或 `TENCENT_WSA_SECRET_ID`+`KEY` / `TENCENTCLOUD_SECRET_ID`+`KEY` | 保留 `mcp.servers.web`（`tencent_search_mcp.py`，暴露 `web_search`），禁用内置 `websearch` 并注入 `search-note-tencent.md`；搜索凭据仅写入 root 属主只读目录 `/run/innoscale-opencode/config/opencode.json`（`0640 root:1000`）的 `.mcp.servers.web.environment`，随后从 OpenCode 主进程与 `envd` 进程环境彻底 `unset` |
| 3 | **`websearch`**（默认兜底） | 上述均未配置 | 移除 `deepseek` 与 `web` 两个 MCP，回落到 OpenCode 内置 `websearch`（`harness-config.json` 默认 `provider: "tinyfish"`，可通过 `INNOSCALE_WEBSEARCH_PROVIDER` 覆盖），并注入 `search-note.md` |

> **安全建议**：预发与线上强烈推荐走控制面 `/search/v1/SearchPro` 代理（注入 `INNOSCALE_SEARCH_URL` + 短效 `INNOSCALE_SEARCH_API_KEY`），严禁将长期静态 `TENCENTCLOUD_SECRET_*` 直接注入沙箱。

---

## 8. 交付门禁验证

每次构建完新镜像，推送 CCR 之前**必须**执行交付门禁：

```bash
python3 deploy/opencode-bio/scripts/verify-image.py \
  innoscale-opencode-runtime:v2.4.3-bio17 \
  --expected-tag v2.4.3-bio17 \
  --check-layers
```

门禁自动执行以下 8 大项校验（全部 `PASS` 且退出码为 `0` 才允许推送；已向前兼容 `bio18+` 新增技能与插件）：

| 编号 | 检查项 | 关键断言 |
|---|---|---|
| 1 | 镜像元数据 | `ai.innoscale.opencode.bio-tag` 匹配目标 tag，`harness`、`pin=v2.4.3`、`version=2.4.3` 完整 |
| 2 | OpenCode 二进制哈希 | `/usr/local/bin/opencode` 的 SHA256 与 Pin 字节级一致 |
| 3 | `/opt/innoscale` 权限 | `root:root` 属主、零 `world-writable`、零 `uid 1000` 属主、`tests=0700`、`README.md=0600` |
| 4 | `bio-cases` 隔离 | 恰好 10 个 `T01..T10` 目录、严格仅 `input/`、`input/prompt.txt` 非空、零答案/评测文件 |
| 5 | Harness 语法与安全完整性 | 入口 `bash -n` + Tencent WSA 隔离逻辑、`bio_tools.py`/`tencent_search_mcp.py` `py_compile`、`>= 8` 个插件 `node --check` + `bench-guard` v17 防护函数、`harness-config.json` `jq` 校验（含零字面搜索密钥断言） |
| 6 | 零密钥与零泄漏扫描 | `/opt/innoscale` 与入口零硬编码密钥、ADMET 技能无遗留失效 Key、无 world-readable 答案文件名线索 |
| 7 | `uid 1000` (`opencode`) 运行态 | venv 18 个核心包导入 + `.pyc >= 700`、`innoscale-admet` 推理冒烟、`bio_tools.py --help`、`>= 229` skills 全量可读、CJK 字体、29 个生信与通用 CLI 全在 PATH 且 `docker` 不存在 |
| 8 | 层结构概览（`--check-layers`） | 输出本地层数与最大未压缩层（真实压缩大小在推送时由 `push-ccr.py` 对远端 OCI manifest 强制校核） |

> 如需进一步验证 26 项生信 CLI 真实计算（零宿主机挂载，Linux / macOS / Windows 通用），可直接通过 stdin 运行 `test/tools.sh`：
> ```bash
> docker run --rm -i --user 1000:1000 --entrypoint /bin/sh \
>   innoscale-opencode-runtime:v2.4.3-bio17 -s < deploy/opencode-bio/test/tools.sh
> ```
> 如需在 Linux/macOS 上针对插件行为（`budget-guard`、`config-tamper`、`verifier` 等）做离线 Mock Relay 回归，参见 [test/README.md](test/README.md)。

### 本地容器运行态冒烟验证（零宿主机挂载，Windows / Linux / macOS 通用）

门禁脚本通过后，建议本地拉起容器验证 `entrypoint.bio17.sh`、`/api/info` 健康检查与 `stage-case.py` 样例布题（无需任何 `-v` 宿主机挂载）：

> **变量名提醒**：容器内 Basic Auth 口令变量名为 **`OPENCODE_SERVER_PASSWORD`**（`OPENCODE_PASSWORD` 仅用于控制面派生单箱口令，传入容器会被忽略导致启动退出码 `64`）。以下全部密钥均请使用本地临时测试值或短效令牌，切勿写入脚本提交。

```bash
# 1. 启动本地容器（可选传入 INNOSCALE_DEFAULT_AGENT=bioresearch 启用 229+ skills；
#    如需验证 Tencent WSA 联网检索，可追加 TENCENT_WSA_SECRET_ID / TENCENT_WSA_SECRET_KEY
#    或控制面代理 INNOSCALE_SEARCH_URL / INNOSCALE_SEARCH_API_KEY）
docker run -d --name bio-smoke -p 127.0.0.1:4096:4096 \
  -e INNOSCALE_RELAY_BASE_URL="https://<your-openai-compatible-relay>/v1" \
  -e INNOSCALE_RELAY_API_KEY="<your-short-lived-relay-key>" \
  -e INNOSCALE_RELAY_MODEL="<your-model-id>" \
  -e OPENCODE_SERVER_PASSWORD="<your-local-smoke-password>" \
  -e INNOSCALE_DEFAULT_AGENT="bioresearch" \
  innoscale-opencode-runtime:v2.4.3-bio17

# 2. 查看启动日志（核对 pin、harness、229 skills、agents、search 模式与 root 只读配置路径）
docker logs bio-smoke

# 3. 校验 GET /api/info 健康检查（任选其一：宿主机 curl 或容器内置 healthcheck）
curl -fsS -u "opencode:<your-local-smoke-password>" http://127.0.0.1:4096/api/info
docker exec bio-smoke /usr/local/bin/innoscale-opencode-healthcheck && echo "healthcheck OK"

# 4. 以 uid 1000 在容器内布题验证 stage-case.py（零挂载，跨平台）
docker exec -u 1000 bio-smoke python3 /opt/innoscale/bio-harness/stage-case.py \
  /opt/innoscale/bio-cases/T01_lab_seqqa2_gibson_retrieve /workspace
docker exec -u 1000 bio-smoke head -n 5 /workspace/solver-prompt.txt

# 5. 验证完成后清理测试容器
docker rm -f bio-smoke
```

---

## 9. 推送到腾讯云 CCR 仓库

### 为什么不能直接用 `docker login ccr.ccs.tencentyun.com`？

实测腾讯云 CCR 鉴权端点拒绝无 `scope` 的令牌请求，直接 `docker login` 会返回：

```text
401 unauthorized: no scope specify
```

而带 `scope=repository:<repo>:pull,push` 的 `docker push` / `docker pull` 可以正常拿到短效令牌。因此拉取脚本（`pull-ccr.py`）与推送脚本（`push-ccr.py` / `push.sh`）均不调用 `docker login`，而是把 Base64 凭据写入**临时目录**的 `config.json`，通过 `docker --config <tmpdir>` 传入（同时兼容 `sudo -n docker`），执行完毕在 `finally` / `trap` 中彻底销毁，**既不会报错，也不会污染 `~/.docker/config.json` 或 `/root/.docker/config.json`**。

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
- **默认禁止覆盖已有远端 tag**：`push-ccr.py` 推送前先查远端 manifest，目标 tag 已存在时直接报错中止（推荐递增新版本号如 `bio18`；确需覆盖测试 tag 才显式加 `--allow-overwrite`）。
- **自动指数退避重试**：默认最多重试 5 次应对 CCR 偶发 EOF / 502。
- **推送后自动验证**：
  1. 查询远端 OCI manifest，确认**每一层压缩体积 `< 150 MiB`**（`> 150 MiB` 告警、`> 200 MiB` 报错）。
  2. 按远端返回的 **`@sha256:...` digest 回拉**并重新校验 `/usr/local/bin/opencode` SHA256 与 Pin 一致。

---

## 10. 预发 / 线上（AGS）接入清单

推送完成并拿到不可变 `@sha256:...` 后，按以下清单切换预发/线上环境（完整变量定义、密钥托管与 Squid 出口白名单以 [PRE-ENV-VARS.md](../../resource/bio-harness/PRE-ENV-VARS.md) 为准）：

1. **创建或更新 AGS 工具模板**
   - 镜像填写刚推送验证的不可变 digest（强烈推荐按 `@sha256:...` 固定，防止 tag 漂移）：
     `ccr.ccs.tencentyun.com/innoscale/innoscale-opencode-runtime@sha256:<pushed-digest>`
   - AGS 工具模板保持 `INNOSCALE_ENVD=on`（49983 探针）、4C/8Gi 规格、COS 工作区挂载（`/data/opencode` 严禁挂 COS，留空或用 CFS）。
2. **更新控制面配置**
   - `SANDBOX_AGS_TOOL_NAME`：指向新建的 AGS 工具模板名（灰度验证通过后再切流量）。
   - `SANDBOX_RUNTIME_IMAGE`：同步更新为对应镜像 tag 或 `@sha256:...`（用于控制面解析 pin 与端口）。
   - `SANDBOX_DEFAULT_AGENT=bioresearch`：必须设为 `bioresearch` 以对终端用户启用 229+ 个科研 skills（不传时镜像内默认为评测态 `bioeval`）。
3. **核对必需环境变量与密钥隔离**
   - 模型中继：`SANDBOX_RELAY_BASE_URL` / `INNOSCALE_RELAY_BASE_URL`（须含 `/v1`）、短效 `INNOSCALE_RELAY_API_KEY`、`INNOSCALE_RELAY_MODEL`（默认输出上限已为 `32768`）。
   - 联网搜索（推荐方案 1）：注入控制面内网搜索代理 `INNOSCALE_SEARCH_URL` 与短效 `INNOSCALE_SEARCH_API_KEY`（严禁将永久 `TENCENTCLOUD_SECRET_*` 或静态上游 API Key 直接透传进沙箱）。
   - 代理与直连：`HTTP_PROXY` / `HTTPS_PROXY` 指向预发机 Squid，`NO_PROXY` 必须包含 `127.0.0.1,localhost,::1,<控制面内网IP>`。
   - 全部控制面与沙箱变量清单、STS 过渡方案及 Squid 放行域名请查阅 [PRE-ENV-VARS.md](../../resource/bio-harness/PRE-ENV-VARS.md)。

---

## 11. 常见问题排查（Troubleshooting）

| 现象 / 报错 | 根因 | 解决方案 |
|---|---|---|
| `docker push` 报 `502 Bad Gateway`（集中在某个大层 PUT 结束时） | 腾讯云 CCR 拒绝 `~200 MiB` 以上的单层压缩 blob（常见于未拆层的 `torch`、一次性安装多个重型 `apt` 包，或对 `/opt/innoscale/bio-python/venv` 误执行了 `chown -R` 触发 copy-up） | 把大包拆到多阶段 `COPY`（参考 `Dockerfile.bio17` 的 `torch/lib` 拆层）或拆分为多个 `RUN` 层，确保**每层压缩 `< 150 MiB`**；若是偶发 `EOF` / 短暂 502，直接重试或调大 `push-ccr.py --retries`；已推送镜像可用 `pull-ccr.py --inspect-only` 随时复核远端压缩层体积 |
| `docker login ccr.ccs.tencentyun.com` 报 `401 unauthorized: no scope specify` | CCR 鉴权端点不接受无 `scope` 的登录请求 | **不要运行 `docker login`**；拉取基础镜像/查标签/查层体积用 `scripts/pull-ccr.py`，推送镜像用 `scripts/push-ccr.py` 或 `scripts/push.sh`（全部通过临时 `docker --config <tmpdir>` 走带 `scope` 鉴权） |
| 容器启动报 `/usr/bin/env: 'bash\r': No such file or directory` 或 `$'\r': command not found` | Windows 检出将 `.sh` / 脚本转为 CRLF（`\r\n`） | 始终通过 `scripts/build-bio-image.py` 构建（自动转 LF 并校验）；手写 `docker build` 时确保文件以 LF 保存 |
| Windows 下执行 `docker run -v C:/...:/t:ro` 挂载失败或路径被 Git Bash 自动改写 | MSYS2 路径转换与 Docker Desktop Windows 挂载兼容性差异 | 使用零挂载的 `scripts/verify-image.py`（stdin 传入 UTF-8 LF 脚本）替代宿主机 `-v` 挂载脚本 |
| `uid 1000` (`opencode`) 运行报 `Permission denied` 或 Python 每次导入变慢 | 新增文件未设为 `root:root` + `0644`/`0755`（被 `umask 077` 写成 `0600`），或新增 Python 包未预编译 `.pyc`（运行时 `/opt/innoscale` 只读无法写缓存） | `COPY` 显式加 `--chown=root:root --chmod=0644`（可执行用 `0755`），新增 Python 包后跑 `"$VENV/bin/python" -m compileall -q`，并在 Dockerfile 末尾用 `su -s /bin/sh opencode -c ...` 实测 |
| 镜像 `LABEL ai.innoscale.opencode.bio-tag` 为空字符串 `""` | 多阶段 Dockerfile 中在第一个 `FROM` 之前声明了 `ARG BIO_TAG`，但在最终 `FROM` 阶段内**忘记重新声明 `ARG BIO_TAG`**（Docker 规范下全局 `ARG` 在 `FROM` 之后立即失效） | 在最终 `FROM` 阶段内、紧贴 `LABEL` 之前显式重新声明 `ARG BIO_TAG=<default>`（同时可避免修改 `BIO_TAG` 时击穿前置 `RUN` 层缓存） |
