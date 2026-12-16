# 代表性长程生物评测样本集（共 10 题：LABBench2 × 6 + SEE-Bio × 4）
> **筛选标准（基于 22 轮全量 1,004 题配对评测：`11 轮 v0-baseline-oc` vs `11 轮 v58–v67` + `v65-oc` 最终版全过）**：
> 1. **高稳定性确保能做对**：10/10 题在最终版 **`v65-oc`** 全部做对，`v58–v67` 11 轮平均通过率 **`94.5%`**（其中 6 题 `11/11 = 100%`）；
> 2. **强区分度（优化后 Harness 才能做对）**：`v0-baseline-oc` 11 轮平均通过率仅 **`10.9%`**（其中 5 题 `0/11 = 0%`）；
> 3. **高差异度与多样性**：横跨 LABBench2 5 大子任务（`seqqa2` 检索/算法、`cloning`、湿实验 `protocolqa2`、`patentqa`、`litqa3`）与 SEE-Bio 4 大学科（物化/生物物理、分子/细胞、免疫学、结构生物学），覆盖纯文本、`.gb` 质粒、`.pdf` 方案、RGB/RGBA 透明底原图，以及 `<answer>`、`<protocol>`、自由文本、单选/4选多/5选多 JSON。
> **防泄题提示**：喂给被测模型/Agent 时，**仅提供 `cases/` 下各题的 `input/` 目录**；`eval_only/` 与本文档的「正确答案」仅限评测侧使用。

---
## 1. LABBench2 / seqqa2 (retrieve) — 细菌基因 Gibson 无缝克隆引物设计（保留原样本 #1）
- **编号 / 官方 ID**：`T01_lab_seqqa2_gibson_retrieve` / `labbench2/seqqa2/retrieve/c06714b7-879d-4cac-b087-3757dd7f7464`
- **22 轮实测稳定性**：`v0-baseline-oc` **0/11 (0%)** → 优化后 `v58–v67` **11/11 (100%)**（最终版 `v65-oc`: **PASS**；v44–v67 共 19/19 (100%)）
- **学科与核心能力**：分子克隆 / 细菌基因组 ｜ `seqfetch` / `plasmid` / `gibson` / `clonesim` / `primercheck`
- **输入目录（仅此目录可给模型）**：`cases/T01_lab_seqqa2_gibson_retrieve/input/`
- **输入附件**：无（纯文本联网）
- **输出格式**：`<answer>FORWARD_PRIMER,REVERSE_PRIMER</answer>`
- **Showcase 对比输出（评测侧）**：优化前失败 `cases/T01_lab_seqqa2_gibson_retrieve/eval_only/v0_baseline_answer.md` ｜ 优化后通过 `cases/T01_lab_seqqa2_gibson_retrieve/eval_only/v65_answer.md`

### 原始输入（Prompt）

````text
Design Gibson assembly primers (with 20 bp overlaps) to capture M. genitalium atpG in pUC19 linearized with SmaI.

Retrieve the necessary sequences or data from a source of your choosing. In your answer, refer to the sequences using only the following file names (not full paths) with any valid extension (e.g., .gb, .fa, .fasta): GCF_040556925.1_genomic, pUC19

Provide your final answer as the forward and reverse primer sequences (5' to 3'), comma-separated, surrounded by XML tags like this: <answer>FORWARD_PRIMER,REVERSE_PRIMER</answer>
````

### 正确答案（评测侧参考）

````text
TGAATTCGAGCTCGGTACCCATGGCTTTTATACAAGAAAT,GTCGACTCTAGAGGATCCCCTTAATTCATACCTCCTATAA
````

---

## 2. LABBench2 / seqqa2 (inject) — 序列复杂度与定量序列特征计算
- **编号 / 官方 ID**：`T02_lab_seqqa2_complexity_inject` / `labbench2/seqqa2/inject/f5efdbe5-b70f-4b1c-bf8b-31bf36f28bb1`
- **22 轮实测稳定性**：`v0-baseline-oc` **0/11 (0%)** → 优化后 `v58–v67` **11/11 (100%)**（最终版 `v65-oc`: **PASS**；v58–v67 11/11 全对）
- **学科与核心能力**：生物信息学 / 序列定量算法 ｜ `biocalc:complexity` / `cds` / `mutate-site`
- **输入目录（仅此目录可给模型）**：`cases/T02_lab_seqqa2_complexity_inject/input/`
- **输入附件**：无（纯文本联网）
- **输出格式**：`<answer>...</answer>`
- **Showcase 对比输出（评测侧）**：优化前失败 `cases/T02_lab_seqqa2_complexity_inject/eval_only/v0_baseline_answer.md` ｜ 优化后通过 `cases/T02_lab_seqqa2_complexity_inject/eval_only/v65_answer.md`

### 原始输入（Prompt）

````text
Calculate the repeat density of the provided sequence.

Files:

## sequence.fasta

>dna_sequence
ACACACACGTGTGTGT


Provide your final answer as a single numeric value surrounded by XML tags like this: <answer>YOUR_NUMERIC_VALUE</answer>
````

### 正确答案（评测侧参考）

````text
100.0
````

---

## 3. LABBench2 / cloning (file) — 本地双质粒 Golden Gate 完整克隆方案设计
- **编号 / 官方 ID**：`T03_lab_cloning_goldengate_file` / `labbench2/cloning/file/21e4def0-1c9f-4628-8724-81db65cdb7f8`
- **22 轮实测稳定性**：`v0-baseline-oc` **3/11 (27%)** → 优化后 `v58–v67` **9/11 (82%)**（最终版 `v65-oc`: **PASS**；DS1214 v0错→v65对 + Qwen4 SFT-v3 PASS）
- **学科与核心能力**：合成生物学 / Type IIS 分子克隆 ｜ `goldengate` / `clonesim` / `primercheck` / `digest` + `verifier`
- **输入目录（仅此目录可给模型）**：`cases/T03_lab_cloning_goldengate_file/input/`
- **输入附件**：`cases/T03_lab_cloning_goldengate_file/input/bsai-mcs-cloning-vector-for-golden-gate.gb`, `cases/T03_lab_cloning_goldengate_file/input/pcmv-ha-mcherry.gb`
- **输出格式**：`<protocol>...</protocol>` 克隆表达式（执行仿真验证产物序列）
- **Showcase 对比输出（评测侧）**：优化前失败 `cases/T03_lab_cloning_goldengate_file/eval_only/v0_baseline_answer.md` ｜ 优化后通过 `cases/T03_lab_cloning_goldengate_file/eval_only/v65_answer.md`

### 原始输入（Prompt）

````text
I want to generate a minicircle DNA plasmid with an mCherry insert. Use the BsaI-MCS cloning vector for Golden Gate from Addgene as the destination minicircle backbone, and use mCherry from pCMV-HA-mCherry (Addgene) as the insert. Design the components and steps necessary to carry out this cloning using Golden Gate cloning.

Attached files:
- bsai-mcs-cloning-vector-for-golden-gate.gb
- pcmv-ha-mcherry.gb

Use only the exact base filenames above. Copy them exactly, including case and extension. Do not rename them or use full paths.

You need to express the final protocol as a single functional expression in an equation-like syntax inside <protocol> </protocol> tags.

You may use the following operations. All operations return a FASTA or GenBank file. All input files must contain a single sequence (no multi-FASTA or multi-GenBank files). Inputs must be FASTA/GenBank files, plain text files (.txt), or outputs of other operations.

1. pcr(sequence, forward_primer, reverse_primer)
   - sequence: FASTA/GenBank file or nested operation
   - forward_primer: a literal string or a .txt file containing the primer
   - reverse_primer: a literal string or a .txt file containing the primer

2. gibson(seq1, seq2, ..., seqN)
   - seq1..seqN: sequences (FASTA/GenBank, .txt, or nested operations)

3. goldengate(seq1, seq2, ..., seqN, enzymes='Enz1,Enz2,...')
   - seq1..seqN: sequences (FASTA/GenBank, .txt, or nested operations)
   - enzymes: a literal string of enzyme names separated by commas or a .txt file containing them

4. restriction_assemble(fragment1, fragment2)
   - fragment1: sequence (FASTA/GenBank/.txt) or nested operation
   - fragment2: sequence (FASTA/GenBank/.txt) or nested operation

5. enzyme_cut(sequence, "EnzymeName")
   - sequence: FASTA/GenBank file or nested operation
   - EnzymeName: a literal string with the enzyme name (e.g., "NdeI", "XhoI", "BamHI")
   - Returns the largest fragment from the digest (typically the backbone or main insert)

All operations may be nested arbitrarily. Some examples of valid expressions are:

<protocol>
gibson(
    pcr(backbone.gb, BB_FWD.txt, BB_REV.txt),
    pcr(insertA.gb, "INS_FWD", "INS_REV")
)
</protocol>

<protocol>
goldengate(
    pcr(module1.gb, M1_F.txt, M1_R.txt),
    module2.gb,
    vector.gg,
    enzymes="BsaI,BsmBI"
)
</protocol>

<protocol>
restriction_assemble(
    pcr(fragmentA.gb, FA_F.txt, FA_R.txt),
    pcr(fragmentB.gb, FB_F.txt, FB_R.txt)
)
</protocol>

<protocol>
restriction_assemble(
    enzyme_cut(enzyme_cut(backbone.gb, "NdeI"), "XhoI"),
    enzyme_cut(enzyme_cut(pcr(insert.gb, "FWD_PRIMER", "REV_PRIMER"), "NdeI"), "XhoI")
)
</protocol>
````

### 正确答案（评测侧参考）

````text
（执行仿真判分任务：官方目标组装产物 FASTA 已完整打包于 `cases/T03_lab_cloning_goldengate_file/eval_only/21e4def0-1c9f-4628-8724-81db65cdb7f8_assembled.fa`（4,166 bp），校验元数据位于 `cases/T03_lab_cloning_goldengate_file/eval_only/ground_truth.json`；已通过仿真校验的参考 `<protocol>` 输出见 `cases/T03_lab_cloning_goldengate_file/eval_only/v65_answer.md`。）
````

---

## 4. LABBench2 / protocolqa2 (file) — 本地 PDF 湿实验方案故障排查
- **编号 / 官方 ID**：`T04_lab_protocolqa2_pdf_file` / `labbench2/protocolqa2/file/dd9452aa-00a4-4ba0-af07-20521a40c087`
- **22 轮实测稳定性**：`v0-baseline-oc` **1/11 (9%)** → 优化后 `v58–v67` **11/11 (100%)**（最终版 `v65-oc`: **PASS**；v58–v67 11/11 全对）
- **学科与核心能力**：湿实验 Protocol 排障 ｜ `pdf-guard` + `bio_tools.py params` / `text` / `pdffig` / `zoom`
- **输入目录（仅此目录可给模型）**：`cases/T04_lab_protocolqa2_pdf_file/input/`
- **输入附件**：`cases/T04_lab_protocolqa2_pdf_file/input/protocol.pdf`
- **输出格式**：自由文本诊断答案
- **Showcase 对比输出（评测侧）**：优化前失败 `cases/T04_lab_protocolqa2_pdf_file/eval_only/v0_baseline_answer.md` ｜ 优化后通过 `cases/T04_lab_protocolqa2_pdf_file/eval_only/v65_answer.md`

### 原始输入（Prompt）

````text
After reading the plate in steps 22-24 there were no visible spots on the ELISpot plate. What could have happened to the B cells that resulted in no spots?

Attached files:
- protocol.pdf

Use only the exact base filenames above. Copy them exactly, including case and extension. Do not rename them or use full paths.



Please return a single important change with a brief explanation, rather than a list of possible adjustments.
````

### 正确答案（评测侧参考）

````text
In step 7b on day 6, the cells were centrifuged 50 x g, which is too low to pellet. Centrifuge at 500 x g instead.
````

---

## 5. LABBench2 / patentqa (inject) — 生物专利全文与权利要求/官方附图检索
- **编号 / 官方 ID**：`T05_lab_patentqa_inject` / `labbench2/patentqa/inject/d121e564-e6e5-491d-a0fb-320644f6a034`
- **22 轮实测稳定性**：`v0-baseline-oc` **2/11 (18%)** → 优化后 `v58–v67` **11/11 (100%)**（最终版 `v65-oc`: **PASS**；v58–v67 11/11 全对）
- **学科与核心能力**：生物医药知识产权 / 专利分析 ｜ `bio_tools.py patent search/get/pdf` / `oa` / `assets`
- **输入目录（仅此目录可给模型）**：`cases/T05_lab_patentqa_inject/input/`
- **输入附件**：无（纯文本联网）
- **输出格式**：开放文本答案
- **Showcase 对比输出（评测侧）**：优化前失败 `cases/T05_lab_patentqa_inject/eval_only/v0_baseline_answer.md` ｜ 优化后通过 `cases/T05_lab_patentqa_inject/eval_only/v65_answer.md`

### 原始输入（Prompt）

````text
In the stop codon suppression assay using UAA, which condition produced the highest percentage of GFP-positive cells under the dual tRNA + reporter condition in the patent published March 2023 on RNA targeting of mutations via suppressor tRNAs and deaminases?
````

### 正确答案（评测侧参考）

````text
Amber
````

---

## 6. LABBench2 / litqa3 (inject) — 前沿开放获取文献全文与 NCBI 交叉核验
- **编号 / 官方 ID**：`T06_lab_litqa3_inject` / `labbench2/litqa3/inject/3a634769-b1b2-4b93-94da-e18264d6058a`
- **22 轮实测稳定性**：`v0-baseline-oc` **4/11 (36%)** → 优化后 `v58–v67` **10/11 (91%)**（最终版 `v65-oc`: **PASS**；v58–v67 10/11 通过）
- **学科与核心能力**：前沿文献深读与数据库交叉验证 ｜ `findpaper` / `oa` / `paper` / `db:ncbi` / `pdffig`
- **输入目录（仅此目录可给模型）**：`cases/T06_lab_litqa3_inject/input/`
- **输入附件**：无（纯文本联网）
- **输出格式**：开放文本答案
- **Showcase 对比输出（评测侧）**：优化前失败 `cases/T06_lab_litqa3_inject/eval_only/v0_baseline_answer.md` ｜ 优化后通过 `cases/T06_lab_litqa3_inject/eval_only/v65_answer.md`

### 原始输入（Prompt）

````text
A study show that microglial upregulation of BIN1 impairs autophagy. The found that BIN1 and DNM2 proteins antagonistically control a rate-limiting release step in autophagosome maturation. In this study, what proportion of mutations generated in the BIN1 isoform 9 SH3 domain were premature truncations (to 3 s.f.)?
````

### 正确答案（评测侧参考）

````text
0.286
````

---

## 7. SEE-Bio（4 选 1 单选正选）— 物理化学 / 生物物理学实验图谱分析
- **编号 / 官方 ID**：`T07_see_biophysics_single` / `see/2d43e3f1-245e-45f1-a46d-94f7655ebc00`
- **22 轮实测稳定性**：`v0-baseline-oc` **0/11 (0%)** → 优化后 `v58–v67` **9/11 (82%)**（最终版 `v65-oc`: **PASS**；v0 11 轮全错（0%））
- **学科与核心能力**：物理化学 / 生物物理学 / 生物化学 ｜ `grid` / `zoom` + `seq-options` 逐项验证
- **输入目录（仅此目录可给模型）**：`cases/T07_see_biophysics_single/input/`
- **输入附件**：`images/T07_2d43e3f1.png` (`cases/T07_see_biophysics_single/input/images/01-4c058dc9-7577-4d23-9a34-b5d0c25ad4ca.png`)
- **输出格式**：严格 JSON (`analysis`, `answer`)，单选正选
- **Showcase 对比输出（评测侧）**：优化前失败 `cases/T07_see_biophysics_single/eval_only/v0_baseline_answer.md` ｜ 优化后通过 `cases/T07_see_biophysics_single/eval_only/v65_answer.md`

### 原始输入（Prompt）

![T07 原图](images/T07_2d43e3f1.png)

````text
You are an intelligent assistant. Please read the question and images
carefully, and provide the correct answer.

Please answer the following question. If it is a choice question, it may
be either single-choice or multiple-choice.

[Question text]:
在二元短肽共组装体系的研究中，研究者通过分子动力学模拟获得了体系的相空间分布与微观相互作用特征。图b为聚集倾向性与聚集度的概率密度分布；图c为分子间相互作用能与总氢键数的分布关系；图d为同质氢键数与异质氢键数的联合概率密度分布。结合图中的分布特征，判断下列说法中正确的是：

[Options]:
A. 分析图c的相互作用能分布可以发现，混合体系所在区域的分子间能量水平处于负值相对较小的高能区间，尚未达到单组分纯相纤维的低能级分布状态，这表明异质界面的形成未能为体系提供充分的焓降驱动力，使得多肽分子组成的凝聚体暂时停留于较浅的热力学势阱中。
B. 依据统计热力学中的玻尔兹曼反演原理，相空间的概率密度分布与体系相对自由能形貌存在关联，图中混合体系高密度区收敛于凝聚态盆地且与纤维相存在概率断层，此无重叠特征说明当前条件下混合体向纤维相转变的吉布斯自由能变 $\Delta G > 0$，该二元凝聚体属于热力学全局稳定相。
C.根据图d概率密度分布特征，混合体系中异质分子间氢键数量多于同质分子，表明体系内同源多肽分子间存在排斥相互作用，这种微观作用力主导了组装路径并导致二元体系跨越热力学自由能垒，形成了具有交替排列序列的高势能共聚物纤维态。
D. 图b与图d中凝聚相与纤维相的高概率密度核心区被低概率密度的边缘区域所分隔，两相间缺乏相对连续的结构演化过渡带，这种不连续的相空间分布形态表明体系的相转变过程伴随较高自由能垒的跨越，多肽分子的相分离过程在此条件下具有成核生长的动力学特征。

Please first provide the analysis process, and then provide the final
answer. Strictly output the following JSON format, and do not include
Markdown formatting:
{
  "analysis": "your analysis process",
  "answer": "final answer"
}

All original image inputs, in order:
images/01-4c058dc9-7577-4d23-9a34-b5d0c25ad4ca.png
````

### 正确答案（评测侧参考）

````text
A
````

---

## 8. SEE-Bio（4 选多 / 透明底 RGBA 原图）— 分子与细胞生物学实验机理推理
- **编号 / 官方 ID**：`T08_see_molcell_rgba_multi` / `see/18b6af20-3bdc-4a05-bc15-00648d7e4010`
- **22 轮实测稳定性**：`v0-baseline-oc` **0/11 (0%)** → 优化后 `v58–v67` **11/11 (100%)**（最终版 `v65-oc`: **PASS**；v0 0/11 → v58–v67 11/11 (+100pp)）
- **学科与核心能力**：分子生物学 / 细胞生物学 ｜ **`flatten-alpha`** + `seq-options` + `grid` / `zoom` / `paper`
- **输入目录（仅此目录可给模型）**：`cases/T08_see_molcell_rgba_multi/input/`
- **输入附件**：`images/T08_18b6af20.png` (`cases/T08_see_molcell_rgba_multi/input/images/01-257ff164-1157-436a-92a8-0499328f2d6b.png`)
- **输出格式**：严格 JSON (`analysis`, `answer`)，多选 (`select-false`)
- **Showcase 对比输出（评测侧）**：优化前失败 `cases/T08_see_molcell_rgba_multi/eval_only/v0_baseline_answer.md` ｜ 优化后通过 `cases/T08_see_molcell_rgba_multi/eval_only/v65_answer.md`

### 原始输入（Prompt）

![T08 原图](images/T08_18b6af20.png)

````text
You are an intelligent assistant. Please read the question and images
carefully, and provide the correct answer.

Please answer the following question. If it is a choice question, it may
be either single-choice or multiple-choice.

[Question text]:
DRG由于$\ce{O_2}^{\bullet-}$累积受损。图为细胞内靶分子水平与定位的差异。推断下列错误的是？

[Options]:
A. 损伤导致外膜融合蛋白降解，胞质内游离受体减少从而阻断了管网延伸。
B. 给药后具有特定靶向序列的$GTP$水解酶向线粒体转位，协同加速了病理形态的清除代谢。
C. 假手术组的内膜重塑因子在细胞核周缘呈现出高强度的实心点状聚集。
D. 药物抑制了胞质内均一弥散分布的分裂因子的过度表达，并逆转了中空环状信号的缺失。

Please first provide the analysis process, and then provide the final
answer. Strictly output the following JSON format, and do not include
Markdown formatting:
{
  "analysis": "your analysis process",
  "answer": "final answer"
}

All original image inputs, in order:
images/01-257ff164-1157-436a-92a8-0499328f2d6b.png
````

### 正确答案（评测侧参考）

````text
ABC
````

---

## 9. SEE-Bio（5 选项 A–E 多选 / 宽幅 RGBA 原图）— 免疫学多面板实验推理
- **编号 / 官方 ID**：`T09_see_immunology_5opt_rgba` / `see/5da6307c-07be-459c-9bd8-c19d5108ca6c`
- **22 轮实测稳定性**：`v0-baseline-oc` **2/11 (18%)** → 优化后 `v58–v67` **11/11 (100%)**（最终版 `v65-oc`: **PASS**；v58–v67 11/11 全对）
- **学科与核心能力**：免疫学 / 分子生物学 / 生物化学 ｜ `flatten-alpha` + `zoom` + `seq-options` (A–E 逐项审验)
- **输入目录（仅此目录可给模型）**：`cases/T09_see_immunology_5opt_rgba/input/`
- **输入附件**：`images/T09_5da6307c.png` (`cases/T09_see_immunology_5opt_rgba/input/images/01-3208ee90-2fcd-48d0-aaaa-f836898dc40f.png`)
- **输出格式**：严格 JSON (`analysis`, `answer`)，5 选项多选
- **Showcase 对比输出（评测侧）**：优化前失败 `cases/T09_see_immunology_5opt_rgba/eval_only/v0_baseline_answer.md` ｜ 优化后通过 `cases/T09_see_immunology_5opt_rgba/eval_only/v65_answer.md`

### 原始输入（Prompt）

![T09 原图](images/T09_5da6307c.png)

````text
You are an intelligent assistant. Please read the question and images
carefully, and provide the correct answer.

Please answer the following question. If it is a choice question, it may
be either single-choice or multiple-choice.

[Question text]:
这是hMPV单克隆抗体对不同病毒的中和活性检测结果图。请根据图片分析，判断下列选项错误的是

[Options]:
A. MPV499、510、511 对 B2 毒株的 IC₅₀均低于 A2 毒株
B. CR9114 对 hMPV A2 和 B2 亚型毒株均无有效中和活性
C. MPV513 在 A2和B2毒株的中和活性存在较大差异
D. 所有测试的单克隆抗体中，MPV511 对两个测试毒株的中和效力均为最强
E. MPV499的中和效力在两种病毒中均明显大于MPV498

Please first provide the analysis process, and then provide the final
answer. Strictly output the following JSON format, and do not include
Markdown formatting:
{
  "analysis": "your analysis process",
  "answer": "final answer"
}

All original image inputs, in order:
images/01-3208ee90-2fcd-48d0-aaaa-f836898dc40f.png
````

### 正确答案（评测侧参考）

````text
CE
````

---

## 10. SEE-Bio（4 选多 / 跨模型双验证）— 结构生物学与生物物理学实验图分析
- **编号 / 官方 ID**：`T10_see_structbio_blot_multi` / `see/3952e917-3b54-4877-b239-d4baf37a9b70`
- **22 轮实测稳定性**：`v0-baseline-oc` **0/11 (0%)** → 优化后 `v58–v67` **9/11 (82%)**（最终版 `v65-oc`: **PASS**；DS1214 v0错→v65对 + Qwen4 SFT-v3 PASS）
- **学科与核心能力**：结构生物学 / 生物物理学 ｜ `blot` / `channels` / `zoom` / `findpaper` / `oa` / `paper`
- **输入目录（仅此目录可给模型）**：`cases/T10_see_structbio_blot_multi/input/`
- **输入附件**：`images/T10_3952e917.png` (`cases/T10_see_structbio_blot_multi/input/images/01-75b5965d-6258-4500-8442-2c7a1495ebed.png`)
- **输出格式**：严格 JSON (`analysis`, `answer`)，多选 (`select-false`)
- **Showcase 对比输出（评测侧）**：优化前失败 `cases/T10_see_structbio_blot_multi/eval_only/v0_baseline_answer.md` ｜ 优化后通过 `cases/T10_see_structbio_blot_multi/eval_only/v65_answer.md`

### 原始输入（Prompt）

![T10 原图](images/T10_3952e917.png)

````text
You are an intelligent assistant. Please read the question and images
carefully, and provide the correct answer.

Please answer the following question. If it is a choice question, it may
be either single-choice or multiple-choice.

[Question text]:
基于受体三种门控状态的冷冻电镜侧视组图，推断配体空间占据与结构特征下列错误的是？

[Options]:
A. 结合配体的脱敏态跨膜段，展现出比开放态更为显著的螺旋扭曲与构象收紧。
B. 绿色的拮抗剂主要结合于受体亚基间的二聚化界面以维持孔道的稳定闭合。
C. 门控是由深蓝色分子进入$D1$与$D2$结构域深处裂口所产生的物理位移牵引导致的。
D. 激活态的复合物除了在结合域内侧裂隙包裹配体外，二聚体外围接触面上同样附着了调节分子。

Please first provide the analysis process, and then provide the final
answer. Strictly output the following JSON format, and do not include
Markdown formatting:
{
  "analysis": "your analysis process",
  "answer": "final answer"
}

All original image inputs, in order:
images/01-75b5965d-6258-4500-8442-2c7a1495ebed.png
````

### 正确答案（评测侧参考）

````text
ABC
````

---

