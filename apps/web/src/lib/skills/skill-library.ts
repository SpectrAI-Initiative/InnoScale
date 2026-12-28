/**
 * 技能库的两级分类：科研技能（按学科） / 通用技能（跨领域工具）。
 *
 * 技能表里没有分类字段，所以这里按 slug/名称做规则匹配；slug 优先，
 * 避免描述里偶然出现的词把技能分错类。规则只用于展示与筛选，
 * 不影响技能的注册、检索和调用。
 */

export type SkillGroupId = "research" | "general";

export interface SkillCategory {
  id: string;
  label: string;
}

export interface SkillGroup {
  id: SkillGroupId;
  label: string;
  hint: string;
  categories: SkillCategory[];
}

export const SKILL_GROUPS: SkillGroup[] = [
  {
    id: "research",
    label: "科研技能",
    hint: "按学科组织的专业方法与数据库技能",
    categories: [
      { id: "all", label: "全部科研技能" },
      { id: "methods", label: "通用科研方法" },
      { id: "medicine", label: "医学与临床研究" },
      { id: "pharmacy", label: "药学与药物" },
      { id: "biology", label: "生命科学" },
      { id: "chemistry", label: "化学与材料" },
      { id: "physics", label: "物理与工程" },
      { id: "computer", label: "计算机与数据科学" },
      { id: "math", label: "数学与统计" },
      { id: "earth", label: "地球与环境" },
      { id: "social", label: "社会科学与经济" },
      { id: "humanities", label: "人文学科" },
      { id: "research-other", label: "其他科研" },
    ],
  },
  {
    id: "general",
    label: "通用技能",
    hint: "不限学科的文档、编程与效率工具",
    categories: [
      { id: "all", label: "全部通用技能" },
      { id: "docs", label: "文档与演示" },
      { id: "dev", label: "编程与工具" },
      { id: "general-other", label: "其他通用" },
    ],
  },
];

export const ALL_SKILL_CATEGORIES = SKILL_GROUPS.flatMap((group) =>
  group.categories.map((category) => ({ ...category, group: group.id }))
);

export interface LibrarySkill {
  slug: string;
  name: string;
  description: string | null;
}

export interface SkillPlacement {
  group: SkillGroupId;
  category: string;
}

/** 少量无法靠关键词稳定判断的技能，直接指定类目。 */
const MANUAL_PLACEMENT: Record<string, SkillPlacement> = {
  "scholar-ppt-cn": { group: "general", category: "docs" },
  "skill-creator": { group: "general", category: "dev" },
  "openspec-propose": { group: "general", category: "dev" },
  "openspec-explore": { group: "general", category: "dev" },
  "openspec-archive-change": { group: "general", category: "dev" },
  "openspec-apply-change": { group: "general", category: "dev" },
  "text2cad": { group: "general", category: "dev" },
  "code-execution-analysis": { group: "general", category: "dev" },
  "structural-homology-modeling": { group: "research", category: "biology" },
  "go-term-analysis": { group: "research", category: "biology" },
  "biomedical-web-search": { group: "research", category: "methods" },
  "mobility-analysis": { group: "research", category: "methods" },
  "statistical-error-analysis": { group: "research", category: "math" },
  "measurement-error-analysis": { group: "research", category: "math" },
  "geometry-trigonometry": { group: "research", category: "math" },
  "geometric-volume-calculation": { group: "research", category: "math" },
  "material-density-volume-calculation": { group: "research", category: "chemistry" },
  "chemical-mass-percent-calculation": { group: "research", category: "chemistry" },
};

/** 顺序即优先级：越靠前越具体。 */
const RESEARCH_RULES: Array<[string, RegExp]> = [
  ["methods", /researcher|paper|literature|pubmed|arxiv|meta-analysis|citation|protocol|experiment|ideation|daily-paper|rigor|ambiguity|replan|dispatch|context-audit|figure|plot|reference|writing|humanizer|review/],
  ["medicine", /clinical|disease|patient|oncolog|cancer|tumou?r|diagnos|phenotype|hpo|rare-disease|precision-oncology|personalized-medicine|biomarker|mouse-model|cell-line|tissue|tcga|infectious|pandemic|one-health|genetic-counseling|pediatric|therapy|assay|medical|health/],
  ["pharmacy", /drug|drugsda|pharma|toxic|admet|docking|ligand|screening|chembl|polypharm|safety|binding-affinity|binding-site|enzyme-inhibitor|lead-compound|compound-to-drug|gene-to-drug|variant-drug|atc-drug|regulatory|pharmacokinetic|metabolism/],
  ["biology", /gene|genom|variant|protein|uniprot|enzyme|antibod|interpro|pdb|peptide|alphafold|proteom|ppi|dna|rna|sequenc|virus|viral|ncbi|gwas|crispr|transcript|omics|blast|phylogen|snp|chromosome|epigen|microbiome|metabolom|multiomics|synthetic-biology|mutation|biosample|organism|affinity-maturation|alanine-scanning|structural-homology/],
  ["chemistry", /chemical|molecul|smiles|compound|pubchem|reaction|retrosynth|polymer|material|crystal|functional-group|natural-product|cas-|aliphatic-ring|combinatorial|structure/],
  ["earth", /wind|seawater|ocean|climate|atmospher|weather|seismic|geolog|solar|nuclear|thermal|energy|buoyancy/],
  ["physics", /optic|electromagnet|electrical|circuit|capacitance|physics|nanoscale|unit-conversion|length-measurement|volume-calculation|conversion/],
  ["computer", /code|data|signal|comput|machine-learning|algorithm/],
  ["math", /statistic|mathematic|geometry|trigonometry|calculat|probability/],
  ["social", /social|economic|market|survey|policy/],
  ["humanities", /humanities|history|philosophy|literature-review/],
];

const GENERAL_RULES: Array<[string, RegExp]> = [
  ["docs", /ppt|slide|presentation|幻灯片|演示|文档|office|word|excel/],
  ["dev", /skill-creator|openspec|code|developer|programming|^script[-_]|cad/],
];

export function classifySkill(skill: LibrarySkill): SkillPlacement {
  const slug = (skill.slug || "").toLowerCase();
  if (Object.hasOwn(MANUAL_PLACEMENT, slug)) return MANUAL_PLACEMENT[slug];

  for (const [category, pattern] of GENERAL_RULES) {
    if (pattern.test(slug)) return { group: "general", category };
  }
  for (const [category, pattern] of RESEARCH_RULES) {
    if (pattern.test(slug)) return { group: "research", category };
  }

  // 兜底再看名称与简介，避免中文技能名（如「科研绘图」）漏进其他类。
  const text = `${skill.name || ""} ${skill.description || ""}`.toLowerCase();
  for (const [category, pattern] of RESEARCH_RULES) {
    if (pattern.test(text)) return { group: "research", category };
  }
  return { group: "research", category: "research-other" };
}

export function getGroupLabel(id: SkillGroupId): string {
  return SKILL_GROUPS.find((group) => group.id === id)?.label ?? "科研技能";
}

export function getCategoryLabel(placement: SkillPlacement): string {
  const group = SKILL_GROUPS.find((item) => item.id === placement.group);
  return group?.categories.find((category) => category.id === placement.category)?.label ?? "其他";
}
