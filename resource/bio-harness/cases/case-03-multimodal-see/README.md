# Case 3: 多模态科研相图解析与逐项盲审 (Multimodal Scientific Figure & Sequential Verification)

> **任务类型**：多模态科研图表解析与逐项盲审（`Multimodal Scientific Figure Reasoning`）  
> **核心对比**：优化前 `v0-baseline-oc` 连续 4 次评测 **`0/4` 全错** → 优化后 `v65-oc` **正确通过**（同模型 `DeepSeek-V4.1-Flash`，同预算 `MAX_REQUESTS=64, 3600s`）。

## 1. 任务简介

围绕二元短肽分子动力学共组装体系的相空间概率密度分布、分子间相互作用能及同质/异质氢键联合概率密度分布多子图（图 b/c/d），判断 4 个高难热力学与动力学选项的正误。

## 2. 优化前后定量对比

| 维度 | 优化前 (`v0-baseline-oc`, 4次满测) | 优化后 (`v65-oc`, 定稿核心) |
|---|---|---|
| **结果一致性** | **`0/4` 全错**（v0-baseline-t1: ✗ (7步, answered) / v0-baseline-t2b: ✗ (11步, answered) / v0-baseline-t4: ✗ (19步, answered) / v0-baseline-t5: ✗ (8步, answered)） | **v65 ✓ (40步=26主+14盲审, 1710.6s) | v66 ✓ | v67 ✓** |
| **工具与子代理** | 仅通用 shell/search，无 `bio_tools` 专有能力，无盲审子代理 | `55` 次工具调用；`bio_tools`: `{'zoom': 12, 'findpaper': 4, 'paper': 2, 'oa': 2, 'text': 1}`；盲审 `verifier`: `14` 步 |
| **触发的 Harness 机制** | 无 | `budget-guard, pdf-guard, search-guard, seq-options, verifier-subagent` |

## 3. 优化前失败根因 (`v0-baseline-oc`)

基线 `v0-baseline-oc` 连续 4 次评测全错（`0/4`）：仅耗时 `7–19` 步粗略浏览整图，未进行分面板高清放大、定量像素核验与逐项证伪，导致在相变势垒与氢键分布细节上误判选项组合。

<details><summary>优化前基线（final-t5）失败输出节选</summary>

```text
{
  "analysis": "图b中凝聚相高密度区位于聚集倾向性约1.4-1.55、聚集度约0.5-0.65，纤维相高密度区位于聚集倾向性约1.6-1.8、聚集度约0.9-1.0，两核心区之间由低概率密度区域隔开。图c中混合体系FFM+MFF主要落在凝聚相区域，分子间相互作用能约为-35至-60 kJ/mol；而单组分纤维相可延伸至约-70至-95 kJ/mol的低能区，说明混合体系尚未达到纯相纤维的低能级状态，异质界面提供的焓降驱动力不足，凝聚体处于较浅的局部势阱，故A正确。图d中凝聚相以异质FFM-MFF氢键为主（约3-9个），同质FFM-FFM氢键仅约0-3个；纤维相则相反，同质氢键约10个而异质氢键很少，且两区域间存在明显的低概率密度间隔。结合图b、d，高概率核心区被低概率区域分隔，表明相变需跨越较高自由能垒，具有成核生长动力学特征，故D正确。B错误：概率密度间断只说明存在自由能垒，不能推出ΔG>0；图c显示纤维相能量更低，凝聚相更可能是亚稳局部极小而非热力学全局稳定相。C错误：凝聚相中异质氢键占优可由组分混合和同质界面被稀释解释，不能直接证明同源分子间排斥；且图d显示纤维相以同质FFM-FFM氢键为主，并非交替排列的共聚物纤维，纤维相也是低能态而非高势能态。",
  "answer": "A、D"
}
```
</details>

## 4. 优化后成功关键机制 (`v65-oc`)

- 激活 **`seq-options` 插件**，将 4 个选项逐一写入 `option_verdicts.md` 独立核验并在提交审查前完成三层盲审隔离（防结论串味）。
- 通过 **`12× bio_tools.py zoom`** 与 `img-fit` 对子图 b/c/d 精细裁切放大，同时用 `findpaper`/`paper`/`oa` 定位对应原文献（*Nat Commun* 2025, `PMC11897134`）交叉核对热力学定论。
- 派发独立盲审 **`verifier` 子代理（14 步）** 执行 6× 放大及 RGB/HSV 像素级密度采样复核，确认 `A = true, B/C/D = false`，最终精准锁定唯一正确项 `A`。

## 5. 完整输入、输出与成功 DeepSeek 轨迹文件

- **完整输入与原图**：[input/prompt.txt](./input/prompt.txt) · [input/figure.png](./input/figure.png)（`2.80 MB`，已去除原文件名随机哈希，对应轨迹中读取的 `images/01-*.png` 原图）
- **优化前后完整输出**：[output/v65_answer.md](./output/v65_answer.md)（正确） · [output/v0_baseline_answer.md](./output/v0_baseline_answer.md)（基线失败）
- **结构化完整多轮轨迹**（含每轮推理、工具参数与返回、子代理与预算护航记录）：[trajectory.json](./trajectory.json)
- **可读版多轮轨迹复盘**：[trajectory.md](./trajectory.md)
