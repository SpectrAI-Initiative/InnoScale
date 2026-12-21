---
case_id: T09_see_immunology_5opt_rgba
official_key: see/5da6307c-07be-459c-9bd8-c19d5108ca6c
arm: v65-oc
run: final-p2x
grade: PASS
n_requests: 56
elapsed_seconds: 674.8s
---

{
  "analysis": "数据来源确认：图为 Khalil 等 Nat Commun 2025（PMC12868774）Fig.1B 的 hMPV 中和曲线（CAN/97-83 A2 与 TN/93-32 B2），其 Source Data（source_data.xlsx，Figure 1B 区）完整给出各抗体各剂量的感染百分比；原图 IC50 数字列被留空，但可由 50% 感染剂量做 log 线性插值得到。A2 各抗体 50% 中点（ng/mL）：MPV498 1804、MPV499 2046、MPV510 875、MPV511 358、MPV513 1513、CR9114 无（全程 96–100%）；B2：MPV498 3987、MPV499 246、MPV510 109、MPV511 21、MPV513 1364、CR9114 无（全程约 99–102%）。原文亦述：MPV511 IC50 分别为 0.35 与 0.02 µg/mL；MPV499/510/511 对 TN/93-32（B2）更有效，MPV498 对 CAN/97-83（A2）更有效，MPV513 两者相似。逐项判断：(A) MPV499 2046→246、MPV510 875→109、MPV511 358→21，三者对 B2 的 IC50 均低于 A2，成立；(B) CR9114 在两株中即使至 10 µg/mL 感染率仍约 100%，无 50% 下降，无有效中和，成立；(C) MPV513 两株 50% 中点为 1513 vs 1364 ng/mL（相差约 10%、误差重叠、曲线几乎重合），并非“较大差异”，不成立；(D) MPV511 在两株中 IC50 均最低（A2 358、B2 21 ng/mL），为所有测试抗体中最强，成立；(E) A2 中 MPV499（2046）反而略弱于 MPV498（1804），“两种病毒中均明显大于”不成立（仅 B2 中更强）。选择要求为选出错误项，故答案为 C、E。",
  "answer": "C、E"
}
