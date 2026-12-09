# Case 2: 实验方案排错与长 PDF 高清图文核验 (Flow Cytometry Protocol Troubleshooting)

> **任务类型**：实验方案排错与长 PDF 核验（`Protocol Troubleshooting / PDF Multimodal Verification`）  
> **核心对比**：优化前 `v0-baseline-oc` 连续 4 次评测 **`0/4` 全错** → 优化后 `v65-oc` **正确通过**（同模型 `DeepSeek-V4.1-Flash`，同预算 `MAX_REQUESTS=64, 3600s`）。

## 1. 任务简介

流式细胞术分析出现几乎所有样本假阳性且细胞严重成团（尽管混匀充分），需从附带的多页 `protocol.pdf` 中定位唯一关键缺陷并给出修正方案。

## 2. 优化前后定量对比

| 维度 | 优化前 (`v0-baseline-oc`, 4次满测) | 优化后 (`v65-oc`, 定稿核心) |
|---|---|---|
| **结果一致性** | **`0/4` 全错**（v0-baseline-t1: ✗ (62步, answered) / v0-baseline-t2b: ✗ (21步, answered) / v0-baseline-t4: ✗ (37步, answered) / v0-baseline-t5: ✗ (14步, answered)） | **v65 ✓ (42步=28主+14盲审, 1694.5s) | v66 ✓ | v67 ✓** |
| **工具与子代理** | 仅通用 shell/search，无 `bio_tools` 专有能力，无盲审子代理 | `52` 次工具调用；`bio_tools`: `{'text': 3, 'params': 2, 'oa': 2, 'pdffig': 2, 'zoom': 2, 'fetch': 1}`；盲审 `verifier`: `14` 步 |
| **触发的 Harness 机制** | 无 | `budget-guard, img-fit, pdf-guard, seq-options, verifier-subagent` |

## 3. 优化前失败根因 (`v0-baseline-oc`)

基线 `v0-baseline-oc` 连续 4 次评测全错（`0/4`）：`final-t5` 仅执行 `14` 步浅层文本检索，凭借先验常识臆断为“解冻/洗涤阶段加入 DNase I 消化”，完全遗漏藏在长 PDF 第 18 页 Step 21a.i 中的数值型缺陷。

<details><summary>优化前基线（final-t5）失败输出节选</summary>

```text
**Add a DNase I digestion step during thawing/washing**—for example, thaw the PBMCs into cRPMI containing ~10–20 U/mL DNase I and include it in the first wash before staining.

The clumping is not a mixing problem: dead/dying PBMCs release genomic DNA that forms a sticky meshwork trapping cells. Those aggregates also trap antibody/fluorochrome and dead cells through washes, which is why nearly every sample shows apparent positive signal. DNase cuts the DNA and disperses the clumps, reducing both the aggregates and the nonspecific background. Resuspend gently afterward rather than vortexing.
```
</details>

## 4. 优化后成功关键机制 (`v65-oc`)

- 利用 `bio_tools.py params` 结构化抽取全流程关键定量参数，并结合 `oa` 检索对照已发表原始方案（`PMC12139499`）逐项 diff。
- 触发 `pdf-guard` 视觉核验规程：使用 `bio_tools.py pdffig render --page 18 --dpi 300` + `zoom` 对第 18 页高分辨率局部放大核读。
- 派发独立盲审 **`verifier` 子代理（14 步）** 复核原始文献与 PDF 关键步骤，共同锁定 **Step 21a.i 温度错误**：将 Zombie NIR 热致死对照写成了 **`5 °C` 水浴 2 分钟**（应为 **`95 °C` 2 分钟**）。

## 5. 完整输入、输出与成功 DeepSeek 轨迹文件

- **完整输入与附件**：[input/prompt.txt](./input/prompt.txt) · [input/protocol.pdf](./input/protocol.pdf)（`1.71 MB`）
- **优化前后完整输出**：[output/v65_answer.md](./output/v65_answer.md)（正确） · [output/v0_baseline_answer.md](./output/v0_baseline_answer.md)（基线失败）
- **结构化完整多轮轨迹**（含每轮推理、工具参数与返回、子代理与预算护航记录）：[trajectory.json](./trajectory.json)
- **可读版多轮轨迹复盘**：[trajectory.md](./trajectory.md)
