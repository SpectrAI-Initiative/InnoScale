# 说明（historical snapshot — bio17+ 起已直接参与 `deploy/opencode-bio/Dockerfile.bio*` 增量构建）

> **更新（2026-12-26）**：自 `v2.4.3-bio17` / `bio21` / `bio24-search` / `bio27` 起，`deploy/opencode-bio/Dockerfile.bio27`（当前最新统一版本，直接基于 `main` PR #145 的 `v2.4.3-bio24-search` 增量构建）会从本目录显式窄路径拷贝 `plugins/seq-options/index.js`、`tests/test_plugins.mjs`（权限 `0600`，保留 `bio24-search` 已清理的 `harness-config.json` 与 `search-note-tencent.md`，绝不拷贝 `cases/` 答案目录）。`deploy/opencode/Dockerfile`（纯 upstream 封装）仍不拷贝本目录。下方为 2026-12-14 / 12-17 期间的历史记录。

`resource/bio-harness/` 原为科研 harness 在 `v65-oc-qw4` 的快照：

- 我们的 `deploy/opencode/Dockerfile` 只是 upstream `opencode` 的薄封装，加一个 `deploy/opencode/opencode.json`，**不拷贝本目录**。
- 沙箱实际跑的是 `ccr.ccs.tencentyun.com/innoscale/innoscale-opencode-runtime:v2.4.3-bio<N>`，由 jianyu 单独构建，harness 在镜像里的 `/opt/innoscale/bio-harness/`（root 所有）。

## 和线上的已知差异（2026-12-14 对 bio12 实测，2026-12-17 对 bio15 复核）

| 文件 | 状态 |
|---|---|
| `AGENTS.md` / `bio_tools.py` / `deepseek_search_mcp.py` / `variant.json` | 字节数与镜像一致 |
| `plugins/bench-guard/index.js` | **落后**。本副本是 v62，只防公开 benchmark（LAB-Bench / BixBench / SEE-Bio / arXiv 2407.10362）与 TLS 校验关闭，**没有任何 `/opt/innoscale/bio-cases/*/output/` 答案目录逻辑**；bio12 跑的是 jianyu 新加的那版 |
| `harness-config.json`、`search-note.md` | 镜像里有，本副本**没有** |
| `opencode.json` | **不一致**。本副本 `websearch: false`、`mcp.servers.deepseek` 有配置；镜像 `/etc/opencode/opencode.json` 是 `websearch: {"provider":"tinyfish"}`、`mcp.servers` 为空 |

### bio14 / bio15 新增的差异（2026-12-17 实测）

| 文件 | 状态 |
|---|---|
| `cases/` | **整套过期**。本副本是 bio10 的 4 题；`v2.4.3-bio15` 换成了 10 题（`T01_lab_seqqa2_gibson_retrieve` … `T10_see_structbio_blot_multi`，6 LAB + 4 SEE），命名和内容都不同。见 `cases/README.md` |
| `plugins/sync-subagent/` | 镜像里有（bio14 新增，19452 B），本副本**没有**。它把异步的 `subagent` 包成同步等待，是「校验者卡死」的修复 |
| `plugins/bench-guard/index.js` | 镜像在 bio14 重写（19130 B）：`path.posix.resolve` + 跟踪 `cwd`，白名单收敛成 `ALLOWED_CASE_INPUT_RE = /^\/opt\/innoscale\/bio-cases\/[^/*?\[\]]+\/input(?:\/.*)?$/`；`bio-cases/*/output/` 目录已从镜像里删除 |
| `stage-case.py` | 镜像里有（bio15 为 4406 B，bio14 为 4065 B），本副本**没有**。跑批的 `setup` 就是调它把案例铺进 `/workspace` |

bio15 相对 bio14 **只换了案例和 `stage-case.py`**：`AGENTS.md`(24499 B)、`bio_tools.py`(1043050 B)、
`harness-config.json`(11442 B)、9 个插件的大小与时间戳全部相同。

要判断沙箱里到底跑什么配置，进镜像里 `cat`，不要读本目录。改 harness 行为（包括答案目录防护、verifier 收尾）要找 jianyu 重新出镜像。

## 这里存着答案，别让它进镜像

`cases/*/output/v65_answer.md` 是旧 4 题的**答案与轨迹**。2026-12-17 核对：所有 Dockerfile
都用窄路径 `COPY`（`apps/api` 只拷 `apps/api` / `src` / `drizzle` / `skills`，`apps/web` 只拷
`apps/web` / `public/opencode-app`），没有 `COPY . .`，所以这些答案**进不了任何镜像**。

但 `.dockerignore` 只排了 `resource/opencode/upstream/`，**没排本目录** —— 这份安全是靠
「碰巧没人写宽拷贝」维持的。新增 Dockerfile 或改成 `COPY . .` 之前，先把
`resource/bio-harness/` 加进 `.dockerignore`。沙箱里的同类防护是镜像内的
`plugins/bench-guard`，两者各管一边，不要混为一谈。

背景与实测细节见 `docs/开发说明.md` 的「预发的边界」。
