# SCP Hub 可用性检查与采样明细

[文档导航](../README.md) · [运行时依赖](../architecture/OpenCode运行时镜像.md) · [密钥边界](../architecture/沙箱密钥隔离.md)

## 一、如何判断可用性

1. 记录检查日期、环境和实际运行时镜像。确认该镜像含探针时，在沙箱内运行 `/opt/innoscale/bin/probe_scp.py`。探针经控制面 `/scp/v1` 调用，无需手工传入平台密钥。
2. 按端点记录 `initialize` 的返回、错误类别和超时。分别排查服务名、代理配置、鉴权和上游可用性。端点握手成功只说明连接可用。
3. 按依赖关系汇总全部可用、部分可用和全部不可用的 skill。业务结果需另用目标场景验证。报告中不要包含请求凭据。

> **以下为 2026-12-21 的一次采样，仅作对照。** 当次 35 个端点中 26 个握手成功。196 个依赖 Hub 的 skill 中，103 个全部依赖可用、44 个部分可用、49 个全部不可用。当前发布结论须以本次复测为准。

## 二、端点明细（35 个）

| 端点 | 状态 | 拖累 skill 数 |
|---|---|---|
| `1/VenusFactory` | ❌ 连接失败 | 20 |
| `2/DrugSDA-Tool` | ❌ 上游隔离 | 55 |
| `3/DrugSDA-Model` | ❌ 无响应 | 25 |
| `4/Origene-ChEMBL` | ✅ 可用 | — |
| `5/Origene-KEGG` | ✅ 可用 | — |
| `6/Origene-STRING` | ✅ 可用 | — |
| `7/Origene-Search` | ✅ 可用 | — |
| `8/Origene-PubChem` | ✅ 可用 | — |
| `9/Origene-NCBI` | ✅ 可用 | — |
| `10/Origene-UniProt` | ✅ 可用 | — |
| `11/Origene-TCGA` | ✅ 可用 | — |
| `12/Origene-Ensembl` | ✅ 可用 | — |
| `13/Origene-UCSC` | ✅ 可用 | — |
| `14/Origene-FDADrug` | ✅ 可用 | — |
| `15/Origene-OpenTargets` | ✅ 可用 | — |
| `16/Origene-Monarch` | ✅ 可用 | — |
| `17/BioInfo-Tools` | ❌ 上游隔离 | 6 |
| `18/Thoth-OP` | ✅ 可用 | — |
| `19/Thoth-Plan` | ✅ 可用 | — |
| `20/Materials_Mechanics_and_Fracture_Analysis` | ✅ 可用 | — |
| `21/Electrical_Engineering_and_Circuit_Calculations` | ✅ 可用 | — |
| `22/Thermal_Fluid_Dynamics` | ✅ 可用 | — |
| `23/Optics_and_Electromagnetics` | ✅ 可用 | — |
| `24/Chemistry_and_Reaction_Calculations` | ✅ 可用 | — |
| `25/Geometry_and_mathematical_calculations` | ✅ 可用 | — |
| `26/Data_processing_and_statistical_analysis` | ✅ 可用 | — |
| `27/Physical_Quantities_Conversion` | ✅ 可用 | — |
| `28/InternAgent` | ✅ 可用 | — |
| `29/SciToolAgent-Bio` | ❌ 上游隔离 | 11 |
| `30/SciToolAgent-Mat` | ❌ 上游隔离 | 4 |
| `31/SciToolAgent-Chem` | ❌ 上游隔离 | 8 |
| `33/SeisOBS-Tool` | ❌ 上游隔离 | 1 |
| `34/OceanGSW-Tool` | ✅ 可用 | — |
| `35/AtmSci-Tool` | ✅ 可用 | — |
| `36/ToolUniverse` | ❌ 上游隔离 | 1 |

**不可用的 9 个，按影响排序：**

| 端点 | 原因 | 影响 skill 数 |
|---|---|---|
| `2/DrugSDA-Tool` | 上游隔离 | **55** |
| `3/DrugSDA-Model` | 无响应 | **25** |
| `1/VenusFactory` | 连接失败 | **20** |
| `29/SciToolAgent-Bio` | 上游隔离 | **11** |
| `31/SciToolAgent-Chem` | 上游隔离 | **8** |
| `17/BioInfo-Tools` | 上游隔离 | **6** |
| `30/SciToolAgent-Mat` | 上游隔离 | **4** |
| `36/ToolUniverse` | 上游隔离 | **1** |
| `33/SeisOBS-Tool` | 上游隔离 | **1** |

同一 skill 可能依赖多个端点，不能将各行影响数直接相加。下表按每个 skill 的依赖情况分类。

## 三、Skill 明细

### 3.1 全部依赖可用 —— 103 个

部署后即刻可用。

- `atc_drug_classification`
- `atmospheric-science-calculations`
- `biomarker_discovery`
- `biomedical-web-search`
- `biosample_genomics`
- `buoyancy-acceleration-calculation`
- `cancer_therapy_design`
- `capacitance-calculation`
- `cell_line_assay_analysis`
- `chembl-molecule-search`
- `chemical-mass-percent-calculation`
- `chemical-structure-analysis`
- `chromosome_analysis`
- `clinical_pharmacology_report`
- `clinical_trial_drug_profile`
- `comparative_drug_analysis`
- `cross_species_genomics`
- `disease_drug_landscape`
- `disease_knowledge_graph`
- `drug_indication_mapping`
- `drug_interaction_checker`
- `drug_metabolism_study`
- `drug_repurposing_screen`
- `drug_safety_profile`
- `drug_target_identification`
- `drug_warning_report`
- `electrical_circuit_analysis`
- `electromagnetic_analysis`
- `energy_conversion`
- `ensembl-sequence-retrieval`
- `epigenetics_drug`
- `epigenomic_landscape`
- `experimental_data_processing`
- `fda-drug-risk-assessment`
- `gene_comprehensive_lookup`
- `gene_disease_association`
- `gene_family_evolution`
- `gene_variant_drug_nexus`
- `genetic_counseling_report`
- `genome_annotation`
- `geometric-volume-calculation`
- `geometry_trigonometry`
- `go_term_analysis`
- `infectious_disease_analysis`
- `kegg-gene-search`
- `lab_protocol_from_literature`
- `length_measurement`
- `material-density-volume-calculation`
- `measurement-error-analysis`
- `meta-analysis-execution`
- `metabolomics_pathway`
- `microbiome_genomics`
- `mobility_analysis`
- `mouse_model_analysis`
- `multiomics_integration`
- `multispecies_gene_analysis`
- `ncbi-gene-retrieval`
- `ncbi_gene_deep_dive`
- `nuclear_physics`
- `oceanographic-seawater-properties`
- `one_health_analysis`
- `opentargets-disease-target`
- `optical-frequency-calculation`
- `optics_analysis`
- `organism_classification`
- `orphan_drug_analysis`
- `pediatric_drug_safety`
- `personalized_medicine`
- `pharmacogenomics_analysis`
- `pharmacokinetics_profile`
- `phenotype-by-hpo-id`
- `polypharmacology_analysis`
- `population_genetics`
- `precision_oncology`
- `protein_interaction_network`
- `proteome_analysis`
- `protocol-extraction-from-pdf`
- `protocol-generation`
- `protocol-to-executable-json`
- `pubchem-smiles-search`
- `pubchem_deep_dive`
- `rare_disease_genetics`
- `regulatory_region_analysis`
- `scientific-literature-search`
- `seawater-freezing-temperature`
- `seawater-sound-speed-calculation`
- `signal_processing`
- `snp_functional_analysis`
- `statistical_error_analysis`
- `string-ppi-enrichment`
- `substance_toxicology`
- `systems_pharmacology`
- `tcga-gene-expression`
- `thermal_analysis`
- `tissue_specific_analysis`
- `transcriptome_analysis`
- `ucsc_genome_exploration`
- `uniprot-protein-retrieval`
- `uniprot_deep_analysis`
- `unit-conversion-nanoscale`
- `unit_conversion_suite`
- `variant_pathogenicity`
- `wind-site-assessment`

### 3.2 部分依赖可用 —— 44 个

能跑通一部分工具，缺的那部分要在回答里说明，不要重试。格式为 `skill（缺失端点）`。


- `affinity_maturation`（缺 1/VenusFactory, 29/SciToolAgent-Bio）
- `alanine_scanning_pipeline`（缺 2/DrugSDA-Tool, 29/SciToolAgent-Bio）
- `aliphatic_ring_analysis`（缺 2/DrugSDA-Tool, 31/SciToolAgent-Chem）
- `antibody_drug_development`（缺 29/SciToolAgent-Bio）
- `antibody_target_analysis`（缺 1/VenusFactory, 29/SciToolAgent-Bio）
- `binding_site_characterization`（缺 2/DrugSDA-Tool, 3/DrugSDA-Model）
- `bioassay_analysis`（缺 2/DrugSDA-Tool）
- `cas_compound_lookup`（缺 30/SciToolAgent-Mat）
- `chemical_patent_analysis`（缺 1/VenusFactory）
- `chemical_safety_assessment`（缺 3/DrugSDA-Model）
- `chemical_structure_comparison`（缺 2/DrugSDA-Tool, 31/SciToolAgent-Chem）
- `code_execution_analysis`（缺 1/VenusFactory）
- `compound_database_crossref`（缺 30/SciToolAgent-Mat）
- `compound_to_drug_pipeline`（缺 2/DrugSDA-Tool, 31/SciToolAgent-Chem）
- `disease_compound_pipeline`（缺 2/DrugSDA-Tool, 3/DrugSDA-Model）
- `disease_protein_profiling`（缺 1/VenusFactory）
- `drug_target_structure`（缺 2/DrugSDA-Tool, 3/DrugSDA-Model）
- `enzyme_engineering`（缺 1/VenusFactory, 3/DrugSDA-Model）
- `functional_group_profiling`（缺 31/SciToolAgent-Chem）
- `gene_expression_atlas`（缺 1/VenusFactory）
- `gene_therapy_target`（缺 1/VenusFactory）
- `gene_to_drug_pipeline`（缺 2/DrugSDA-Tool, 3/DrugSDA-Model）
- `interproscan_pipeline`（缺 1/VenusFactory, 17/BioInfo-Tools）
- `lead_compound_optimization`（缺 2/DrugSDA-Tool, 3/DrugSDA-Model）
- `molecular_fingerprint_analysis`（缺 2/DrugSDA-Tool）
- `mutation_impact_analysis`（缺 1/VenusFactory, 3/DrugSDA-Model）
- `natural_product_analysis`（缺 31/SciToolAgent-Chem）
- `pandemic_preparedness`（缺 1/VenusFactory）
- `polymer_property_analysis`（缺 30/SciToolAgent-Mat）
- `protein_classification_analysis`（缺 1/VenusFactory）
- `protein_database_crossref`（缺 2/DrugSDA-Tool）
- `protein_drug_interaction`（缺 2/DrugSDA-Tool, 3/DrugSDA-Model, 29/SciToolAgent-Bio）
- `protein_function_annotation`（缺 1/VenusFactory）
- `protein_property_comparison`（缺 2/DrugSDA-Tool）
- `protein_similarity_search`（缺 1/VenusFactory）
- `smiles_comprehensive_analysis`（缺 2/DrugSDA-Tool, 3/DrugSDA-Model）
- `structural_homology_modeling`（缺 2/DrugSDA-Tool, 3/DrugSDA-Model）
- `structural_pharmacogenomics`（缺 3/DrugSDA-Model）
- `substructure_activity_search`（缺 2/DrugSDA-Tool）
- `synthetic_biology_design`（缺 2/DrugSDA-Tool, 3/DrugSDA-Model, 29/SciToolAgent-Bio）
- `toxicity_assessment`（缺 3/DrugSDA-Model）
- `virtual_screening`（缺 2/DrugSDA-Tool, 3/DrugSDA-Model）
- `virus_genomics`（缺 1/VenusFactory）
- `web_literature_mining`（缺 1/VenusFactory）

### 3.3 全部依赖不可用 —— 49 个

当前无法使用，镜像里已在这些 skill 顶部插入提示，指明是哪个端点不可用，并引导改用本地库。


- `admet_druglikeness_report`（2/DrugSDA-Tool, 3/DrugSDA-Model）
- `alphafold_structure_pipeline`（1/VenusFactory, 2/DrugSDA-Tool, 3/DrugSDA-Model）
- `blast_protein_analysis`（1/VenusFactory, 2/DrugSDA-Tool, 3/DrugSDA-Model, 17/BioInfo-Tools）
- `boltz2-binding-affinity`（3/DrugSDA-Model）
- `chemical_property_profiling`（2/DrugSDA-Tool）
- `combinatorial_chemistry`（2/DrugSDA-Tool, 3/DrugSDA-Model）
- `compound-name-retrieval`（2/DrugSDA-Tool）
- `comprehensive-protein-analysis`（17/BioInfo-Tools）
- `disease-reversal-prediction`（2/DrugSDA-Tool, 3/DrugSDA-Model）
- `dna-rna-sequence-analysis`（29/SciToolAgent-Bio）
- `drug-screening-docking`（2/DrugSDA-Tool, 3/DrugSDA-Model）
- `drugsda-admet`（2/DrugSDA-Tool）
- `drugsda-compound-retrieve`（2/DrugSDA-Tool）
- `drugsda-data-valid`（2/DrugSDA-Tool）
- `drugsda-denovo-sampling`（2/DrugSDA-Tool）
- `drugsda-dleps`（2/DrugSDA-Tool）
- `drugsda-drug-likeness`（2/DrugSDA-Tool）
- `drugsda-esmfold`（2/DrugSDA-Tool）
- `drugsda-file-transfer`（2/DrugSDA-Tool）
- `drugsda-linker-sampling`（2/DrugSDA-Tool）
- `drugsda-mol-properties`（2/DrugSDA-Tool）
- `drugsda-mol-similarity`（2/DrugSDA-Tool）
- `drugsda-mol2mol-sampling`（2/DrugSDA-Tool）
- `drugsda-p2rank`（2/DrugSDA-Tool）
- `drugsda-peptide-sampling`（2/DrugSDA-Tool）
- `drugsda-prosst`（2/DrugSDA-Tool）
- `drugsda-rgroup-sampling`（2/DrugSDA-Tool）
- `drugsda-target-retrieve`（2/DrugSDA-Tool）
- `enzyme_inhibitor_design`（2/DrugSDA-Tool, 3/DrugSDA-Model）
- `full_protein_analysis`（2/DrugSDA-Tool, 3/DrugSDA-Model, 17/BioInfo-Tools, 29/SciToolAgent-Bio）
- `interproscan-domain-analysis`（17/BioInfo-Tools）
- `molecular-descriptors-calculation`（31/SciToolAgent-Chem）
- `molecular-format-conversion`（31/SciToolAgent-Chem）
- `molecular-properties-calculation`（31/SciToolAgent-Chem）
- `molecular-property-profiling`（2/DrugSDA-Tool）
- `molecular-similarity-search`（2/DrugSDA-Tool）
- `molecular_docking_pipeline`（2/DrugSDA-Tool, 3/DrugSDA-Model）
- `molecular_visualization_suite`（2/DrugSDA-Tool）
- `peptide-properties-calculation`（29/SciToolAgent-Bio）
- `protein-blast-search`（17/BioInfo-Tools）
- `protein-properties-calculation`（29/SciToolAgent-Bio）
- `protein_complex_analysis`（2/DrugSDA-Tool）
- `protein_engineering`（1/VenusFactory, 2/DrugSDA-Tool）
- `protein_quality_assessment`（2/DrugSDA-Tool）
- `protein_solubility_optimization`（1/VenusFactory, 2/DrugSDA-Tool, 29/SciToolAgent-Bio）
- `protein_structure_analysis`（2/DrugSDA-Tool）
- `pubmed-article-search`（36/ToolUniverse）
- `seismic-waveform-processing`（33/SeisOBS-Tool）
- `smiles-to-cas-conversion`（30/SciToolAgent-Mat）
