import type {
  EvidenceRetrievalStatus,
  RawExcerpt,
  SourceEntry,
} from "@/lib/deep-research/types";
import { Badge } from "@/components/ui/badge";
import { normalizeDisplayList } from "../artifact-display-utils";
import {
  ArtifactCard,
  ArtifactNotice,
  ArtifactSection,
  MarkdownDisplay,
  SectionList,
} from "../artifact-renderer-primitives";

// 界面展示用的中文化映射，不改变产物数据里的枚举字面量。
const UI_LABEL_ZH: Record<string, string> = {
  intake: "需求接收",
  plan: "规划",
  evidence_gather: "证据检索",
  evidence_extract: "证据提取",
  summarize: "摘要整理",
  synthesize: "综合归纳",
  review: "审核",
  audit: "审计",
  validation_plan: "验证计划",
  resource_request: "资源申请",
  execute: "执行",
  monitor: "监控",
  result_collect: "结果收集",
  result_compare: "结果对比",
  approve: "批准",
  final_report: "最终报告",
};

function zhLabel(value: string): string {
  return UI_LABEL_ZH[value] ?? value;
}

function formatAuthorList(items: readonly string[], maxItems: number): string {
  if (items.length <= maxItems) {
    return items.join("、");
  }
  return `${items.slice(0, maxItems).join("、")} 等 ${items.length} 位`;
}

export function EvidenceCardDisplay({
  data,
  excerptLimit,
}: {
  data: Record<string, unknown>;
  excerptLimit: number;
}) {
  const query = typeof data.query === "string" ? data.query : "证据检索";
  const retrievalStatus = typeof data.retrievalStatus === "string" ? data.retrievalStatus : "empty";
  const retrievalNotes = typeof data.retrievalNotes === "string" ? data.retrievalNotes : "";
  const coverageSummary = typeof data.coverageSummary === "string" ? data.coverageSummary : "";
  const recoveredFrom = typeof data.recoveredFrom === "string" ? data.recoveredFrom : "";
  const sourcesFound = typeof data.sourcesFound === "number"
    ? data.sourcesFound
    : typeof data.totalFound === "number"
      ? data.totalFound
      : 0;
  const sourcesAttempted = typeof data.sourcesAttempted === "number" ? data.sourcesAttempted : undefined;
  const searchQueries = Array.isArray(data.searchQueries)
    ? data.searchQueries.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    : [];
  const sources = Array.isArray(data.sources)
    ? data.sources.filter(isEvidenceSource)
    : [];
  const rawExcerpts = Array.isArray(data.rawExcerpts)
    ? data.rawExcerpts.filter(isEvidenceExcerpt)
    : [];
  const normalizedExcerptLimit = Number.isFinite(excerptLimit) ? Math.max(excerptLimit, 0) : rawExcerpts.length;
  const visibleExcerpts = rawExcerpts.slice(0, normalizedExcerptLimit);
  const hiddenExcerptCount = rawExcerpts.length - visibleExcerpts.length;

  return (
    <div className="space-y-4">
      <ArtifactCard className="space-y-3">
        <div className="space-y-1">
          <div className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">研究查询</div>
          <div className="text-sm font-medium leading-relaxed">{query}</div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Badge className={evidenceStatusColors[normalizeEvidenceStatus(retrievalStatus)]}>
            {formatEvidenceStatus(retrievalStatus)}
          </Badge>
          <Badge variant="outline" className="text-[10px]">
            {sourcesFound} 个来源
            {typeof sourcesAttempted === "number" ? `（已尝试 ${sourcesAttempted} 个）` : ""}
          </Badge>
          <Badge variant="secondary" className="text-[10px]">
            {rawExcerpts.length} 条摘录
          </Badge>
        </div>

        {retrievalNotes ? (
          <ArtifactNotice title="检索备注" tone={sourcesFound > 0 ? "blue" : "yellow"}>
            {retrievalNotes}
          </ArtifactNotice>
        ) : null}

        {coverageSummary ? (
          <div className="text-xs text-muted-foreground">{coverageSummary}</div>
        ) : null}

        {searchQueries.length > 0 ? (
          <div className="space-y-1.5">
            <div className="text-xs font-medium text-muted-foreground">搜索词</div>
            <div className="flex flex-wrap gap-1.5">
              {searchQueries.map((searchQuery, index) => (
                <Badge key={`${searchQuery}-${index}`} variant="outline" className="max-w-full text-[10px]">
                  <span className="truncate">{searchQuery}</span>
                </Badge>
              ))}
            </div>
          </div>
        ) : null}

        {recoveredFrom ? (
          <div className="text-[11px] text-muted-foreground">
            证据卡片由「{zhLabel(recoveredFrom)}」重建。
          </div>
        ) : null}
      </ArtifactCard>

      {sources.length > 0 ? (
        <ArtifactSection title={`来源（${sources.length}）`}>
          <div className="space-y-2">
            {sources.map((source, index) => {
              const authorNames = normalizeDisplayList(source.authors);
              return (
                <ArtifactCard key={`${source.title}-${index}`} className="space-y-2">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 space-y-1">
                      <div className="text-sm font-medium leading-snug">
                        {source.url ? (
                          <a
                            href={source.url}
                            target="_blank"
                            rel="noreferrer"
                            className="underline-offset-2 hover:underline"
                          >
                            {source.title}
                          </a>
                        ) : (
                          source.title
                        )}
                      </div>
                      <div className="text-xs text-muted-foreground">
                        {formatSourceMetadata(source)}
                      </div>
                    </div>
                    <Badge variant="outline" className="shrink-0 text-[10px]">
                      来源 {index + 1}
                    </Badge>
                  </div>

                  {authorNames.length > 0 ? (
                    <div className="text-xs text-muted-foreground">
                      {formatAuthorList(authorNames, 4)}
                    </div>
                  ) : null}

                  {source.doi ? (
                    <div className="text-[11px] text-muted-foreground">
                      DOI: {source.doi}
                    </div>
                  ) : null}
                </ArtifactCard>
              );
            })}
          </div>
        </ArtifactSection>
      ) : (
        <ArtifactNotice title="未检索到来源" tone="yellow">
          本次证据检索未返回任何可用来源。
        </ArtifactNotice>
      )}

      {visibleExcerpts.length > 0 ? (
        <ArtifactSection title={`关键摘录（${rawExcerpts.length}）`}>
          <div className="space-y-2">
            {visibleExcerpts.map((excerpt, index) => {
              const source = sources[excerpt.sourceIndex];
              const location = [excerpt.section, excerpt.page].filter(Boolean).join(" - ");

              return (
                <ArtifactCard key={`${excerpt.sourceIndex}-${index}`} className="space-y-2">
                  <div className="text-sm leading-relaxed text-foreground">
                    {truncateText(excerpt.text, 360)}
                  </div>
                  <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                    <Badge variant="secondary" className="text-[10px]">
                      {source?.title ?? `来源 ${excerpt.sourceIndex + 1}`}
                    </Badge>
                    {location ? <span>{location}</span> : null}
                  </div>
                </ArtifactCard>
              );
            })}
          </div>
          {hiddenExcerptCount > 0 ? (
            <div className="text-[11px] text-muted-foreground">
              仅显示前 {visibleExcerpts.length} 条摘录，原始产物中还有 {hiddenExcerptCount} 条。
            </div>
          ) : null}
        </ArtifactSection>
      ) : null}
    </div>
  );
}

export function StructuredSummaryDisplay({ data }: { data: Record<string, unknown> }) {
  const chapterPackets = Array.isArray(data.chapterPackets)
    ? data.chapterPackets.filter((packet): packet is Record<string, unknown> => Boolean(packet) && typeof packet === "object")
    : [];
  const crossSectionThemes = Array.isArray(data.crossSectionThemes)
    ? data.crossSectionThemes.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    : [];
  const globalOpenQuestions = Array.isArray(data.globalOpenQuestions)
    ? data.globalOpenQuestions.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    : [];

  if (chapterPackets.length === 0) {
    return <MarkdownDisplay text={data.summary as string || JSON.stringify(data, null, 2)} />;
  }

  return (
    <div className="space-y-3">
      {typeof data.summary === "string" && data.summary.trim().length > 0 ? (
        <ArtifactCard className="text-sm leading-relaxed">
          {data.summary}
        </ArtifactCard>
      ) : null}

      {chapterPackets.map((packet, index) => {
        const title = typeof packet.title === "string" ? packet.title : `章节数据包 ${index + 1}`;
        const takeaways = Array.isArray(packet.keyTakeaways)
          ? packet.keyTakeaways.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
          : [];
        const citationKeys = Array.isArray(packet.citationKeys)
          ? packet.citationKeys.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
          : [];
        const openQuestions = Array.isArray(packet.openQuestions)
          ? packet.openQuestions.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
          : [];
        const claims = Array.isArray(packet.claims)
          ? packet.claims.filter((claim): claim is Record<string, unknown> => Boolean(claim) && typeof claim === "object")
          : [];

        return (
          <ArtifactCard key={`${title}-${index}`} className="space-y-2">
            <div className="flex items-start justify-between gap-3">
              <div className="space-y-1 min-w-0">
                <div className="text-sm font-medium leading-snug">{title}</div>
                {typeof packet.summary === "string" && packet.summary.trim().length > 0 ? (
                  <div className="text-xs text-muted-foreground">{packet.summary}</div>
                ) : null}
              </div>
              <Badge variant="outline" className="text-[10px] shrink-0">
                数据包 {index + 1}
              </Badge>
            </div>

            {takeaways.length > 0 ? (
              <SectionList title="关键结论" items={takeaways} compact />
            ) : null}

            {claims.length > 0 ? (
              <ArtifactSection title={`论断（${claims.length}）`}>
                <div className="space-y-2">
                  {claims.slice(0, 6).map((claim, claimIndex) => (
                    <ArtifactCard key={`${title}-claim-${claimIndex}`} className="space-y-1">
                      <div className="text-sm">{typeof claim.text === "string" ? claim.text : JSON.stringify(claim)}</div>
                      {typeof claim.strength === "string" ? (
                        <div className="text-[11px] text-muted-foreground">强度：{claim.strength}</div>
                      ) : null}
                    </ArtifactCard>
                  ))}
                </div>
              </ArtifactSection>
            ) : null}

            {citationKeys.length > 0 ? (
              <SectionList title="引用标识" items={citationKeys} compact />
            ) : null}

            {openQuestions.length > 0 ? (
              <SectionList title="待确认问题" items={openQuestions} compact />
            ) : null}

            {typeof packet.recommendedSectionText === "string" && packet.recommendedSectionText.trim().length > 0 ? (
              <ArtifactSection title="章节初稿">
                <MarkdownDisplay text={packet.recommendedSectionText} />
              </ArtifactSection>
            ) : null}
          </ArtifactCard>
        );
      })}

      {crossSectionThemes.length > 0 ? (
        <SectionList title="跨章节主题" items={crossSectionThemes} />
      ) : null}

      {globalOpenQuestions.length > 0 ? (
        <SectionList title="全局待确认问题" items={globalOpenQuestions} />
      ) : null}
    </div>
  );
}

const evidenceStatusColors: Record<EvidenceRetrievalStatus, string> = {
  success: "bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200",
  partial: "bg-blue-100 text-blue-800 dark:bg-blue-900 dark:text-blue-200",
  insufficient_evidence: "bg-amber-100 text-amber-800 dark:bg-amber-900 dark:text-amber-200",
  failed_retrieval: "bg-red-100 text-red-800 dark:bg-red-900 dark:text-red-200",
  empty: "bg-slate-100 text-slate-800 dark:bg-slate-800 dark:text-slate-200",
};

function isEvidenceSource(value: unknown): value is SourceEntry {
  return Boolean(
    value
    && typeof value === "object"
    && typeof (value as SourceEntry).title === "string"
    && typeof (value as SourceEntry).url === "string",
  );
}

function isEvidenceExcerpt(value: unknown): value is RawExcerpt {
  return Boolean(
    value
    && typeof value === "object"
    && typeof (value as RawExcerpt).text === "string"
    && typeof (value as RawExcerpt).sourceIndex === "number",
  );
}

function formatEvidenceStatus(status: string): string {
  switch (status) {
    case "success":
      return "已检索到";
    case "partial":
      return "部分检索到";
    case "insufficient_evidence":
      return "证据不足";
    case "failed_retrieval":
      return "检索失败";
    case "empty":
      return "无结果";
    default:
      return status;
  }
}

function normalizeEvidenceStatus(status: string): EvidenceRetrievalStatus {
  switch (status) {
    case "success":
    case "partial":
    case "insufficient_evidence":
    case "failed_retrieval":
    case "empty":
      return status;
    default:
      return "empty";
  }
}

function formatSourceMetadata(source: SourceEntry): string {
  const parts = [source.year?.toString(), source.venue].filter(Boolean);
  return parts.length > 0 ? parts.join(" • ") : "来源元数据不可用";
}

function truncateText(text: string, maxLength: number): string {
  if (text.length <= maxLength) {
    return text;
  }

  return `${text.slice(0, maxLength).trimEnd()}...`;
}
