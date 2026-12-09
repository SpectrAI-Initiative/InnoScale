# Case 4: 跨专利家族长程检索与动态预算护航 (Long-Horizon Patent Mining & Budget Guard)

> **任务类型**：跨专利家族长程检索与图表判读（`Patent Mining & Multimodal Figure Extraction`）  
> **核心对比**：优化前 `v0-baseline-oc` 连续 4 次评测 **`0/4` 全错** → 优化后 `v65-oc` **正确通过**（同模型 `DeepSeek-V4.1-Flash`，同预算 `MAX_REQUESTS=64, 3600s`）。

## 1. 任务简介

从 2024 年 6 月公开且已撤回的 ADAR 招募 RNA（arRNA）定点 RNA 编辑专利中，检索并定位在目标 mRNA 序列为 `GAU` 时 A-to-G 编辑率最接近 2.5% 的 arRNA 类别。

## 2. 优化前后定量对比

| 维度 | 优化前 (`v0-baseline-oc`, 4次满测) | 优化后 (`v65-oc`, 定稿核心) |
|---|---|---|
| **结果一致性** | **`0/4` 全错**（v0-baseline-t1: ✗ (64步, answered) / v0-baseline-t2b: ✗ (64步, answered) / v0-baseline-t4: ✗ (64步, answered) / v0-baseline-t5: ✗ (64步, answered)） | **v65 ✓ (62步=62主+0盲审, 1663.1s) | v66 ✓ | v67 ✓** |
| **工具与子代理** | 仅通用 shell/search，无 `bio_tools` 专有能力，无盲审子代理 | `67` 次工具调用；`bio_tools`: `{'patent': 33}`；盲审 `verifier`: `0` 步 |
| **触发的 Harness 机制** | 无 | `budget-guard, pdf-guard, search-guard` |

## 3. 优化前失败根因 (`v0-baseline-oc`)

基线 `v0-baseline-oc` 连续 4 次评测全错（`0/4`）：**4 次全部撞满 `64/64` 步上限**（`final-t5` 消耗 59 次 shell/execute + 11 次 search 仍停留在 `Maximum steps reached. I wasn't able to complete the research`），无专利专用工具且缺乏步数收尾护航。

<details><summary>优化前基线（final-t5）失败输出节选</summary>

```text
**Maximum steps reached.** I wasn't able to complete the research before the agent's step limit was hit, so I cannot yet give a confident answer to the question.

## What I established

- The question points to a purported June 2024 patent (likely a PCT/WO publication with “Withdrawn” status) describing ADAR-recruiting RNA (arRNA)-mediated editing of a target RNA residue, with a table or examples comparing arRNA categories by A-to-G editing percentage across mRNA sequence contexts including **GAU**.
- The key expected answer is the arRNA category whose editing ratio is closest to **2.5%** for the **GAU** context.
- I attempted to search several sources:
  - DeepSeek web search returned mostly recent scholarly articles, not the patent.
  - Google Patents was blocked network-wide (HTTP 503).
  - WIPO Patentscope was blocked by a bot/captcha challenge.
  - Lens.org required a CAPTCHA.
  - Espacenet returned HTTP 403.
  - The USPTO Patent Public Search API was reachable, and I obtained an anonymous session token, but every search request returned **400 "Invalid request content"**, so I could not retrieve PGPub full-text results.

## Remaining tasks

1. Identify the exact patent publication (likely a WO 2024/xxxxxx application, possibly US 2024/xxxxxxx).
2. Retrieve its examples/table listing arRNA categories and A-to-G editing efficiencies for the **GAU** mRNA context.
3. Read the row for **GAU** and select the arRNA category whose editing ratio is nearest **2.5%**.

## Recommend
```
</details>

## 4. 优化后成功关键机制 (`v65-oc`)

- 调用 **`33× bio_tools.py patent`**（`search --from/--to --ungroup`、`get`、`pdf`）跨 CN/EP 专利家族精准检索并拉取 `EP4388089A1`、`CN118202045A`、`CN117645998A`、`EP-4177345-A1` 全文与专利 PDF。
- 将专利附图渲染为高分辨率网格（`grid44_53.png`）与重点页放大图（`p43_hi.png`）进行视觉数据读数。
- 触发 **`budget-guard` 两阶段动态护航**：第 `55` 步自动注入 `finalize` 提醒，第 `62` 步触发 `call_budget` 精准锁工具（移除 9 个工具），确保在 `64` 步硬上限前零超时高质量输出正确答案（`ACG` 上游错配设计）。

## 5. 完整输入、输出与成功 DeepSeek 轨迹文件

- **完整输入**：[input/prompt.txt](./input/prompt.txt)
- **优化前后完整输出**：[output/v65_answer.md](./output/v65_answer.md)（正确） · [output/v0_baseline_answer.md](./output/v0_baseline_answer.md)（基线失败）
- **结构化完整多轮轨迹**（含每轮推理、工具参数与返回、子代理与预算护航记录）：[trajectory.json](./trajectory.json)
- **可读版多轮轨迹复盘**：[trajectory.md](./trajectory.md)
