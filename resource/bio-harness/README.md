# Bio-Research OpenCode Harness (`v65-oc-qw4`)

面向长程生命科学、生物信息与多模态科研任务的 **OpenCode Agent Harness** 定稿版本（`v65-oc-qw4`），已完成多模型对齐验证（支持 `DeepSeek-V4.1-Flash`、`qwen4-35b-a3b`、`qwen3.6-35b-a3b`），并附带 **4 个跨任务长程前后对比展示案例及完整 DeepSeek 成功轨迹**。

---

## 1. 核心优化演进与对齐评测效果

在严格同口径预算（`MAX_REQUESTS = 64`、`QUESTION_SECONDS = 3600`、`0` 基准泄露词）下：

### 1.1 DeepSeek-V4.1-Flash 全量 1,004 题（`796` LAB + `208` SEE）

| Harness 版本 | 全量 (`1,004`) | LAB (`796`) | SEE (`208`) | 作答率 | 核心演进 |
|---|---:|---:|---:|---:|---|
| `v0-baseline-oc`（4次满测区间） | `63.80%–68.92%` | `70.19%–74.59%` | `39.02%–46.50%` | `87.3%–95.0%` | 原始基线（无插件护航、无专有工具、无盲审子代理） |
| **`v65-oc`** | `80.88%` (`812/1004`) | `88.19%` | `52.88%` | **`100.0%` (`0`超时)** | 单盲审 `verifier` + 7 插件护航 + `bio_tools.py`（200 题子集达 `158/200 = 79.0%`） |
| `v66-oc` | `81.57%` (`819/1004`) | `88.44%` | `55.29%` | `99.3%` | 在 `v65` 上引入条件 `tiebreaker` 子代理 |
| `v67-oc` | `80.68%` (`810/1004`) | `87.06%` | `56.25%` | `98.8%` | 修复子代理返回后误触发 stall-lock（`sawSubagentSinceLastPrimary`）并移除无效提醒 |
| **`v65-oc-qw4`（本目录定稿）** | — | — | — | — | **统一干净定稿**：`v65-oc` 100% 作答核心 + `v67-oc` 防误锁修复 + 关闭 `inactiveRemindAtCall=0` + 多模型配置 |

### 1.2 Qwen4-35B-A3B 同口径 200 题子集（`140` LAB + `60` SEE，`v65-oc-qw4`）

| 模型 | 全量 (`200`) | LAB (`140`) | SEE (`60`) | 作答率 | 零工具 / HTTP-400 / 泄露 |
|---|---:|---:|---:|---:|---|
| `Qwen4 Base` (`v65-oc-qw4`) | `138 (69.00%)` | `117 (83.57%)` | `21 (35.00%)` | `90.5%` | `2 / 0 / 0` |
| `Qwen4 SFT-v1` (`v65-oc-qw4`) | `146 (73.00%)` | `117 (83.57%)` | `29 (48.33%)` | `97.0%` | `1 / 0 / 0` |
| `Qwen4 SFT-v2` (`v65-oc-qw4`) | `145 (72.50%)` | **`119 (85.00%)`** | `26 (43.33%)` | `96.5%` | **`0 / 0 / 0`** |

---

## 2. 目录结构与核心组件

```text
resource/bio-harness/
├── README.md                    # 本说明文档
├── AGENTS.md                    # 领域中立科研协议与研究方法论（0 基准泄露词）
├── opencode.json                # 多模型 OpenCode 便携模板（DeepSeek / Qwen4 / Qwen3.6 + bioeval/verifier + 8 插件 + websearch: tinyfish）
├── harness-config.json          # 运行时镜像主配置模板（/opt/innoscale/bio-harness/harness-config.json，与 v2.4.3-bio17 一致）
├── search-note.md               # 容器启动时注入的通用检索说明
├── stage-case.py                # 展示案例只读 input/ 部署脚本（支持递归拷贝 input/images/*.png）
├── tencent_search_mcp.py        # 腾讯云联网搜索 MCP Server（环境变量启用，工具名 web_search）
├── search-note-tencent.md       # 启用腾讯云 web_search 时注入的检索说明
├── PRE-ENV-VARS.md              # 预发环境所需环境变量清单与统一外部秘钥隔离方案
├── variant.json                 # Harness 文件映射与环境变量元数据
├── requirements.txt             # Python 依赖清单（替代原 30MB 预编译轮子）
├── bio_tools.py                 # 科研工具集（克隆仿真/引物核验/PDF渲染/图像放大/条带增强/OA文献/专利/数据库）
├── deepseek_search_mcp.py       # 文献与网页检索 MCP 服务
├── sitecustomize.py             # Python 运行时护栏与 NCBI_API_KEY 自动注入
├── pylib/
│   └── imgfit.py                # 自研高分辨率图像自适应缩放工具
├── plugins/                     # 7 个 OpenCode Server 插件
│   ├── bench-guard/index.js     # 路径规范化答案目录防护 + 公开 benchmark 裸查拦截 + TLS 安全隔离
│   ├── budget-guard/index.js    # 两阶段动态预算护航（finalize/lock/subagent 门控 + sawSubagentSinceLastPrimary 防误锁）
│   ├── flatten-alpha/index.js   # RGBA 透明通道扁平化（防止视觉模型误读透明图）
│   ├── img-fit/index.js         # 大图分辨率自动适配
│   ├── pdf-guard/index.js       # 禁止盲读 PDF，强制 300-DPI 渲染与结构化提取
│   ├── search-guard/index.js    # 检索结果清洗与长度截断保护
│   ├── seq-options/index.js     # 复杂多选逐项锁定 + 三层盲审隔离（防主代理结论串味 verifier）
│   └── sync-subagent/index.js   # 同步阻塞 subagent 包装（确保主代理等待 verifier 返回后再收尾）
├── tests/
│   ├── test_plugins.mjs         # Node.js 插件行为单测（6 套测试，含防误锁与零泄露审计）
│   └── smoke_check.py           # Python 语法、JSON Schema、轨迹完整性与脱敏自检
└── cases/                       # 10 个代表性评测案例（T01–T06 LAB-Bench2 + T07–T10 SEE 多模态）
    ├── README.md
    ├── cases_manifest.json      # 10 题元信息、附件列表与基线参考
    ├── eval_10_samples.md       # 10 题离线评分口径说明
    ├── T01_lab_seqqa2_gibson_retrieve/ ... T06_lab_litqa3_inject/
    └── T07_see_biophysics_single/ ... T10_see_structbio_blot_multi/
```

---

## 3. 快速部署与环境变量

1. **安装 Python 依赖**（推荐 Python 3.10+）：
   ```bash
   pip install -r requirements.txt
   ```
2. **工作区文件映射**（参考 `variant.json`）：
   - 将 `opencode.json`、`bio_tools.py`、`deepseek_search_mcp.py` 置于任务工作区根目录；
   - 将 `AGENTS.md` 映射至 `.config/opencode/AGENTS.md`；
   - 将 `plugins/*` 映射至 `.oc-plugins/*`；
   - 将 `sitecustomize.py` 映射至 `.bio-python/sitecustomize.py`，`pylib/` 映射至 `.bio-python/site/`，并设置 `PYTHONPATH=.bio-python:.bio-python/site`。
3. **关键环境变量**：

| 变量名 | 必填 | 说明 |
|---|---|---|
| `EVAL_MODEL` | 是 | 模型名称，如 `DeepSeek-V4.1-Flash` 或 `qwen4-35b-a3b` |
| `EVAL_BASE_URL` | 是 | OpenAI-compatible 推理/中继服务地址（如 `http://127.0.0.1:8000/v1`） |
| `EVAL_API_KEY` | 是 | 上游模型服务 API Key |
| `DSH_SEARCH_BASE_URL` | 是（启用检索时） | `deepseek_search_mcp.py` 对接的检索服务地址 |
| `DSH_SEARCH_API_KEY` | 是（启用检索时） | `deepseek_search_mcp.py` 检索服务 API Key |
| `BIOAGENT_SEARCH_CONTENT_CHARS` | 否 | 检索正文截断上限字符数（默认 `6000`） |
| `NCBI_API_KEY` | 否 | NCBI Entrez API Key（由 `sitecustomize.py` 自动注入以提升限流配额） |
| `BIOAGENT_MAX_REQUESTS` | 否 | 单任务最大模型调用次数（默认 `64`） |
| `BIOAGENT_TIME_LIMIT_S` | 否 | 单任务墙钟上限秒数（默认 `3600`） |
| `BIOAGENT_DEADLINE_UNIX` | 否 | 单任务截止时间戳（Unix 秒，供 `budget-guard`/`seq-options` 精确计算剩余时间） |
| `BIOAGENT_SEQ_OPTIONS` | 否 | 设为 `1` 时对多命题选择题启用 `seq-options` 逐项盲审锁定 |
| `BUDGET_GUARD_DEBUG_LOG` / `BENCH_GUARD_DEBUG_LOG` | 否 | 插件调试事件输出路径（默认 `.budget-guard.jsonl` / `.bench-guard.jsonl`） |

### ⚠️ vLLM / OpenAI-Compatible 中继兼容说明（重要）

当 `budget-guard` 触发最终步数/时间硬锁（`lockMode: "remove"`）时，OpenCode 可能会发送包含空列表 `"tools": []` 的 chat completions 请求。部分 OpenAI-compatible 推理引擎（如部分版本的 `vLLM`）在收到 `"tools": []` 时会返回 **HTTP 400**。

建议在中继转发层做如下兼容清洗（实测消除 `100%` 的预算锁尾轮 HTTP 400）：
```python
if isinstance(payload.get("tools"), list) and len(payload["tools"]) == 0:
    payload.pop("tools", None)
    payload.pop("tool_choice", None)
```

---

### 镜像同步说明（`v2.4.3-bio17`）

本目录当前与运行时镜像 `ccr.ccs.tencentyun.com/innoscale/innoscale-opencode-runtime:v2.4.3-bio17`（`sha256:858cd3ce0f00d76eda51a4f7e5d65d897d350fbeecb446a492d1c36f23178706`）保持同步：
- **10 题代表性案例替换**：`cases/` 已更新为 `T01`–`T10` 共 10 题（镜像 `/opt/innoscale/bio-cases/` 严格仅打包只读 `input/`，不含任何 `eval_only/` 文件；`stage-case.py` 支持递归拷贝 `input/images/*.png`）。
- **P0 收尾同步与兜底**：新增 `plugins/sync-subagent/index.js` 同步阻塞等待 `verifier` 子会话返回，并在 `AGENTS.md` 补充 `verifier` 超时/被拒时的主代理自检提交兜底条款。
- **P1 路径规范化答案防护**：`plugins/bench-guard/index.js` 对工具路径与复合 shell `cd` 命令做 POSIX 绝对路径规范化，仅放行 `input/` 前缀。
- **P2 检索策略与依赖**：采用方案 A 保留 `websearch: {"provider": "tinyfish"}` 并拦截裸公开 benchmark 关键词检索；容器启动时 `innoscale-opencode-entrypoint` 由 `harness-config.json` 渲染 `/etc/opencode/opencode.json`，并在未配置 `DEEPSEEK_SEARCH_API_KEY` 时移除 `mcp.servers.deepseek`（因此运行时 `/etc/opencode/opencode.json` 为 `websearch: {"provider": "tinyfish"}` 且 `mcp.servers` 为空）；`requirements.txt` 与镜像均预装 `pydna==5.5.16`。
- **P3 专利检索顺序与熔断**：`bio_tools.py` 外部检索优先使用 `SureChEMBL` → `data.epo.org` / `api.patentsview.org` → Google，并增加 3s 连接超时与 503/超时单命令熔断。

---

## 4. 本地自检与单测

```bash
# 1. JS 插件语法检查
for f in plugins/*/index.js; do node --check "$f"; done

# 2. 插件行为与零泄露单测（Node 20+）
node tests/test_plugins.mjs

# 3. Python 语法、JSON Schema、轨迹完整性与脱敏审计
python3 tests/smoke_check.py
```

---

## 5. 10 个代表性评测案例（`T01`–`T10`）

详见 [`cases/README.md`](./cases/README.md)、[`cases/cases_manifest.json`](./cases/cases_manifest.json) 与 [`cases/eval_10_samples.md`](./cases/eval_10_samples.md)：
- **`T01`–`T06`（`labbench2`）**：`T01_lab_seqqa2_gibson_retrieve`、`T02_lab_seqqa2_complexity_inject`、`T03_lab_cloning_goldengate_file`、`T04_lab_protocolqa2_pdf_file`、`T05_lab_patentqa_inject`、`T06_lab_litqa3_inject`
- **`T07`–`T10`（`see` 多模态，运行时启用 `BIOAGENT_SEQ_OPTIONS=1`）**：`T07_see_biophysics_single`、`T08_see_molcell_rgba_multi`、`T09_see_immunology_5opt_rgba`、`T10_see_structbio_blot_multi`
