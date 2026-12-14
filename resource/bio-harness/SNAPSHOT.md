# 这个目录是只读副本，不是部署物

`resource/bio-harness/` 是 jianyu 那份科研 harness 在 `v65-oc-qw4` 的快照，**不参与任何构建**，改它不会影响沙箱里跑的东西。

- 我们的 `deploy/opencode/Dockerfile` 只是 upstream `opencode` 的薄封装，加一个 `deploy/opencode/opencode.json`，**不拷贝本目录**。
- 沙箱实际跑的是 `ccr.ccs.tencentyun.com/innoscale/innoscale-opencode-runtime:v2.4.3-bio<N>`，由 jianyu 单独构建，harness 在镜像里的 `/opt/innoscale/bio-harness/`（root 所有）。

## 和线上的已知差异（2026-12-14 对 bio12 实测）

| 文件 | 状态 |
|---|---|
| `AGENTS.md` / `bio_tools.py` / `deepseek_search_mcp.py` / `variant.json` | 字节数与镜像一致 |
| `plugins/bench-guard/index.js` | **落后**。本副本是 v62，只防公开 benchmark（LAB-Bench / BixBench / SEE-Bio / arXiv 2407.10362）与 TLS 校验关闭，**没有任何 `/opt/innoscale/bio-cases/*/output/` 答案目录逻辑**；bio12 跑的是 jianyu 新加的那版 |
| `harness-config.json`、`search-note.md` | 镜像里有，本副本**没有** |
| `opencode.json` | **不一致**。本副本 `websearch: false`、`mcp.servers.deepseek` 有配置；镜像 `/etc/opencode/opencode.json` 是 `websearch: {"provider":"tinyfish"}`、`mcp.servers` 为空 |

要判断沙箱里到底跑什么配置，进镜像里 `cat`，不要读本目录。改 harness 行为（包括答案目录防护、verifier 收尾）要找 jianyu 重新出镜像。

背景与实测细节见 `docs/开发说明.md` 的「预发的边界」。
