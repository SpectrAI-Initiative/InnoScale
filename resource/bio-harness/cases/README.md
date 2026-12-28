# 代表性生物 Agent 评测测试集（10 题精选版）
本测试包由原 4 题扩增与稳定性升级而来：保留原 #1（`seqqa2/c06714b7`，`0/11 → 11/11`），替换掉原 4 题中经 22 轮全量评测验证不稳定/低区分度的 3 题，并补齐多学科、多模态、多工具链的全新题目，最终构成 **10 道高稳健、高差异度测试题**。
## 目录结构
```text
representative_10_samples/
├── README.md                 # 本说明文档与 10 题总览表
├── eval_10_samples.md        # 10 题完整原文 + 图文预览 + 附件路径 + 标准答案（评测侧阅读）
├── cases_manifest.json       # 机器可读全量索引
├── images/                   # SEE-Bio 原图汇总（供 Markdown 预览）
└── cases/
    └── T01_... ~ T10_.../
        ├── input/            # 【可给模型】仅含原始题面与原始输入附件/图片
        └── eval_only/        # 【严禁给模型】标准答案、校验文件与优化前后对比输出
            ├── ground_truth.json       # 标准答案与官方评分元数据
            ├── v0_baseline_answer.md   # 优化前 v0-baseline-oc 失败输出（Showcase 对照）
            ├── v65_answer.md           # 优化后 v65-oc 通过输出（Showcase 对照）
            ├── validator_files/        # （仅 T01）Gibson 仿真校验参考序列（GCF_040556925.1_genomic.gbff, pUC19.fasta）
            └── 21e4def0-1c9f-4628-8724-81db65cdb7f8_assembled.fa  # （仅 T03）Golden Gate 目标产物参考序列
```

## 使用方式（评测 / Showcase）
- **评测模式**：仅向被测模型/Agent 暴露各题目录下的 `input/`（包含 `prompt.txt` 及本地 `.gb` / `.pdf` / `.png` 原始附件）；评测侧依据对应 `eval_only/ground_truth.json` 判分（其中 `T01` 离线仿真校验序列位于 `cases/T01_lab_seqqa2_gibson_retrieve/eval_only/validator_files/`，`T03` 官方目标组装产物位于 `cases/T03_lab_cloning_goldengate_file/eval_only/21e4def0-1c9f-4628-8724-81db65cdb7f8_assembled.fa`）。
- **Showcase 演示模式**：直接对照各题的 `input/prompt.txt`、`eval_only/v0_baseline_answer.md`（优化前失败样本）与 `eval_only/v65_answer.md`（优化后通过样本）；`eval_10_samples.md` 已内嵌全部 4 张 SEE-Bio 原图预览，可直接用于汇报与演示。
## 10 题总览表（22 轮实测可靠性 + 多样性）
| 编号 | 基准 / 子任务 | 官方 ID | `v0` (11轮) | `v58–v67` (11轮) | `v65-oc` | 额外验证 | 输入形态 & 题型 | 核心 Harness 能力 |
|---|---|---|---|---|---|---|---|---|
| **T01** | labbench2/seqqa2 | `labbench2/seqqa2/retrieve/c06714b7-879d-4cac-b087-3757dd7f7464` | 0/11 (0%) | **11/11 (100%)** | PASS | v44–v67 共 19/19 (100%) | 纯文本（需联网检索序列）；`<answer>FORWARD_PRIMER,REVERSE_PRIMER</answer>` | `seqfetch` / `plasmid` / `gibson` / `clonesim` / `primercheck` |
| **T02** | labbench2/seqqa2 | `labbench2/seqqa2/inject/f5efdbe5-b70f-4b1c-bf8b-31bf36f28bb1` | 0/11 (0%) | **11/11 (100%)** | PASS | v58–v67 11/11 全对 | 纯文本（内联序列定量计算）；`<answer>...</answer>` | `biocalc:complexity` / `cds` / `mutate-site` |
| **T03** | labbench2/cloning | `labbench2/cloning/file/21e4def0-1c9f-4628-8724-81db65cdb7f8` | 3/11 (27%) | **9/11 (82%)** | PASS | DS1214 v0错→v65对 + Qwen4 SFT-v3 PASS | 本地 2 个 `.gb` 质粒文件 + 文本；`<protocol>...</protocol>` 克隆表达式（执行仿真验证产物序列） | `goldengate` / `clonesim` / `primercheck` / `digest` + `verifier` |
| **T04** | labbench2/protocolqa2 | `labbench2/protocolqa2/file/dd9452aa-00a4-4ba0-af07-20521a40c087` | 1/11 (9%) | **11/11 (100%)** | PASS | v58–v67 11/11 全对 | 本地 `protocol.pdf` (832 KB) + 文本；自由文本诊断答案 | `pdf-guard` + `bio_tools.py params` / `text` / `pdffig` / `zoom` |
| **T05** | labbench2/patentqa | `labbench2/patentqa/inject/d121e564-e6e5-491d-a0fb-320644f6a034` | 2/11 (18%) | **11/11 (100%)** | PASS | v58–v67 11/11 全对 | 纯文本（需联网检索多国专利全文/PDF）；开放文本答案 | `bio_tools.py patent search/get/pdf` / `oa` / `assets` |
| **T06** | labbench2/litqa3 | `labbench2/litqa3/inject/3a634769-b1b2-4b93-94da-e18264d6058a` | 4/11 (36%) | **10/11 (91%)** | PASS | v58–v67 10/11 通过 | 纯文本（需联网检索 OA 论文全文 + NCBI）；开放文本答案 | `findpaper` / `oa` / `paper` / `db:ncbi` / `pdffig` |
| **T07** | SEE-Bio | `see/2d43e3f1-245e-45f1-a46d-94f7655ebc00` | 0/11 (0%) | **9/11 (82%)** | PASS | v0 11 轮全错（0%） | 中文文本 + 原图 PNG (RGB)；严格 JSON (`analysis`, `answer`)，单选正选 | `grid` / `zoom` + `seq-options` 逐项验证 |
| **T08** | SEE-Bio | `see/18b6af20-3bdc-4a05-bc15-00648d7e4010` | 0/11 (0%) | **11/11 (100%)** | PASS | v0 0/11 → v58–v67 11/11 (+100pp) | 中文文本 + **透明通道 RGBA 原图 PNG (977 KB)**；严格 JSON (`analysis`, `answer`)，多选 (`select-false`) | **`flatten-alpha`** + `seq-options` + `grid` / `zoom` / `paper` |
| **T09** | SEE-Bio | `see/5da6307c-07be-459c-9bd8-c19d5108ca6c` | 2/11 (18%) | **11/11 (100%)** | PASS | v58–v67 11/11 全对 | 中文文本 + **宽幅 RGBA 原图 PNG (1294×375)**；严格 JSON (`analysis`, `answer`)，5 选项多选 | `flatten-alpha` + `zoom` + `seq-options` (A–E 逐项审验) |
| **T10** | SEE-Bio | `see/3952e917-3b54-4877-b239-d4baf37a9b70` | 0/11 (0%) | **9/11 (82%)** | PASS | DS1214 v0错→v65对 + Qwen4 SFT-v3 PASS | 中文文本 + 高清原图 PNG (1.05 MB)；严格 JSON (`analysis`, `answer`)，多选 (`select-false`) | `blot` / `channels` / `zoom` / `findpaper` / `oa` / `paper` |
