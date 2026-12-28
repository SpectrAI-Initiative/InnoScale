"use client";

import { FormEvent, useEffect, useRef, useState } from "react";
import { useTranslations } from "@/i18n";
import {
  Loader2, Search as SearchIcon, FileText, X, ExternalLink, Sparkles,
  BookOpen, MessageSquareText, Download, Maximize2, ChevronsUpDown, Plus,
} from "lucide-react";
import { SEARCHABLE_ARTICLE_SOURCES, type Article, type SearchResult } from "@/lib/article-search/types";
import { useStorageScope, scopeKey } from "@/lib/hooks/use-storage-scope";

type LoadState = "idle" | "loading" | "error" | "ready";
type SummaryState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "done"; text: string; basis?: "full" | "abstract" }
  | { status: "error"; message: string; fallback: string };
type Insight = { heading: string; text?: string; bullets?: string[] };
type GenTurn = { stageId?: string; roleId?: string; content?: string; error?: boolean; streaming?: boolean };
type GenState = { status: "idle" | "loading" | "done" | "error"; turns: GenTurn[]; error?: string; source?: "real" | "demo"; /** 服务端生成任务 id：断连/刷新后凭它轮询缓存恢复，不重跑 LLM */ jobId?: string };
/* 单篇总结按文献独立保存，避免对 ABC 总结时覆盖对 A 的总结。 */
type SingleSummaryEntry = { summary: SummaryState; expanded: boolean };

/* 阶段名对齐 AutoResearchClaw 的构思/辩论产物：假设 → 可行性 → 实验设计 → 审阅 → 汇总。 */
const GEN_STAGE_LABELS: Record<string, string> = {
  hypothesis_generation: "假设生成",
  feasibility_review: "可行性评估",
  experiment_design: "实验设计",
  review: "交叉审阅",
  final_report: "结论汇总",
  agenda: "讨论议程",
  evidence_summary: "证据梳理",
  critique: "批判性意见",
  reproducibility_check: "可复现性检查",
  convergence: "共识收敛",
};

const genStageLabel = (id?: string) =>
  id ? (GEN_STAGE_LABELS[id] ?? id.replace(/_/g, " ")) : "分析结论";

/* 从 localStorage 恢复生成结果。切页/刷新后流式连接无法续接，但绝不丢掉已产出的内容，
   也绝不自动重跑——自动重跑会清空已有结果并重复扣算力。有正文就按已完成展示已有部分；
   完全没有正文则回到 idle，由用户主动决定是否“重新分析”。 */
function normalizeGenState(raw: GenState): GenState {
  if (raw?.status === "loading") {
    const turns = Array.isArray(raw.turns)
      ? raw.turns.map((turn) => ({ ...turn, streaming: false }))
      : [];
    // 有 jobId 且服务端可能仍在生成：保留 loading + jobId，交给轮询恢复；
    // 若已有正文则先展示已产出部分（此时 history 仍在后台继续写缓存）。
    if (raw.jobId) return { ...raw, turns };
    return turns.length > 0
      ? { ...raw, status: "done", turns }
      : { status: "idle", turns: [] };
  }
  if (raw?.status === "done" || raw?.status === "error") return raw;
  return { status: "idle", turns: [] };
}

/* 从 NDJSON 事件数组重建 turns —— 实时流与断连后轮询恢复共用同一套解析，
   保证"边看边生成"和"切页回来恢复"渲染完全一致。 */
type GenWireEvent = GenTurn & {
  type?: string;
  source?: "real" | "demo";
  text?: string;
  message?: string;
};
function rebuildGenEvents(events: GenWireEvent[]): { turns: GenTurn[]; source: "real" | "demo" | undefined } {
  const turns: GenTurn[] = [];
  let source: "real" | "demo" | undefined;
  for (const parsed of events) {
    if (parsed.type === "paper_pages" || parsed.type === "billing_usage" || parsed.type === "gen_error") continue;
    if (parsed.type === "source") { source = parsed.source; continue; }
    if (parsed.type === "gen_stage_start") {
      const fresh: GenTurn = { stageId: parsed.stageId, roleId: parsed.roleId, content: "", streaming: true };
      const last = turns[turns.length - 1];
      if (last?.streaming && last.stageId === fresh.stageId) turns[turns.length - 1] = fresh;
      else turns.push(fresh);
      continue;
    }
    if (parsed.type === "gen_delta") {
      if (turns.length === 0) turns.push({ content: "", streaming: true });
      const last = turns[turns.length - 1];
      turns[turns.length - 1] = { ...last, content: `${last.content ?? ""}${parsed.text ?? ""}`, streaming: true };
      continue;
    }
    const finalTurn: GenTurn = {
      stageId: parsed.stageId,
      roleId: parsed.roleId,
      content: parsed.content,
      error: parsed.error,
    };
    const last = turns[turns.length - 1];
    if (last?.streaming && last.stageId === finalTurn.stageId) turns[turns.length - 1] = finalTurn;
    else turns.push(finalTurn);
  }
  return { turns, source };
}

/* 把模型返回的「字段：内容」行渲染成结构化字段，而不是一整块纯文本。 */
function renderGenContent(text = "", streaming = false) {
  const lines = text.split("\n");
  return lines.map((line, i) => {
    const clean = formatGenText(line);
    if (!clean) return null;
    const caret = streaming && i === lines.length - 1 ? <span className="ps-gen-caret" aria-label="生成中" /> : null;
    const match = clean.match(/^([^：:]{2,14})[：:]\s*(.+)$/);
    if (match && !clean.startsWith("•")) {
      return <div className="ps-gen-field" key={i}><b>{match[1]}</b>{match[2]}{caret}</div>;
    }
    return <div className="ps-gen-text" key={i}>{clean}{caret}</div>;
  });
}
/* 后端若在 Article 上补充结构化解读字段，这里会自动展示；没有则不渲染，不虚构内容。 */
type LibraryArticle = Article & { aiInsights?: Insight[]; datePrecision?: string };

/** 展示发表日期：年份精度的来源（如 Semantic Scholar）只显示年份，避免假 01-01 误导 */
function formatPublishedDate(article: LibraryArticle): string {
  const raw = article.publishedDate || "";
  if (!raw) return "—";
  if (article.datePrecision === "year") return raw.slice(0, 4);
  return raw.slice(0, 10);
}

/* 文献库搜索会话本地持久化：刷新后保留上次的检索结果与检索条件 */
const LIBRARY_SEARCH_STORAGE_KEY = "innoscale:library-search-v2";
type PersistedLibrarySearch = {
  mode: "kw" | "title";
  query: string;
  /** legacy field kept so older cached payloads still parse */
  nlQuery?: string;
  activeTags: string[];
  sources: string[];
  dateFrom: string;
  dateTo: string;
  state: LoadState;
  articles: LibraryArticle[];
  error: string;
  /** 多篇总结：只对当前检索结果的勾选集合生效 */
  multiSummary: SummaryState;
  multiSummaryExpanded: boolean;
  /** 单篇总结：key 为 source-id，A 与 ABC 的总结互不覆盖 */
  singleSummaries: Record<string, SingleSummaryEntry>;
  selected: string[];
  /** 旧版单总结字段，仅用于迁移历史缓存 */
  summary?: SummaryState;
  summaryExpanded?: boolean;
  summaryScope?: SummaryScope;
  summaryArticleKey?: string | null;
  /** 右栏详情：openId 存文献 key（source-id），切换文献后生成结果必须各归各。 */
  openId: string | null;
  tab: "abstract" | "idea" | "talk";
  /** 研究构思 / 讨论按文献 key 独立缓存，严禁把 A 的结果显示在 B 下。 */
  ideaStates: Record<string, GenState>;
  talkStates: Record<string, GenState>;
  ideaSeeds: Record<string, string>;
  talkSeeds: Record<string, string>;
  /** legacy：旧版单份字段，仅用于把历史缓存迁移到当时打开的那篇文献。 */
  ideaSeed?: string;
  talkSeed?: string;
  ideaState?: GenState;
  talkState?: GenState;
};
type SummaryScope = "multi" | "single";
/* 旧版独立总结缓存，升级时顺手清掉，避免与结果脱节的总结复活 */
const LEGACY_LIBRARY_SUMMARY_STORAGE_KEY = "innoscale:library-summary-v1";

/* 标签栏初始为空：由用户自己输入并点 + 添加，不再预置示例词。 */
const QUICK_TAGS: string[] = [];
/* 来源显示名对齐参考 demo：内部仍用 slug 调 API */
const SOURCE_LABELS: Record<string, string> = {
  arxiv: "arXiv",
  huggingface: "HuggingFace",
  "semantic-scholar": "Semantic Scholar",
  biorxiv: "bioRxiv",
  pubmed: "PubMed",
  pubchem: "PubChem",
};

/* 模型返回的是 markdown：面板按纯文本展示，所以去掉标题井号、加粗记号与
   水平分隔线，把列表项换成项目符号，并压掉多余空行。 */
const formatGenText = (text = "") =>
  text
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/\*\*/g, "")
    .replace(/^\s*-{3,}\s*$/gm, "")
    .replace(/^[-*]\s+/gm, "• ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

/* 总结正文保留 Markdown 加粗，由渲染层转成真正的粗体。 */
const formatSummaryText = (text = "") =>
  text
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^\s*-{3,}\s*$/gm, "")
    .replace(/^[-*]\s+/gm, "• ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

/* 模型没主动加粗时，用关键词/数字兜底标出重点，避免总结是一大片平铺文字。 */
const KEY_POINT_RE =
  /(关键结论|核心贡献|主要发现|重要发现|核心创新|研究方法|实验设置|结果表明|主要结果|本研究|首次|显著|提升至?|达到|优于|关键局限|主要局限|局限性|\d+(?:\.\d+)?\s*(?:%|倍|mAh\/g|次|圈))/g;
function markKeyPoints(text: string): string {
  if (/\*\*[^*\n]+\*\*/.test(text)) return text; // 模型已标记，尊重模型判断
  return text
    .split("\n")
    .map((line) => {
      if (!line.trim() || line.length < 8) return line;
      let used = 0;
      return line.replace(KEY_POINT_RE, (match) => {
        if (used >= 2) return match;
        used += 1;
        return `**${match}**`;
      });
    })
    .join("\n");
}

function renderSummaryText(text: string) {
  return text.split("\n").map((line, i) => {
    const parts = line.split(/(\*\*[^*]+\*\*)/g).filter(Boolean);
    return (
      <div className="ps-summary-line" key={i}>
        {parts.map((part, j) =>
          part.startsWith("**") && part.endsWith("**") ? (
            <strong key={j}>{part.slice(2, -2)}</strong>
          ) : (
            <span key={j}>{part}</span>
          ),
        )}
      </div>
    );
  });
}

/* 标题模式严格过滤：
   后端多源聚合是 OR 语义，搜整句标题会返回大量只沾一两个词的文献。
   这里要求标题必须包含查询里的全部实词（忽略常见英文虚词），
   才保留，确保"标题搜索"只显示真正匹配的文献。 */
const TITLE_STOP_WORDS = new Set([
  "a", "an", "the", "of", "in", "on", "for", "and", "or", "to", "with",
  "by", "from", "at", "as", "is", "are", "was", "were", "be", "been",
  "into", "via", "using", "towards", "toward", "effects", "effect",
]);
function significantWords(text: string): string[] {
  return Array.from(new Set(
    text
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((w) => w.length > 1 && !TITLE_STOP_WORDS.has(w))
      .map((w) => (w.endsWith("s") && w.length > 3 ? w.slice(0, -1) : w)),
  ));
}
function filterArticlesByTitle(articles: LibraryArticle[], queryText: string): LibraryArticle[] {
  const words = significantWords(queryText);
  if (words.length === 0) return articles;
  // 标题模式不能把有结果过滤成 0 篇：改为「命中任一实词即保留」，
  // 并按命中实词数从多到少排序，命中最多（通常最相关）的排前面。
  const scored = articles
    .map((article) => {
      const titleWords = new Set(significantWords(article.title ?? ""));
      const hits = words.filter((w) => titleWords.has(w) || titleWords.has(`${w}s`)).length;
      return { article, hits };
    })
    .filter((x) => x.hits > 0)
    .sort((a, b) => b.hits - a.hits);
  return scored.map((x) => x.article);
}

function SearchProgress({ sources }: { sources: string[] }) {
  const t = useTranslations("shell");
  const [elapsed, setElapsed] = useState(0);
  const [active, setActive] = useState(0);
  useEffect(() => {
    const started = Date.now();
    const timer = window.setInterval(() => {
      setElapsed(Math.floor((Date.now() - started) / 1000));
      setActive((c) => (sources.length === 0 ? 0 : (c + 1) % sources.length));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [sources]);
  const source = sources[active] ?? sources[0];
  // 分段提示：随时间推进逐步安抚用户，明确"仍在进行、不会卡死"。
  const phase =
    elapsed < 8 ? t("searchPhase1")
      : elapsed < 25 ? t("searchPhase2")
        : t("searchPhase3");
  return (
    <div role="status" aria-live="polite" className="ps-progress">
      <Loader2 className="ps-spin-lg" />
      <p className="ps-progress-t">{t("searching")}</p>
      <p className="ps-progress-s">{phase}</p>
      <p className="ps-progress-elapsed">{t("searchWait", { seconds: elapsed })}</p>
      {source && <p className="ps-progress-src">{t("searchSource", { source })}</p>}
      <div className="ps-progress-bar"><i /></div>
    </div>
  );
}

/* 总结面板：主区（多选）与右栏（单篇）共用同一套结构，右栏额外显示过程。 */
function SummaryPanel({
  summary,
  expanded,
  side = false,
  onToggle,
  onDownload,
  onClose,
  onRetry,
}: {
  summary: SummaryState;
  expanded: boolean;
  side?: boolean;
  onToggle: () => void;
  onDownload: () => void;
  onClose: () => void;
  onRetry: () => void;
}) {
  const processSteps = ["读取文献", "归纳要点", "生成总结"];
  return (
    <div className={`ps-summary-panel ps-summary-${summary.status}${expanded ? " ps-summary-expanded" : ""}${side ? " ps-summary-side" : ""}`}>
      <div className="ps-summary-hd">
        <span className="ps-summary-ttl">
          {summary.status === "loading"
            ? (side ? "正在总结这篇文章，请稍候" : "正在总结所选文献，请稍候")
            : summary.status === "error" ? "总结未完成" : "AI 总结"}
        </span>
        <div className="ps-summary-acts">
          {summary.status === "done" && (
            <button type="button" className="ps-summary-toggle" title="下载总结为 Markdown" aria-label="下载总结" onClick={onDownload}>
              <Download />下载
            </button>
          )}
          <button type="button" className="ps-summary-toggle" aria-expanded={expanded} onClick={onToggle}>
            <ChevronsUpDown />{expanded ? "收起" : "展开"}
          </button>
          <button type="button" className="ps-summary-close" aria-label="关闭总结" onClick={onClose}><X /></button>
        </div>
      </div>
      {/* 主区多篇总结与右栏单篇总结共用同一套「过程 → 正文」结构 */}
      <div className="ps-summary-steps" aria-label="总结过程">
        {processSteps.map((step, i) => (
          <span
            key={step}
            className={
              summary.status === "done"
                ? "on"
                : summary.status === "loading" && i === 0
                  ? "on"
                  : summary.status === "loading" && i === 1
                    ? "active"
                    : ""
            }
          >
            {step}
          </span>
        ))}
      </div>
      {summary.status === "done" && (
        <div className="ps-summary-text">
          {summary.basis && (
            <div className="ps-summary-basis">
              {summary.basis === "full" ? "基于论文全文生成" : "全文不可得，基于摘要生成"}
            </div>
          )}
          {renderSummaryText(summary.text)}
        </div>
      )}
      {/* loading 阶段只保留上方步骤条，不再重复放一句占位文案，避免多余留白。 */}
      {summary.status === "error" && (
        <>
          <p className="ps-summary-err">{summary.message}</p>
          {summary.fallback && (
            <div className="ps-summary-fallback">
              <b>本地摘录（非 AI 生成）：</b>
              <pre>{summary.fallback}</pre>
            </div>
          )}
          <button type="button" className="ps-summary-retry" data-track-id="library.summary.generate" data-track-zone="library" onClick={onRetry}>重试</button>
        </>
      )}
    </div>
  );
}

/* 搜索前的空状态：只保留插画与一句引导标题。 */
function SearchIdleState({ mode }: { mode: "kw" | "title" }) {
  const isKw = mode === "kw";
  return (
    <div className="ps-idle">
      <div className="ps-idle-art" aria-hidden="true">
        <span className="ps-idle-glow" />
        <span className="ps-idle-disc"><BookOpen /></span>
        <span className="ps-idle-badge"><SearchIcon /></span>
      </div>
      <h3 className="ps-idle-title">{isKw ? "发现与你研究相关的文献" : "从标题开始，找到那篇论文"}</h3>
    </div>
  );
}

export function LibraryView({ active = true }: { active?: boolean }) {
  const t = useTranslations("shell");
  const { scope: storageScope, ready: scopeReady } = useStorageScope();
  const scopePrefix = storageScope ?? "anonymous";
  const searchKey = scopeKey(scopePrefix, LIBRARY_SEARCH_STORAGE_KEY);
  const [mode, setMode] = useState<"kw" | "title">("title");
  const [query, setQuery] = useState("");
  const [activeTags, setActiveTags] = useState<string[]>([]);
  // 2026-12-17：huggingface / biorxiv 容器内实测可达（1.8s / 4.8s，200），
  // 已恢复为默认可搜源；pubchem 是化合物库、关键词检索返回 404/0 篇，仍不进入搜索入口。
  const [sources, setSources] = useState<string[]>([...SEARCHABLE_ARTICLE_SOURCES]);
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [state, setState] = useState<LoadState>("idle");
  const [articles, setArticles] = useState<LibraryArticle[]>([]);
  const [error, setError] = useState("");
  const [sourceErrors, setSourceErrors] = useState<Record<string, string>>({});
  const [selected, setSelected] = useState<string[]>([]);
  const [openId, setOpenId] = useState<string | null>(null);
  const [tab, setTab] = useState<"abstract" | "idea" | "talk">("abstract");
  const [multiSummary, setMultiSummary] = useState<SummaryState>({ status: "idle" });
  const [multiSummaryExpanded, setMultiSummaryExpanded] = useState(false);
  const [singleSummaries, setSingleSummaries] = useState<Record<string, SingleSummaryEntry>>({});
  /* 构思/讨论按文献 key 独立保存：切换文献只换 openId，绝不复用上一篇的结果。 */
  const [ideaStates, setIdeaStates] = useState<Record<string, GenState>>({});
  const [talkStates, setTalkStates] = useState<Record<string, GenState>>({});
  const [ideaSeeds, setIdeaSeeds] = useState<Record<string, string>>({});
  const [talkSeeds, setTalkSeeds] = useState<Record<string, string>>({});
  /* 研究构思/讨论按「文献 key + 类型」独立持有 AbortController：
     切到别的文献绝不 abort 上一篇的任务，A 会在后台继续跑完并写回 A 自己的状态。 */
  const genAbortsRef = useRef<Map<string, AbortController>>(new Map());
  /* 每个生成任务的服务端 jobId：断连/切页/刷新后凭它从 gen-state 拉回缓存继续渲染。 */
  const genJobIdsRef = useRef<Map<string, string>>(new Map());
  /* hydrate 时发现的"进行中且有 jobId"任务，等 runGeneration 就绪后统一挂上轮询恢复。 */
  const pendingResumeRef = useRef<Array<{ kind: "idea" | "talk"; key: string; article: LibraryArticle; jobId: string }>>([]);
  const genJobKey = (kind: "idea" | "talk", key: string) => `${kind}:${key}`;
  const searchAbortRef = useRef<AbortController | null>(null);
  const searchTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const searchTimedOutRef = useRef(false);
  const [hydrated, setHydrated] = useState(false);
  const resumeSummaryRef = useRef<{ multi: boolean; singleKeys: string[] }>({ multi: false, singleKeys: [] });
  const runSummaryRef = useRef<(article?: LibraryArticle) => void>(() => {});

  // 首帧从当前账号的 localStorage 恢复检索结果与条件；账号变化时重置为空，
  // 防止 A 账号的文献记录出现在 B 账号。loading 中途刷新回退为 idle/ready，避免永久转圈。
  useEffect(() => {
    if (!scopeReady) return;
    setHydrated(false);
    // 先重置为初始态，避免新账号残留旧账号的条件/结果/选中项
    setMode("title");
    setQuery("");
    setActiveTags([]);
    setSources([...SEARCHABLE_ARTICLE_SOURCES]);
    setDateFrom("");
    setDateTo("");
    setArticles([]);
    setState("idle");
    setError("");
    setSelected([]);
    setOpenId(null);
    setTab("abstract");
    setIdeaStates({});
    setTalkStates({});
    setIdeaSeeds({});
    setTalkSeeds({});
    setMultiSummary({ status: "idle" });
    setMultiSummaryExpanded(false);
    setSingleSummaries({});
    resumeSummaryRef.current = { multi: false, singleKeys: [] };
    try {
      const raw = window.localStorage.getItem(searchKey);
      if (raw) {
        const saved = JSON.parse(raw) as Partial<PersistedLibrarySearch>;
        if (saved.mode === "kw" || saved.mode === "title") setMode(saved.mode);
        if (typeof saved.query === "string") setQuery(saved.query);
        if (Array.isArray(saved.activeTags)) setActiveTags(saved.activeTags);
        if (Array.isArray(saved.sources) && saved.sources.length > 0) setSources(saved.sources);
        if (typeof saved.dateFrom === "string") setDateFrom(saved.dateFrom);
        if (typeof saved.dateTo === "string") setDateTo(saved.dateTo);
        if (Array.isArray(saved.articles)) {
          setArticles(saved.articles);
          setState(saved.state === "loading" ? (saved.articles.length > 0 ? "ready" : "idle") : (saved.state ?? "idle"));
        }
        if (typeof saved.error === "string") setError(saved.error);
        // 总结跟随结果一起恢复：没有结果就不恢复任何总结，避免"总结悬空"。
        if (Array.isArray(saved.articles) && saved.articles.length > 0) {
          if (Array.isArray(saved.selected)) setSelected(saved.selected);
          // 多篇总结：请求随组件卸载中断时挂载后自动重跑。
          if (saved.multiSummary && typeof saved.multiSummary === "object") {
            if (saved.multiSummary.status === "loading") {
              resumeSummaryRef.current.multi = true;
              setMultiSummary({ status: "loading" });
            } else {
              setMultiSummary(saved.multiSummary);
            }
            if (typeof saved.multiSummaryExpanded === "boolean") setMultiSummaryExpanded(saved.multiSummaryExpanded);
          } else if (saved.summary && saved.summaryScope !== "single") {
            setMultiSummary(saved.summary);
            if (typeof saved.summaryExpanded === "boolean") setMultiSummaryExpanded(saved.summaryExpanded);
          }
          // 单篇总结按文献 key 分别恢复；legacy 单总结迁移到对应文献。
          if (saved.singleSummaries && typeof saved.singleSummaries === "object") {
            const restored: Record<string, SingleSummaryEntry> = {};
            for (const [key, entry] of Object.entries(saved.singleSummaries)) {
              if (!entry?.summary || typeof entry.summary !== "object") continue;
              if (entry.summary.status === "loading") {
                resumeSummaryRef.current.singleKeys.push(key);
                restored[key] = { summary: { status: "loading" }, expanded: !!entry.expanded };
              } else {
                restored[key] = { summary: entry.summary, expanded: !!entry.expanded };
              }
            }
            setSingleSummaries(restored);
          } else if (saved.summary && saved.summaryScope === "single" && saved.summaryArticleKey) {
            const key = saved.summaryArticleKey;
            if (saved.summary.status === "loading") {
              resumeSummaryRef.current.singleKeys.push(key);
              setSingleSummaries({ [key]: { summary: { status: "loading" }, expanded: !!saved.summaryExpanded } });
            } else {
              setSingleSummaries({ [key]: { summary: saved.summary, expanded: !!saved.summaryExpanded } });
            }
          }
        }
        // 右栏详情：openId 现在存文献 key（source-id）；旧缓存存的是裸 id，迁移成 key。
        const restoredArticles: LibraryArticle[] = Array.isArray(saved.articles) ? saved.articles : [];
        const toKeyById = (id: string | null) => {
          if (!id) return null;
          const found = restoredArticles.find((a) => a.id === id || `${a.source}-${a.id}` === id);
          return found ? `${found.source}-${found.id}` : null;
        };
        const restoredOpenKey = toKeyById(saved.openId ?? null);
        setOpenId(restoredOpenKey);
        if (saved.tab === "abstract" || saved.tab === "idea" || saved.tab === "talk") setTab(saved.tab);

        // 新版：按文献 key 独立恢复构思/讨论；忽略不属于当前检索结果的孤儿 key。
        const validKeys = new Set(restoredArticles.map((a) => `${a.source}-${a.id}`));
        const restoreGenMap = (raw: Record<string, GenState> | undefined, kind: "idea" | "talk") => {
          const out: Record<string, GenState> = {};
          if (raw && typeof raw === "object") {
            for (const [key, value] of Object.entries(raw)) {
              if (validKeys.has(key) && value && typeof value === "object" && Array.isArray(value.turns)) {
                // 恢复已有内容（loading 且有正文会转为 done 展示），不自动重跑、不重复扣费。
                out[key] = normalizeGenState(value);
              }
            }
          }
          return out;
        };
        const restoredIdeas = restoreGenMap(saved.ideaStates, "idea");
        const restoredTalks = restoreGenMap(saved.talkStates, "talk");
        const restoredIdeaSeeds: Record<string, string> = {};
        const restoredTalkSeeds: Record<string, string> = {};
        if (saved.ideaSeeds && typeof saved.ideaSeeds === "object") {
          for (const [key, value] of Object.entries(saved.ideaSeeds)) {
            if (validKeys.has(key) && typeof value === "string") restoredIdeaSeeds[key] = value;
          }
        }
        if (saved.talkSeeds && typeof saved.talkSeeds === "object") {
          for (const [key, value] of Object.entries(saved.talkSeeds)) {
            if (validKeys.has(key) && typeof value === "string") restoredTalkSeeds[key] = value;
          }
        }

        // legacy：旧版单份状态迁移到当时打开的那篇文献，绝不扩散到其他文献。
        if (restoredOpenKey) {
          if (!restoredIdeas[restoredOpenKey] && saved.ideaState && Array.isArray(saved.ideaState.turns)) {
            const state = normalizeGenState(saved.ideaState);
            if (state.status !== "idle") restoredIdeas[restoredOpenKey] = state;
          }
          if (!restoredTalks[restoredOpenKey] && saved.talkState && Array.isArray(saved.talkState.turns)) {
            const state = normalizeGenState(saved.talkState);
            if (state.status !== "idle") restoredTalks[restoredOpenKey] = state;
          }
          if (!restoredIdeaSeeds[restoredOpenKey] && typeof saved.ideaSeed === "string") {
            restoredIdeaSeeds[restoredOpenKey] = saved.ideaSeed;
          }
          if (!restoredTalkSeeds[restoredOpenKey] && typeof saved.talkSeed === "string") {
            restoredTalkSeeds[restoredOpenKey] = saved.talkSeed;
          }
        }
        // 进行中且带 jobId 的任务：刷新/切页回来后挂轮询恢复，绝不自作主张重跑 LLM。
        pendingResumeRef.current = [];
        const collectResume = (map: Record<string, GenState>, kind: "idea" | "talk") => {
          for (const [key, st] of Object.entries(map)) {
            if (st?.status !== "loading" || !st.jobId) continue;
            const article = restoredArticles.find((a) => `${a.source}-${a.id}` === key);
            if (article) {
              genJobIdsRef.current.set(genJobKey(kind, key), st.jobId);
              pendingResumeRef.current.push({ kind, key, article, jobId: st.jobId });
            }
          }
        };
        collectResume(restoredIdeas, "idea");
        collectResume(restoredTalks, "talk");

        setIdeaStates(restoredIdeas);
        setTalkStates(restoredTalks);
        setIdeaSeeds(restoredIdeaSeeds);
        setTalkSeeds(restoredTalkSeeds);
      }
      window.localStorage.removeItem(scopeKey(scopePrefix, LEGACY_LIBRARY_SUMMARY_STORAGE_KEY));
    } catch {
      // 缓存损坏则忽略，保持默认空态
    }
    setHydrated(true);
  }, [scopeReady, searchKey, scopePrefix]);

  // hydrated 之后才写入，避免首帧默认值覆盖尚未恢复的缓存。
  useEffect(() => {
    if (!hydrated) return;
    try {
      const payload: PersistedLibrarySearch = {
        mode, query, activeTags, sources, dateFrom, dateTo, state, articles, error,
        multiSummary, multiSummaryExpanded, singleSummaries, selected,
        openId, tab, ideaStates, talkStates, ideaSeeds, talkSeeds,
      };
      window.localStorage.setItem(searchKey, JSON.stringify(payload));
    } catch {
      // localStorage 不可用或超出配额时静默失败，不影响功能
    }
  }, [hydrated, searchKey, mode, query, activeTags, sources, dateFrom, dateTo, state, articles, error,
    multiSummary, multiSummaryExpanded, singleSummaries, selected,
    openId, tab, ideaStates, talkStates, ideaSeeds, talkSeeds]);

  const articleKey = (a: Article) => `${a.source}-${a.id}`;

  const search = async (event?: FormEvent, explicitKeywords?: string[]) => {
    event?.preventDefault();
    // 普通搜索/“添加”后点“搜索”时使用；AI 搜索会把扩展后的词作为 explicitKeywords 传入
    const keywords = (explicitKeywords ?? [...query.trim().split(/\s+/), ...activeTags])
      .map((k) => k.trim())
      .filter(Boolean);
    if (keywords.length === 0) return;
    searchAbortRef.current?.abort();
    if (searchTimeoutRef.current) clearTimeout(searchTimeoutRef.current);
    const controller = new AbortController();
    searchAbortRef.current = controller;
    searchTimedOutRef.current = false;
    // 外网数据源较慢，用户接受等待：90 秒后才主动中断，避免按钮永久 disabled。
    // 后端有 60s 软超时会先用已成功的源返回，这里 90s 只是最后兜底。
    searchTimeoutRef.current = setTimeout(() => {
      searchTimedOutRef.current = true;
      controller.abort();
    }, 90000);
    setState("loading");
    setError("");
    setSourceErrors({});
    setOpenId(null);
    setSelected([]);
    setMultiSummary({ status: "idle" });
    setMultiSummaryExpanded(false);
    try {
      const res = await fetch("/api/paper-study/search", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          keywords,
          sources,
          mode,
          dateFrom: dateFrom || undefined,
          dateTo: dateTo || undefined,
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(typeof body.error === "string" ? body.error : t("searchFailed"));
      }
      const data = (await res.json()) as SearchResult;
      // 部分数据源失败时后端仍返回 200 + errors 字段。之前被完全忽略，用户只看到
      // "结果变少/没有结果"，无法判断是没命中还是数据源挂了。这里显式展示。
      if (data.errors && Object.keys(data.errors).length > 0) {
        setSourceErrors(data.errors as Record<string, string>);
      }
      let list = (Array.isArray(data.articles) ? data.articles : []) as LibraryArticle[];
      // 标题模式（手动输入标题查找）：优先展示标题命中查询实词的结果，按命中数排序。
      // 若过滤后为空（例如关键词只出现在摘要里），回退到接口原始结果，避免"有结果却显示 0 篇"。
      // AI 搜索传 explicitKeywords（语义扩展词），属于语义匹配，不做标题过滤。
      if (mode === "title" && !explicitKeywords) {
        const filtered = filterArticlesByTitle(list, query.trim());
        if (filtered.length > 0) list = filtered;
      }
      setArticles(list);
      setState("ready");
    } catch (err) {
      if (controller.signal.aborted && !searchTimedOutRef.current) return;
      setArticles([]);
      setState("error");
      setError(searchTimedOutRef.current ? "检索超时，请检查网络或减少数据源后重试" : (err instanceof Error ? err.message : t("searchFailed")));
    } finally {
      if (searchTimeoutRef.current) { clearTimeout(searchTimeoutRef.current); searchTimeoutRef.current = null; }
      if (searchAbortRef.current === controller) searchAbortRef.current = null;
    }
  };

  // “清空”：恢复所有检索条件与结果为初始状态，并同步清理 localStorage 持久化。
  const clearAll = () => {
    searchAbortRef.current?.abort();
    searchAbortRef.current = null;
    if (searchTimeoutRef.current) { clearTimeout(searchTimeoutRef.current); searchTimeoutRef.current = null; }
    for (const controller of genAbortsRef.current.values()) controller.abort();
    genAbortsRef.current.clear();
    setQuery("");
    setActiveTags([]);
    setSources([...SEARCHABLE_ARTICLE_SOURCES]);
    setDateFrom("");
    setDateTo("");
    setArticles([]);
    setSelected([]);
    setOpenId(null);
    setMultiSummary({ status: "idle" });
    setMultiSummaryExpanded(false);
    setSingleSummaries({});
    setIdeaStates({});
    setTalkStates({});
    setIdeaSeeds({});
    setTalkSeeds({});
    setError("");
    setState("idle");
  };

  // “AI 搜索”：把检索框里的一句话扩展成优化搜索词，展示到标签栏，再开始检索。
  // 真实数据优先——扩展接口调用失败时退回用原问题作为关键词，保证检索依然可用。
  const aiSearch = async () => {
    const question = query.trim();
    if (!question && activeTags.length === 0) return;
    setState("loading");
    setError("");
    setOpenId(null);
    setSelected([]);
    setMultiSummary({ status: "idle" });
    setMultiSummaryExpanded(false);
    let expanded: string[] = [];
    if (question) {
      try {
        const res = await fetch("/api/paper-study/expand-query", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ question }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          keywords?: string[];
          error?: string;
        };
        if (!res.ok || !Array.isArray(data.keywords) || data.keywords.length === 0) {
          throw new Error(data.error || t("searchFailed"));
        }
        expanded = data.keywords.map((k) => k.trim()).filter(Boolean);
      } catch {
        // 接口调不通：兜底用原问题作为关键词，不虚构 AI 结果
        expanded = [question];
      }
    }
    const mergedTags = Array.from(new Set([...activeTags, ...expanded]));
    const keywords = mergedTags.length > 0 ? mergedTags : [question];
    setActiveTags(mergedTags);
    setState("idle");
    await search(undefined, keywords);
  };

  const toggleSource = (source: string) =>
    setSources((cur) => (cur.includes(source) ? cur.filter((i) => i !== source) : [...cur, source]));

  const toggleTag = (tag: string) =>
    setActiveTags((cur) => (cur.includes(tag) ? cur.filter((i) => i !== tag) : [...cur, tag]));

  // 搜索框右侧的 +：把当前输入内容移入标签栏，避免用户只能点预设词。
  const addInputAsTag = () => {
    const tag = query.trim();
    if (!tag) return;
    setActiveTags((cur) => (cur.includes(tag) ? cur : [...cur, tag]));
    setQuery("");
  };

  const toggleSelected = (key: string) =>
    setSelected((cur) => (cur.includes(key) ? cur.filter((i) => i !== key) : [...cur, key]));

  const allSelected = articles.length > 0 && selected.length === articles.length;
  const toggleAll = () => setSelected(allSelected ? [] : articles.map(articleKey));

  const openArticle = (article: LibraryArticle) => {
    const key = articleKey(article);
    if (key === openId) return;
    // 切换文献不再中止上一篇的生成任务：每个任务按自己的文献 key 写入状态，
    // A 的研究构思会在后台继续跑完，切回 A 时结果已经在那里。
    setOpenId(key);
    setTab("abstract");
  };

  /* 单篇总结写进 singleSummaries[文献 key]，多篇总结写进 multiSummary；
     两条通道完全独立，互不覆盖。 */
  const patchSingleSummary = (key: string, summary: SummaryState) => {
    setSingleSummaries((cur) => ({ ...cur, [key]: { summary, expanded: cur[key]?.expanded ?? false } }));
  };

  const runSummary = async (onlyArticle?: LibraryArticle) => {
    const chosen = onlyArticle
      ? [onlyArticle]
      : articles.filter((article) => selected.includes(articleKey(article)));
    const singleKey = onlyArticle ? articleKey(onlyArticle) : null;
    if (chosen.length === 0) {
      const empty: SummaryState = { status: "error", message: "请先勾选要总结的文献", fallback: "" };
      if (singleKey) patchSingleSummary(singleKey, empty); else setMultiSummary(empty);
      return;
    }
    if (singleKey) {
      patchSingleSummary(singleKey, { status: "loading" });
    } else {
      setMultiSummaryExpanded(false);
      setMultiSummary({ status: "loading" });
    }
    try {
      // 单篇走全文总结；多篇仍按摘要批量总结，避免几十篇全文拖垮请求。
      const url = singleKey ? "/api/paper-study/summarize-full" : "/api/paper-study/summarize";
      const payload = singleKey ? { article: onlyArticle } : { articles: chosen };
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(typeof data.error === "string" ? data.error : "总结失败");
      if (typeof data.summary !== "string" || !data.summary.trim()) throw new Error("后端未返回总结内容");
      const done: SummaryState = {
        status: "done",
        text: markKeyPoints(formatSummaryText(data.summary)),
        basis: data.basis === "full" || data.basis === "abstract" ? data.basis : undefined,
      };
      if (singleKey) patchSingleSummary(singleKey, done); else setMultiSummary(done);
    } catch (err) {
      const message = err instanceof Error ? err.message : "总结失败";
      const fallback = chosen.map((article, i) => {
        const abstract = (article.abstract || "").split(/[。！？.!?]/)[0].trim();
        return `${i + 1}. ${article.title}${abstract ? ` — ${abstract.slice(0, 160)}` : ""}`;
      }).join("\n");
      const failed: SummaryState = { status: "error", message, fallback };
      if (singleKey) patchSingleSummary(singleKey, failed); else setMultiSummary(failed);
    }
  };

  // 展开后的总结可以下载为 Markdown，便于放进论文笔记或工作空间。
  const downloadSummary = (text: string) => {
    if (!text) return;
    const blob = new Blob([`# AI 总结\n\n${text}\n`], {
      type: "text/markdown;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "InnoScale-文献总结.md";
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  };

  // 研究构思 / 讨论：把当前这篇文献的所有阶段输出拼成 Markdown 下载。
  const downloadGen = (kind: "idea" | "talk", state: GenState) => {
    const turns = (state.turns || []).filter((turn) => turn.content && !turn.error);
    if (turns.length === 0) return;
    const title = current?.title || "文献";
    const heading = kind === "idea" ? "研究构思" : "论文讨论";
    const body = turns
      .map((turn) => `## ${genStageLabel(turn.stageId)}\n\n${turn.content}`)
      .join("\n\n---\n\n");
    const md = `# ${heading}：${title}\n\n**生成日期：** ${new Date().toISOString().slice(0, 10)}\n\n---\n\n${body}\n`;
    const blob = new Blob([md], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `InnoScale-${heading}-${new Date().toISOString().slice(0, 10)}.md`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  };

  // 保持 ref 指向最新 runSummary，供“loading 中途切走再回来”自动重跑使用。
  runSummaryRef.current = runSummary;
  useEffect(() => {
    if (!hydrated || articles.length === 0) return;
    const resume = resumeSummaryRef.current;
    if (!resume.multi && resume.singleKeys.length === 0) return;
    if (resume.multi) {
      resume.multi = false;
      if (selected.length > 0) void runSummaryRef.current();
    }
    const keys = resume.singleKeys;
    resume.singleKeys = [];
    for (const key of keys) {
      const article = articles.find((a) => `${a.source}-${a.id}` === key);
      if (article) void runSummaryRef.current(article);
    }
  }, [hydrated, articles, selected]);

  const current = articles.find((a) => articleKey(a) === openId) ?? null;
  const currentKey = current ? articleKey(current) : null;
  const singleEntry = currentKey ? singleSummaries[currentKey] : undefined;
  const singleSummary = singleEntry?.summary;
  /* 严格按文献 key 取构思/讨论状态：切换文献后绝不会看到上一篇的结果。 */
  const ideaState = currentKey ? (ideaStates[currentKey] ?? { status: "idle", turns: [] }) : { status: "idle", turns: [] } as GenState;
  const talkState = currentKey ? (talkStates[currentKey] ?? { status: "idle", turns: [] }) : { status: "idle", turns: [] } as GenState;
  const ideaSeed = currentKey ? (ideaSeeds[currentKey] ?? "") : "";
  const talkSeed = currentKey ? (talkSeeds[currentKey] ?? "") : "";

  const patchGen = (kind: "idea" | "talk", key: string, next: GenState) => {
    const patch = kind === "idea" ? setIdeaStates : setTalkStates;
    patch((cur) => ({ ...cur, [key]: next }));
  };

  /** 只停止指定文献/类型的后台任务，不影响其他文献正在跑的生成。 */
  const stopGeneration = (kind: "idea" | "talk", key?: string) => {
    const target = key ?? currentKey;
    if (!target) return;
    const jobKey = genJobKey(kind, target);
    genAbortsRef.current.get(jobKey)?.abort();
    genAbortsRef.current.delete(jobKey);
    // 通知后端真正中断生成，避免停止后仍在后台跑并扣费。
    const jobId = genJobIdsRef.current.get(jobKey);
    if (jobId) {
      void fetch("/api/paper-study/gen-stop", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jobId }),
      }).catch(() => {});
    }
    // 本地立即收尾为 done（保留已产出部分），不回到 idle。
    const cur = kind === "idea" ? ideaStates[target] : talkStates[target];
    if (cur && cur.turns.length > 0) {
      patchGen(kind, target, { ...cur, status: "done", turns: cur.turns.map((t) => ({ ...t, streaming: false })) });
    } else if (cur) {
      patchGen(kind, target, { status: "idle", turns: [] });
    }
  };

  /** 断连/切页/刷新后：凭 jobId 轮询服务端缓存，把已产出内容原样恢复；服务端跑完即收尾。 */
  const resumeGeneration = async (kind: "idea" | "talk", targetKey: string, jobId: string, controller: AbortController) => {
    const patch = (next: GenState) => patchGen(kind, targetKey, next);
    let polls = 0;
    while (!controller.signal.aborted && polls < 900) {
      polls += 1;
      try {
        const res = await fetch(`/api/paper-study/gen-state?jobId=${encodeURIComponent(jobId)}`, {
          signal: controller.signal,
          cache: "no-store",
        });
        const data = await res.json().catch(() => ({})) as {
          status?: "missing" | "running" | "done" | "error";
          events?: GenWireEvent[];
        };
        const events = Array.isArray(data.events) ? data.events : [];
        const { turns, source } = rebuildGenEvents(events);
        const settled = data.status === "done" || data.status === "error";
        patch({
          status: data.status === "error" ? "error" : settled ? "done" : "loading",
          turns: turns.map((t) => ({ ...t, streaming: !settled && !!t.streaming })),
          source,
          jobId,
          error: data.status === "error" ? "生成未完成，已保留已产出内容" : undefined,
        });
        if (settled) return;
        if (data.status === "missing" && polls > 60) return; // 服务端已重启、缓存丢失：停止轮询，保留现状
      } catch {
        // 网络抖动，继续轮询
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
  };

  const runGeneration = async (kind: "idea" | "talk", override?: { key: string; article: LibraryArticle; jobId?: string }) => {
    // 闭包锁定文献 key：生成过程中切换文献，结果仍写回原文献，不会串到新文献。
    const targetKey = override?.key ?? currentKey;
    const article = override?.article ?? current;
    if (!article || !targetKey) return;
    const jobKey = genJobKey(kind, targetKey);
    // 同一篇同一类型已在跑：不重复发起，避免重复扣算力。
    if (genAbortsRef.current.has(jobKey)) return;
    const patch = (next: GenState) => patchGen(kind, targetKey, next);
    const controller = new AbortController();
    genAbortsRef.current.set(jobKey, controller);
    // jobId 复用于恢复；没有则新建（时间戳 + 随机，保证账号内唯一）。
    const jobId = override?.jobId ?? `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    genJobIdsRef.current.set(jobKey, jobId);

    // 有 jobId 的恢复分支：不重新发起 LLM，只轮询服务端缓存。
    const isResume = !!override?.jobId;
    if (!isResume) patch({ status: "loading", turns: [], source: undefined, jobId });

    const seedMap = kind === "idea" ? ideaSeeds : talkSeeds;
    const seed = (seedMap[targetKey] ?? "").trim();
    const events: GenWireEvent[] = [];
    const endpoint = kind === "idea" ? "ideate" : "discuss";

    try {
      if (!isResume) {
        const res = await fetch(`/api/paper-study/${endpoint}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            article,
            mode: "quick",
            locale: "zh-CN",
            jobId,
            ...(kind === "idea" && seed ? { userSeed: seed } : {}),
          }),
          signal: controller.signal,
        });
        if (!res.ok) {
          const detail = await res.text().catch(() => "");
          throw new Error(detail || `HTTP ${res.status}`);
        }
        if (!res.body) throw new Error("后端未返回内容流");
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() || "";
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            try {
              const parsed = JSON.parse(trimmed) as GenWireEvent;
              events.push(parsed);
            } catch { /* 忽略非法行 */ }
          }
        }
        const { turns, source } = rebuildGenEvents(events);
        patch({ status: "done", turns: turns.map((t) => ({ ...t, streaming: false })), source, jobId });
      } else {
        // 恢复：先用空 events 进入 loading（避免闪空白），随后由轮询填充。
        patch({ status: "loading", turns: [], jobId });
      }
      // 流正常结束不代表服务端已收尾（可能是断连）：统一走一次轮询对账，
      // 若服务端仍 running 就继续等，保证"切回来结果完整"。
      await resumeGeneration(kind, targetKey, jobId, controller);
    } catch (err) {
      if ((err as Error).name === "AbortError") {
        // 用户主动停止：保留已产出的部分，绝不把任务卡在永久 loading。
        const { turns, source } = rebuildGenEvents(events);
        patch(turns.length > 0
          ? { status: "done", turns: turns.map((t) => ({ ...t, streaming: false })), source, jobId }
          : { status: "idle", turns: [], jobId });
      } else {
        // 流断开（network error / Premature close）：服务端仍在后台跑，切到轮询恢复，
        // 绝不在这里清空 turns —— 这正是"切页回来被重新开始"的根因。
        const { turns, source } = rebuildGenEvents(events);
        if (turns.length > 0) patch({ status: "loading", turns, source, jobId });
        await resumeGeneration(kind, targetKey, jobId, controller);
      }
    } finally {
      if (genAbortsRef.current.get(jobKey) === controller) genAbortsRef.current.delete(jobKey);
    }
  };
  const runGenerationRef = useRef(runGeneration);
  runGenerationRef.current = runGeneration;

  // hydrate 后把"进行中且有 jobId"的任务挂上轮询恢复（只恢复、不重跑 LLM）。
  useEffect(() => {
    if (!hydrated) return;
    const pending = pendingResumeRef.current;
    pendingResumeRef.current = [];
    for (const item of pending) {
      void runGenerationRef.current(item.kind, { key: item.key, article: item.article, jobId: item.jobId });
    }
  }, [hydrated]);

  return (
    <div className={`ps-app${current ? " ps-detail-on" : ""}`} hidden={!active}>
      {/* 主区：检索 + 结果列表 */}
      <div className="ps-main">
        <div className="home">
          <div className="wrap">
            <form onSubmit={search} className="ps-searchwrap">
              <div className="ps-scard" data-mode={mode}>
                {/* 一行完成检索：字段切换 + 检索词 + 搜索。关键词模式同样有输入框，
                    不再让用户只能在「自然语言」输入框里间接表达关键词。 */}
                <div className="ps-searchrow">
                  <div className="ps-seg" role="group" aria-label="检索字段">
                    <button type="button" className={`ps-segb${mode === "kw" ? " ps-on" : ""}`} onClick={() => setMode("kw")}>关键词</button>
                    <button type="button" className={`ps-segb${mode === "title" ? " ps-on" : ""}`} onClick={() => setMode("title")}>标题</button>
                  </div>
                  <div className="ps-titlewrap">
                    <FileText />
                    <input
                      className="ps-in"
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                      placeholder={mode === "kw" ? "输入关键词，多个词用空格分隔" : "输入论文标题查找…"}
                      aria-label={mode === "kw" ? "关键词" : "论文标题"}
                    />
                    <button
                      type="button"
                      className="ps-addtag"
                      title="把输入内容加到标签"
                      aria-label="把输入内容加到标签"
                      disabled={!query.trim()}
                      onClick={addInputAsTag}
                    >
                      <Plus />
                    </button>
                  </div>
                  <button type="button" className="ps-aibtn" disabled={state === "loading"} data-track-id="library.ai_search" data-track-zone="library" onClick={() => void aiSearch()}><Sparkles />AI 搜索</button>
                  <button className="ps-btn" type="submit" disabled={state === "loading"} data-track-id="library.search" data-track-zone="library"><SearchIcon />搜索</button>
                </div>

                {/* 筛选：时间 / 快速标签 / 数据源，三行紧凑排布，不再单列自然语言输入行 */}
                <div className="ps-more" data-mode={mode}>
                  <div className="ps-daterow">
                    <span className="ps-lbl">时间</span>
                    <input type="date" value={dateFrom} onChange={(e) => setDateFrom(e.target.value)} disabled={state === "loading"} aria-label="起始日期" />
                    <span>—</span>
                    <input type="date" value={dateTo} onChange={(e) => setDateTo(e.target.value)} disabled={state === "loading"} aria-label="结束日期" />
                    <button type="button" className="ps-nodate" onClick={() => { setDateFrom(""); setDateTo(""); }}>不限</button>
                    <span className="ps-sp" />
                    <button type="button" className="ps-clearbtn" onClick={clearAll}>清空条件</button>
                  </div>

                  {activeTags.length > 0 && (
                    <div className="ps-quickrow" aria-label="快速标签">
                      <span className="ps-lbl ps-lblq">标签</span>
                      {QUICK_TAGS.map((tag) => (
                        <button key={tag} type="button" className={`qk${activeTags.includes(tag) ? " on" : ""}`} aria-pressed={activeTags.includes(tag)} onClick={() => toggleTag(tag)}>{tag}</button>
                      ))}
                      {/* AI 扩展出来的关键词不在快速标签里，单独以可移除的标签补在后面 */}
                      {activeTags.filter((tag) => !QUICK_TAGS.includes(tag)).map((tag) => (
                        <span key={tag} className="ps-tagchip">
                          {tag}
                          <button type="button" aria-label={`移除 ${tag}`} onClick={() => toggleTag(tag)}><X /></button>
                        </span>
                      ))}
                    </div>
                  )}

                  <div className="ps-srcrow">
                    <span className="ps-lbl">数据源</span>
                    {SEARCHABLE_ARTICLE_SOURCES.map((source) => (
                      <button
                        key={source}
                        type="button"
                        className={`ps-srcchip${sources.includes(source) ? "" : " off"}`}
                        disabled={state === "loading"}
                        onClick={() => toggleSource(source)}
                      >
                        {SOURCE_LABELS[source] ?? source}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            </form>

            <div className="ps-rhead">
              <span>{state === "ready" ? `找到 ${articles.length} 篇论文` : "检索结果"}</span>
              <span className="ps-sp" />
              <label className="ps-allwrap"><input type="checkbox" className="ps-check" checked={allSelected} onChange={toggleAll} disabled={articles.length === 0} /><span>全选</span></label>
              <button type="button" className="ps-sumbtn" disabled={multiSummary.status === "loading" || selected.length === 0} title={selected.length === 0 ? "先勾选文献再生成综述" : undefined} data-track-id="library.summary.generate" data-track-zone="library" onClick={() => void runSummary()}>
                {multiSummary.status === "loading" ? <Loader2 className="ps-spin-inline" /> : <Sparkles />}
                {multiSummary.status === "loading" ? "总结中…" : `总结 (${selected.length})`}
              </button>
            </div>

            {state === "ready" && Object.keys(sourceErrors).length > 0 && (
              <p className="ps-source-warn">
                部分数据源本次不可用（{Object.entries(sourceErrors).map(([src]) => SOURCE_LABELS[src] ?? src).join("、")}），已用其余数据源检索。可稍后重试或取消勾选这些数据源。
              </p>
            )}

            {multiSummary.status !== "idle" && articles.length > 0 && (
              <SummaryPanel
                summary={multiSummary}
                expanded={multiSummaryExpanded}
                onToggle={() => setMultiSummaryExpanded((v) => !v)}
                onDownload={() => downloadSummary(multiSummary.status === "done" ? multiSummary.text : "")}
                onClose={() => setMultiSummary({ status: "idle" })}
                onRetry={() => void runSummary()}
              />
            )}

            <div className="ps-list">
              {state === "loading" && <SearchProgress sources={sources} />}
              {state === "error" && <p className="ps-empty">{error}</p>}
              {state === "idle" && <SearchIdleState mode={mode} />}
              {state === "ready" && articles.length === 0 && (
                <p className="ps-empty">
                  {/[\u4e00-\u9fa5]/.test(query)
                    ? "学术论文库以英文索引为主，中文关键词通常检索不到结果。请改用英文关键词（如 large language model）后重试。"
                    : t("searchEmpty")}
                </p>
              )}
              {state === "ready" && articles.map((article, i) => {
                const key = articleKey(article);
                return (
                  <article key={key} className={`ps-paper${openId === key ? " ps-open" : ""}`} onClick={() => openArticle(article)}>
                    <div className="ps-prow">
                      <input
                        type="checkbox"
                        className="ps-check"
                        checked={selected.includes(key)}
                        onChange={() => toggleSelected(key)}
                        onClick={(e) => e.stopPropagation()}
                        aria-label={`选择 ${article.title}`}
                      />
                      <span className="ps-num">{i + 1}.</span>
                      <div className="ps-grow">
                        <div className="ps-pt">{article.title}</div>
                        <div className="ps-pmeta">
                          <b>{SOURCE_LABELS[article.source] ?? article.source}</b>
                          <span>Published {formatPublishedDate(article)}</span>
                          {article.authors?.length > 0 && <span>{article.authors.slice(0, 3).join(", ")}{article.authors.length > 3 ? " et al." : ""}</span>}
                        </div>
                        <div className="ps-pa">{article.abstract || "（该来源未提供摘要）"}</div>
                      </div>
                      <div className="ps-pacts">
                        <Download aria-label="下载" />
                        <Maximize2 aria-label="展开" />
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          </div>
        </div>
      </div>

      {/* 右侧详情栏 —— 摘要 / 研究构思 / 讨论 三 tab + 结构化解读 */}
      {current && (
        <aside className="ps-side">
          <div className="ps-shd">
            <span className="ps-sbar" aria-hidden="true" />
            <h3>{current.title}</h3>
            <button className="ps-x" type="button" aria-label="关闭" onClick={() => setOpenId(null)}><X /></button>
          </div>
          <div className="ps-tabs" role="tablist">
            <button className={`ps-tab${tab === "abstract" ? " ps-on" : ""}`} type="button" role="tab" aria-selected={tab === "abstract"} onClick={() => setTab("abstract")}><FileText className="ps-ti" />摘要</button>
            <button className={`ps-tab${tab === "idea" ? " ps-on" : ""}`} type="button" role="tab" aria-selected={tab === "idea"} onClick={() => setTab("idea")}><Sparkles className="ps-ti" />研究构思</button>
            <button className={`ps-tab${tab === "talk" ? " ps-on" : ""}`} type="button" role="tab" aria-selected={tab === "talk"} onClick={() => setTab("talk")}><MessageSquareText className="ps-ti" />讨论</button>
          </div>
          {/* 单篇 AI 总结固定在右栏顶部，按文献 key 独立缓存；与多篇总结互不覆盖。 */}
          {tab === "abstract" && singleSummary && singleSummary.status !== "idle" && (
            <div className="ps-side-summary">
              <SummaryPanel
                summary={singleSummary}
                expanded={singleEntry?.expanded ?? false}
                side
                onToggle={() => {
                  const key = articleKey(current);
                  setSingleSummaries((cur) => ({
                    ...cur,
                    [key]: { summary: cur[key]?.summary ?? { status: "idle" }, expanded: !cur[key]?.expanded },
                  }));
                }}
                onDownload={() => downloadSummary(singleSummary.status === "done" ? singleSummary.text : "")}
                onClose={() => {
                  const key = articleKey(current);
                  setSingleSummaries((cur) => {
                    const next = { ...cur };
                    delete next[key];
                    return next;
                  });
                }}
                onRetry={() => void runSummary(current)}
              />
            </div>
          )}
          <div className="ps-sbody">
            <div className="ps-pcontent" style={{ display: tab === "abstract" ? "" : "none" }}>
              <div className="ps-abscard">
                <div className="ps-absrc">
                  <span className="ps-src">{current.source}</span>
                  <span className="ps-abdate">发表日期 {formatPublishedDate(current)}</span>
                </div>
                <div className="ps-absau">作者：{current.authors?.join(" · ") || "—"}</div>
                <div className="ps-abslabel">摘要</div>
                <p className="ps-abstext">{current.abstract || "（该来源未提供摘要）"}</p>
                <div className="ps-absacts">
                  {current.url && <a className="ps-srclink" href={current.url} target="_blank" rel="noreferrer" data-track-id="library.article.open_source" data-track-zone="library" data-track-target-id={current.id}><ExternalLink />打开原文</a>}
                  <button
                    type="button"
                    className="ps-sumone"
                    disabled={singleSummary?.status === "loading"}
                    title="只针对这篇文章生成 AI 总结"
                    data-track-id="library.summary.generate"
                    data-track-zone="library"
                    data-track-target-id={current.id}
                    onClick={() => void runSummary(current)}
                  >
                    {singleSummary?.status === "loading" ? <Loader2 className="ps-spin-inline" /> : <Sparkles />}
                    {singleSummary?.status === "loading" ? "总结中…" : "总结"}
                  </button>
                </div>
              </div>
              {current.aiInsights && current.aiInsights.length > 0 && (
                <div className="ps-aicard">
                  <div className="ps-aihd"><b>AI 解读与要点</b><span className="ps-aistruct">结构化变更</span></div>
                  <div className="ps-aigrp">
                    {current.aiInsights.map((insight, i) => (
                      <div key={`${insight.heading}-${i}`}>
                        <div className="ps-aih">{insight.heading}</div>
                        {insight.text && <p className="ps-aip">{insight.text}</p>}
                        {insight.bullets && insight.bullets.length > 0 && (
                          <ul className="ps-aiul">{insight.bullets.map((b, j) => <li key={j}>{b}</li>)}</ul>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
            <div className="ps-pcontent" style={{ display: tab === "idea" ? "" : "none" }}>
              <div className={`ps-agidle${ideaState.turns.length > 0 ? " has-result" : ""}`}>
                {ideaState.turns.length === 0 && ideaState.status !== "loading" && (
                  <>
                    <BookOpen className="ps-ag-ic" />
                    <p className="ps-ag-desc">基于这篇文献，让 Agent 帮你梳理研究构思：<br />空白点 · 可复现性 · 可延展的实验设计</p>
                    <textarea className="ps-ag-ta" value={ideaSeed} onChange={(e) => {
                      if (!currentKey) return;
                      const value = e.target.value;
                      setIdeaSeeds((cur) => ({ ...cur, [currentKey]: value }));
                    }} placeholder="补充你的研究方向与约束，例如：我想在钙钛矿稳定性上做延拓…" />
                    <div className="ps-ag-ctl">
                      <button className="ps-ag-go" type="button" data-track-id="library.ideate" data-track-zone="library" data-track-target-id={current.id} onClick={() => void runGeneration("idea")}>开始分析</button>
                    </div>
                  </>
                )}
                {/* 生成中：不展示空白输入框，改为可视化进度，让用户明确知道正在分析 */}
                {ideaState.turns.length === 0 && ideaState.status === "loading" && (
                  <div className="ps-gen-progress" role="status" aria-live="polite">
                    <div className="ps-gen-progress-ic"><BookOpen /></div>
                    <p className="ps-gen-progress-title">正在分析这篇文献</p>
                    <p className="ps-gen-progress-sub">正在梳理研究构思，识别空白点与可延展方向…</p>
                    <div className="ps-gen-progress-steps">
                      <span className="on" /><span className="on" /><span />
                    </div>
                    <button className="ps-ag-stop" type="button" onClick={() => stopGeneration("idea")}>停止</button>
                  </div>
                )}
                <div className="ps-genwrap">
                  {ideaState.status === "error" && <div className="ps-gen-error">{ideaState.error}</div>}
                  {ideaState.turns.map((turn, i) => (
                    <div className="ps-gen-card" key={`${turn.stageId ?? "turn"}-${i}`}>
                      <div className="ps-gen-stage">{genStageLabel(turn.stageId)}</div>
                      {renderGenContent(turn.content, turn.streaming)}
                    </div>
                  ))}
                </div>
                {ideaState.turns.length > 0 && (
                  <div className="ps-gen-actions">
                    {ideaState.status === "loading" && <button className="ps-ag-stop" type="button" onClick={() => stopGeneration("idea")}>停止</button>}
                    <button className="ps-ag-dl" type="button" title="下载研究构思为 Markdown" disabled={!ideaState.turns.some(turn => turn.content && !turn.error)} onClick={() => downloadGen("idea", ideaState)}><Download />下载</button>
                    <button className="ps-ag-go" type="button" disabled={ideaState.status === "loading"} data-track-id="library.ideate" data-track-zone="library" data-track-target-id={current.id} onClick={() => void runGeneration("idea")}>重新分析</button>
                  </div>
                )}
              </div>
            </div>
            <div className="ps-pcontent" style={{ display: tab === "talk" ? "" : "none" }}>
              <div className={`ps-agidle${talkState.turns.length > 0 ? " has-result" : ""}`}>
                {talkState.turns.length === 0 && talkState.status !== "loading" && (
                  <>
                    <MessageSquareText className="ps-ag-ic" />
                    <p className="ps-ag-desc">围绕这篇文献与 Agent 讨论：<br />方法细节 · 数据可靠性 · 与你的课题如何结合</p>
                    <textarea className="ps-ag-ta" value={talkSeed} onChange={(e) => {
                      if (!currentKey) return;
                      const value = e.target.value;
                      setTalkSeeds((cur) => ({ ...cur, [currentKey]: value }));
                    }} placeholder="输入你的问题或讨论方向…" />
                    <div className="ps-ag-ctl">
                      <button className="ps-ag-go" type="button" data-track-id="library.discuss" data-track-zone="library" data-track-target-id={current.id} onClick={() => void runGeneration("talk")}>发送</button>
                    </div>
                  </>
                )}
                {/* 生成中：不展示空白输入框，改为可视化进度，让用户明确知道正在分析 */}
                {talkState.turns.length === 0 && talkState.status === "loading" && (
                  <div className="ps-gen-progress" role="status" aria-live="polite">
                    <div className="ps-gen-progress-ic"><MessageSquareText /></div>
                    <p className="ps-gen-progress-title">正在围绕这篇文献展开讨论</p>
                    <p className="ps-gen-progress-sub">正在结合方法细节与数据可靠性生成讨论…</p>
                    <div className="ps-gen-progress-steps">
                      <span className="on" /><span className="on" /><span />
                    </div>
                    <button className="ps-ag-stop" type="button" onClick={() => stopGeneration("talk")}>停止</button>
                  </div>
                )}
                <div className="ps-genwrap">
                  {talkState.status === "error" && <div className="ps-gen-error">{talkState.error}</div>}
                  {talkState.turns.map((turn, i) => (
                    <div className="ps-gen-card" key={`${turn.stageId ?? "turn"}-${i}`}>
                      <div className="ps-gen-stage">{genStageLabel(turn.stageId)}</div>
                      {renderGenContent(turn.content, turn.streaming)}
                    </div>
                  ))}
                </div>
                {talkState.turns.length > 0 && (
                  <div className="ps-gen-actions">
                    {talkState.status === "loading" && <button className="ps-ag-stop" type="button" onClick={() => stopGeneration("talk")}>停止</button>}
                    <button className="ps-ag-dl" type="button" title="下载讨论内容为 Markdown" disabled={!talkState.turns.some(turn => turn.content && !turn.error)} onClick={() => downloadGen("talk", talkState)}><Download />下载</button>
                    <button className="ps-ag-go" type="button" disabled={talkState.status === "loading"} data-track-id="library.discuss" data-track-zone="library" data-track-target-id={current.id} onClick={() => void runGeneration("talk")}>重新讨论</button>
                  </div>
                )}
              </div>
            </div>
          </div>
        </aside>
      )}
    </div>
  );
}
