# 长程科研任务前后对比展示案例（含完整 DeepSeek `v65-oc` 成功轨迹）

本目录收录 **4 个来自不同科研任务领域** 的代表性长程案例。所有案例均满足：

- **优化前稳定失败**：同模型（`DeepSeek-V4.1-Flash`）、同预算（`MAX_REQUESTS=64, 3600s`）下，基线 `v0-baseline-oc` 连续 4 次全量评测 **`0/4` 全错**；
- **优化后稳定通过**：采用优化后的 OpenCode Harness（`v65-oc` 核心，定稿版为 `v65-oc-qw4`）通过长程多工具协同与独立盲审验证稳定做对；
- **完整脱敏轨迹**：每个案例均提供结构化完整多轮轨迹（`trajectory.json`）与 GitHub 可直接阅读的轨迹复盘（`trajectory.md`），已脱敏内部路径、IP、密钥、内联 base64 大图及原始评测集 UUID。

| 案例 | 科研任务类型 | 优化前 (`v0-baseline-oc`) | 优化后 (`v65-oc`) | 长程步数 / 工具 / 耗时 | 展示的核心 Harness 能力 | 轨迹文件 |
|---|---|---|---|---|---|---|
| [`case-01-cloning`](./case-01-cloning/README.md) | 分子克隆与质粒端到端设计 | **`0/4` 全错** | **✓ 正确** | `50` 步（`36` 主 + `14` 盲审）/ `58` 工具 / `2191.4s` | `budget-guard, pdf-guard, search-guard, seq-options, verifier-subagent` | [MD](./case-01-cloning/trajectory.md) · [JSON](./case-01-cloning/trajectory.json) |
| [`case-02-protocol`](./case-02-protocol/README.md) | 实验方案排错与长 PDF 核验 | **`0/4` 全错** | **✓ 正确** | `42` 步（`28` 主 + `14` 盲审）/ `52` 工具 / `1694.5s` | `budget-guard, img-fit, pdf-guard, seq-options, verifier-subagent` | [MD](./case-02-protocol/trajectory.md) · [JSON](./case-02-protocol/trajectory.json) |
| [`case-03-multimodal-see`](./case-03-multimodal-see/README.md) | 多模态科研图表解析与逐项盲审 | **`0/4` 全错** | **✓ 正确** | `40` 步（`26` 主 + `14` 盲审）/ `55` 工具 / `1710.6s` | `budget-guard, pdf-guard, search-guard, seq-options, verifier-subagent` | [MD](./case-03-multimodal-see/trajectory.md) · [JSON](./case-03-multimodal-see/trajectory.json) |
| [`case-04-patent`](./case-04-patent/README.md) | 跨专利家族长程检索与图表判读 | **`0/4` 全错** | **✓ 正确** | `62` 步（`62` 主 + `0` 盲审）/ `67` 工具 / `1663.1s` | `budget-guard, pdf-guard, search-guard` | [MD](./case-04-patent/trajectory.md) · [JSON](./case-04-patent/trajectory.json) |
