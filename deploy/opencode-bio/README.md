# OpenCode 沙箱镜像的构建与交付

[运行时镜像](../../docs/architecture/OpenCode运行时镜像.md) · [密钥隔离](../../docs/architecture/沙箱密钥隔离.md) · [环境与发布](../../docs/ops/开发说明.md#环境对照)

本手册面向运行时镜像维护者。应用的 Web 和 API 通过 CI 发布。只有变更沙箱镜像内容时才需要专门的镜像构建任务，普通应用发布直接引用已验证镜像。

## 1. 确认输入

- 对照目标分支密封配置中的 `SANDBOX_RUNTIME_IMAGE` 与现有 AGS 工具的实际 digest。记录 OpenCode pin、父镜像、新标签、对应 Dockerfile 和回滚 digest。
- 检查 [harness](../../resource/bio-harness/) 和 [skills](../../skills/) 中本次需要的文件。由具体 Dockerfile 决定构建上下文，避免把评测答案、运行日志或本机配置带入镜像。
- 构建环境需要支持 BuildKit 的 Docker、Python 3.10+ 和 Node.js 24+。命令从仓库根目录执行，凭据由受控构建环境提供。

## 2. 选择构建路径

| 修改范围 | 入口 | 注意事项 |
|---|---|---|
| 常规增量 | [增量模板](Dockerfile.incremental.example) | 创建新的版本文件，明确指定已验证的父镜像与新标签。不要覆盖既有版本 |
| 重建依赖层 | [统一构建器](scripts/build-bio-image.py) · [基础层](Dockerfile.bio15) · [依赖层](Dockerfile.bio17) | `--mode full` 重建基线，`--mode bio17` 复用基础层。先加 `--dry-run` 检查输入。基线产物不包含之后的增量修改 |
| 检查增量实际内容 | [增量 Dockerfile 示例](Dockerfile.bio24-search) | 核对父镜像、复制范围、入口自检与 `ai.innoscale.opencode.bio-tag`，不能只凭文件名推断运行内容 |

## 3. 构建增量镜像

以下 Bash 示例供镜像构建任务使用。`BIO_DOCKERFILE` 是从模板准备的新文件路径，`BASE_IMAGE` 是父镜像完整引用，`BIO_TAG` 是未占用的新版本。这里的构建上下文为 `deploy/opencode-bio`。

```bash
test -n "$BIO_DOCKERFILE" && test -n "$BASE_IMAGE" && test -n "$BIO_TAG" &&
DOCKER_BUILDKIT=1 docker build \
  -f "$BIO_DOCKERFILE" \
  --build-arg BASE_IMAGE="$BASE_IMAGE" \
  --build-arg BIO_TAG="$BIO_TAG" \
  -t "innoscale-opencode-runtime:$BIO_TAG" \
  deploy/opencode-bio
```

## 4. 构建约束

1. 每层压缩体积控制在 150 MiB 以下。大包用多阶段复制，按功能拆分 apt 层。避免递归更改整个 venv 的权限导致重复写层，预编译只读目录中的 Python 字节码。
2. 保留父镜像的 `/usr/local/bin/opencode`，构建和回拉时均按校验脚本中的 pin 检查 SHA256。
3. `/opt/innoscale` 下的代码由 root 持有，运行用户 uid 1000 只读。用该用户验证依赖、CLI 和文件权限，镜像中不得安装 Docker CLI。
4. 测试案例仅允许 `input/`，排除答案、轨迹、评测输出和 `eval_only/`。密钥不进入构建上下文、镜像层或镜像环境变量。
5. 工作区和运行时状态盘会在启动时挂载，固定文件放在 `/opt/innoscale/`。脚本、Dockerfile 和配置保持 LF 换行。

## 5. 验证

```bash
python3 deploy/opencode-bio/scripts/verify-image.py \
  "innoscale-opencode-runtime:$BIO_TAG" \
  --expected-tag "$BIO_TAG" --check-layers
```

`--expected-skills` 指定目标镜像的预期技能数。基线与增量镜像可能不同，按本次审定的清单核对。门禁自动执行以下 8 大项校验（全部 `PASS` 且退出码为 `0` 才允许推送）：

| 编号 | 检查项 | 关键断言 |
|---|---|---|
| 1 | 镜像元数据 | `ai.innoscale.opencode.bio-tag` 匹配目标 tag，`harness`、`pin=v2.4.3`、`version=2.4.3` 完整 |
| 2 | OpenCode 二进制哈希 | `/usr/local/bin/opencode` 的 SHA256 与 Pin 字节级一致 |
| 3 | `/opt/innoscale` 权限 | `root:root` 属主、零 `world-writable`、零 `uid 1000` 属主、`tests=0700`、`README.md=0600` |
| 4 | `bio-cases` 隔离 | 恰好 10 个 `T01..T10` 目录、严格仅 `input/`、`input/prompt.txt` 非空、零答案/评测文件 |
| 5 | Harness 语法完整性 | 入口 `bash -n`、`bio_tools.py`/`tencent_search_mcp.py` `py_compile`、8 个插件 `node --check`、`harness-config.json` `jq` 校验 |
| 6 | 零密钥与零泄漏扫描 | `/opt/innoscale` 与入口零硬编码密钥、ADMET 技能无遗留失效 Key、无 world-readable 答案文件名线索 |
| 7 | `uid 1000` (`opencode`) 运行态 | venv 18 个核心包导入 + `.pyc >= 700`、`innoscale-admet` 推理冒烟、`bio_tools.py --help`、技能文件可读、CJK 字体、29 个生信与通用 CLI 全在 PATH 且 `docker` 不存在 |
| 8 | 层结构概览（`--check-layers`） | 输出本地层数与最大未压缩层（真实压缩大小在推送时由 `push-ccr.py` 对远端 OCI manifest 强制校核） |

> 如需在 Linux/macOS 上针对插件行为（`budget-guard`、`config-tamper`、`verifier` 等）做离线 Mock Relay 回归，参见 [test/README.md](test/README.md)。

---

## 6. 推送与回拉

[推送脚本](scripts/push-ccr.py)使用临时 Docker 配置。仅由有权限的镜像发布任务通过环境提供 `CCR_USER` 和 `CCR_PASS`。确认上一步所有检查通过，且本地标签对应本次验证过的镜像。

```bash
python3 deploy/opencode-bio/scripts/push-ccr.py \
  --local "innoscale-opencode-runtime:$BIO_TAG" \
  --remote "ccr.ccs.tencentyun.com/innoscale/innoscale-opencode-runtime:$BIO_TAG" \
  --retries 5
```

禁止覆盖 pin 基镜像和已经发布的标签。检查远端 OCI 压缩层大小、按 digest 回拉的二进制校验结果，记录不可变 digest。仅本地构建成功不能证明远端可部署。

## 7. 接入与验证

1. **更新该环境已有的 AGS 工具模板**
   - 镜像填写刚推送验证的不可变 digest（强烈推荐按 `@sha256:...` 固定，防止 tag 漂移）：
     `ccr.ccs.tencentyun.com/innoscale/innoscale-opencode-runtime@sha256:<pushed-digest>`
   - 平行预发一个环境只认 `innoscale-opencode-2-4-3-<slug>`。换镜像改这个工具，不要新建工具。
   - AGS 工具模板保持 `INNOSCALE_ENVD=on`（49983 探针）、4C/8Gi 规格、COS 工作区挂载（`/data/opencode` 严禁挂 COS，留空或用 CFS）。
2. **更新控制面配置**
   - `SANDBOX_RUNTIME_IMAGE`：同步更新为对应镜像 tag 或 `@sha256:...`。CI 发布按该声明对齐工具镜像。
   - `SANDBOX_DEFAULT_AGENT=bioresearch`：必须设为 `bioresearch` 以对终端用户启用科研 skills（不传时镜像内默认为评测态 `bioeval`）。
3. **核对必需环境变量与密钥隔离**
   - 模型中继：`SANDBOX_RELAY_BASE_URL` / `INNOSCALE_RELAY_BASE_URL`（须含 `/v1`）、短效 `INNOSCALE_RELAY_API_KEY`、`INNOSCALE_RELAY_MODEL`。
   - 联网搜索：控制面下发 `INNOSCALE_SEARCH_URL`；沙箱用已有 Relay 短时令牌访问。严禁把 `WSA_*`、`TENCENTCLOUD_SECRET_*` 或 `INNOSCALE_SEARCH_API_KEY` 送进沙箱。
   - 代理与直连：`HTTP_PROXY` / `HTTPS_PROXY` 指向本环境 Squid，`NO_PROXY` 必须包含 `127.0.0.1,localhost,::1,<控制面内网IP>`。
   - 现行契约见 [docs/architecture/沙箱密钥隔离.md](../../docs/architecture/沙箱密钥隔离.md)。

4. **验证与恢复**。通过 [CI 发布目标环境](../../docs/ops/开发说明.md#发布到预发)，新建沙箱，核对实际镜像、探针、模型调用和搜索。已有沙箱不会自动更新。失败时通过同一流程恢复之前验收过的配置与镜像引用。
