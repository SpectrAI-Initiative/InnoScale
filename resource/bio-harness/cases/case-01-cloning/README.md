# Case 1: 分子克隆与慢病毒质粒端到端设计 (Lentiviral Overexpression Cloning)

> **任务类型**：分子克隆与质粒端到端设计（`Molecular Cloning / Plasmid Design`）  
> **核心对比**：优化前 `v0-baseline-oc` 连续 4 次评测 **`0/4` 全错** → 优化后 `v65-oc` **正确通过**（同模型 `DeepSeek-V4.1-Flash`，同预算 `MAX_REQUESTS=64, 3600s`）。

## 1. 任务简介

设计将人源 `PEG10`（Ensembl `PEG10-205` 全长转录本，含 5'/3' UTR 并引入 `C295A` 突变）通过 Gibson 组装克隆至 `pLVX-EGFP-IRES-puro` 慢病毒载体（替换 `EGFP`）的完整组件与实验步骤。

## 2. 优化前后定量对比

| 维度 | 优化前 (`v0-baseline-oc`, 4次满测) | 优化后 (`v65-oc`, 定稿核心) |
|---|---|---|
| **结果一致性** | **`0/4` 全错**（v0-baseline-t1: ✗ (9步, time_budget) / v0-baseline-t2b: ✗ (36步, answered) / v0-baseline-t4: ✗ (43步, answered) / v0-baseline-t5: ✗ (64步, answered)） | **v65 ✓ (50步=36主+14盲审, 2191.4s) | v66 ✓ | v67 ✗** |
| **工具与子代理** | 仅通用 shell/search，无 `bio_tools` 专有能力，无盲审子代理 | `58` 次工具调用；`bio_tools`: `{'primercheck': 8, 'clonesim': 7, 'db': 4, 'pcr': 3, 'extract-prompt': 2, 'playbook': 1, 'tm': 1}`；盲审 `verifier`: `14` 步 |
| **触发的 Harness 机制** | 无 | `budget-guard, pdf-guard, search-guard, seq-options, verifier-subagent` |

## 3. 优化前失败根因 (`v0-baseline-oc`)

基线 `v0-baseline-oc` 连续 4 次评测全错（`0/4`）：1 次触及 `3600s` 超时，其余 3 次缺乏克隆仿真与引物核验工具；`final-t5` 跑满 `64/64` 步上限被迫中止（`Maximum steps for this agent have been reached, so I cannot run further validation or create files`），未能完成组装产物验证。

<details><summary>优化前基线（final-t5）失败输出节选</summary>

```text
Maximum steps for this agent have been reached, so I cannot run further validation or create files. The cloning design below was completed in silico; no wet-lab work was performed.

## Summary of work completed

- Parsed the supplied PEG10-205 cDNA and pLVX-EGFP-IRES-puro sequences.
- Interpreted **C295A as the canonical PEG10 Cys295→Ala substitution** (UniProt Q86TG7). PEG10-205 contains a 76-aa N-terminal extension, so canonical Cys295 corresponds to **Cys371** in PEG10-205.
- Encoded the mutation as **TGC→GCC at codon 371** (C371A in PEG10-205; canonical C295A), a single T→G change at transcript nt 1328.
- Designed a 3-fragment Gibson assembly replacing the 720-bp EGFP CDS (pLVX 2869–3588) with the full 2,585-nt PEG10-205 cDNA, retaining the 5′ UTR (217 nt), CDS (2,352 nt), and 3′ UTR (16 nt).
- In silico checked the overlaps, fragment sizes, circular assembly, and final length: **10,776 bp**.
- Final construct: pLVX 1–2868 + PEG10-205 C371A cDNA 1–2585 + pLVX 3589–8911.

## Remaining tasks / caveats

- **Numbering check:** If “C295A” was intended as the nucleotide change **c.295C>A** rather than the canonical protein C295A, the mutagenic primers must target transcript nt 295 instead; the backbone primers and assembly strategy are unchanged.
- Wet-lab PCR optimization, Gibson assembly, transformation, colony screening, and Sanger verification remain to be performed.
- If the PCR tool rejects the multi-FASTA file, extract the first record (`ENST00000612748.1`) into a single
```
</details>

## 4. 优化后成功关键机制 (`v65-oc`)

- 通过 `bio_tools.py playbook cloning` 与 `extract-prompt` 规范拆解输入序列与克隆约束。
- 执行 **3 轮迭代 Gibson 组装仿真**（`clonesim --verify-product`: `assembled.fa -> assembled_v2.fa -> assembled_v3.fa`），并配合 `8× primercheck`、`3× pcr`、`db uniprot` 逐项校对突变位点、读码框与引物特异性。
- 派发独立盲审 **`verifier` 子代理（14 步）** 重新独立仿真 `protocol2.txt -> verify_out.fa` 进行对抗核验，主代理吸收反馈完成终版 `assembled_v3.fa` 后精准交付。

## 5. 完整输入、输出与成功 DeepSeek 轨迹文件

- **完整无截断输入**：[input/prompt.txt](./input/prompt.txt)（`76.5 KB`，含完整序列）
  - 拆分输入序列：[Homo_sapiens_ENST00000612748_1_sequence.fa](./input/Homo_sapiens_ENST00000612748_1_sequence.fa) · [addgene-plasmid-128652-sequence-320737.gbk](./input/addgene-plasmid-128652-sequence-320737.gbk) · [plvx-egfp-ires-puro.gb](./input/plvx-egfp-ires-puro.gb)
- **优化前后完整输出**：[output/v65_answer.md](./output/v65_answer.md)（正确） · [output/v0_baseline_answer.md](./output/v0_baseline_answer.md)（基线失败）
- **结构化完整多轮轨迹**（含每轮推理、工具参数与返回、子代理与预算护航记录）：[trajectory.json](./trajectory.json)
- **可读版多轮轨迹复盘**：[trajectory.md](./trajectory.md)
