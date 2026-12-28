import { Readable } from "node:stream";
import path from "node:path";
import { generateText } from "ai";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { getConfiguredModel, getConfiguredModelWithProvider, getModelFromOverride, isAIAvailable } from "@/lib/ai/provider";
import { modelSupportsVision } from "@/lib/ai/models";
import { buildPaperSummarizationPrompt, buildQueryExpansionPrompt, MAX_EXPANDED_KEYWORDS } from "@/lib/ai/prompts";
import { buildPaperQuickSummaryPrompt } from "@/lib/ai/paper-prompts";
import { continueTruncatedResponse } from "@/lib/ai/continue-truncated";
import { extractPaperFullContent } from "@/app/api/paper-study/extract-paper-content";
import { trimArticlesForLLM } from "@/lib/ai/paper-utils";
import { searchArticles, SEARCHABLE_ARTICLE_SOURCES, type ArticleSource } from "@/lib/article-search";
import { resolveProvisioningPath } from "@/lib/auth/workspace-roots";
import { billingGate } from "@/lib/runtime/billing-contract/default";
import { buildPaperModelContext } from "@/app/api/paper-study/paper-model-context";
import type { PaperArticleRef } from "@/app/api/paper-study/article-ref";
import { runFullIdeation, type IdeationStreamEvent } from "@/lib/research-ideation/orchestrator";
import { runFullPaperDiscussion, type DiscussionStreamEvent } from "@/lib/paper-discussion/orchestrator";
import type { IdeationSharedContext } from "@/lib/research-ideation/types";
import type { PaperDiscussionSharedContext } from "@/lib/paper-discussion/types";
import type { AuthContext } from "@/types/auth";
import { deepResearchErrorPayload } from "@/lib/deep-research/route-core";
import { clientAbortSignal, withPaperBilling } from "./billing";
import { readJson, requireUser, sendError, sendJson, type ProductRouteOptions } from "./http";

const VALID_SOURCES = new Set<string>(SEARCHABLE_ARTICLE_SOURCES);

// ---------------------------------------------------------------------------
// 研究构思 / 讨论的服务端结果缓存。
// 生成过程按 jobId 把每个 NDJSON 事件写入内存，前端切文章 / 切 tab / 刷新后
// 凭同一个 jobId 通过 gen-state 拉回全部已产出内容并继续轮询，直到 done。
// 这样浏览器断开只影响"这条流不再被消费"，绝不会中断后台生成或丢失结果。
// ---------------------------------------------------------------------------
type GenEvent = Record<string, unknown>;
type GenJob = {
  status: "running" | "done" | "error";
  events: GenEvent[];
  updatedAt: number;
  running: boolean;
  abort?: AbortController;
};
const genJobs = new Map<string, GenJob>();
const GEN_JOB_TTL_MS = 1000 * 60 * 60; // 缓存 1 小时，足够覆盖一次完整构思/讨论

function genJobIdFor(userId: string, jobId: string | undefined): string {
  return `${userId}:${jobId ?? "default"}`;
}

function getOrCreateGenJob(key: string): GenJob {
  const now = Date.now();
  // 顺手清理过期任务，避免长期运行内存膨胀
  if (genJobs.size > 200) {
    for (const [k, job] of genJobs) if (now - job.updatedAt > GEN_JOB_TTL_MS) genJobs.delete(k);
  }
  let job = genJobs.get(key);
  if (!job) {
    job = { status: "running", events: [], updatedAt: now, running: false };
    genJobs.set(key, job);
  }
  return job;
}

function recordGenEvent(job: GenJob, event: GenEvent) {
  job.events.push(event);
  job.updatedAt = Date.now();
  // 单任务最多保留 5000 帧，防止异常长输出撑爆内存
  if (job.events.length > 5000) job.events.splice(0, job.events.length - 5000);
}

function isRemoteOrIdentifier(reference: string): boolean {
  return (
    reference.length === 0 ||
    /^https?:\/\//i.test(reference) ||
    /^(?:doi:\s*)?10\.\d{4,9}\/\S+$/i.test(reference)
  );
}

function authorizeReference(auth: AuthContext, reference: string): string | { status: 403; message: string } {
  if (isRemoteOrIdentifier(reference) || !path.isAbsolute(reference)) return reference;
  try {
    return resolveProvisioningPath(auth, reference);
  } catch {
    return { status: 403, message: "Path access denied" };
  }
}

function sendText(reply: FastifyReply, message: string, status: number) {
  return reply.code(status).type("text/plain; charset=utf-8").send(message);
}

function sendNdjson(reply: FastifyReply, stream: ReadableStream<Uint8Array>) {
  reply.header("Content-Type", "application/x-ndjson");
  reply.header("Cache-Control", "no-cache");
  return reply.send(Readable.fromWeb(stream as unknown as import("node:stream/web").ReadableStream));
}

function paperFailure(reply: FastifyReply, error: unknown, fallback: string, asText: boolean) {
  const payload = deepResearchErrorPayload(error, fallback);
  if (payload.status === 402) return sendError(reply, payload.body.error, 402);
  const message = error instanceof Error ? error.message : fallback;
  return asText ? sendText(reply, message, 500) : sendError(reply, message, 500);
}

type ArticleBody = {
  id?: string;
  title?: string;
  authors?: unknown;
  publishedDate?: string;
  source?: string;
  abstract?: string;
  url?: string;
};

async function loadPaperContext(
  auth: AuthContext,
  article: ArticleBody,
  visionCapable: boolean,
) {
  const reference = authorizeReference(auth, typeof article.url === "string" ? article.url : "");
  if (typeof reference !== "string") return reference;
  const authorized = { ...article, url: reference };
  const contextArticle = {
    id: authorized.id || "",
    title: authorized.title || "",
    authors: Array.isArray(authorized.authors) ? authorized.authors.filter((item): item is string => typeof item === "string") : [],
    publishedDate: authorized.publishedDate || "",
    source: authorized.source || "",
    abstract: authorized.abstract || "",
  };
  const paperContext = await buildPaperModelContext(authorized as PaperArticleRef, visionCapable);
  return { contextArticle, paperContext, authorized };
}

export const paperStudyPlugin: FastifyPluginAsync<ProductRouteOptions> = async (app, options) => {
  app.post("/api/paper-study/search", async (request, reply) => {
    try {
      const body = await readJson<{
        keywords?: unknown;
        maxResults?: unknown;
        dateFrom?: string;
        dateTo?: string;
        sources?: unknown;
      }>(request);
      const keywordList = Array.isArray(body.keywords) ? body.keywords : [];
      const requestedSources: ArticleSource[] | undefined = Array.isArray(body.sources)
        ? (body.sources.filter((source: string) => VALID_SOURCES.has(source)) as ArticleSource[])
        : undefined;
      const effectiveSources: ArticleSource[] | undefined = keywordList.length === 0
        ? ["huggingface"]
        : (requestedSources && requestedSources.length > 0 ? requestedSources : undefined);

      if (keywordList.length === 0 && effectiveSources?.every((source) => source !== "huggingface")) {
        return sendError(reply, "Keywords are required for non-HuggingFace search", 400);
      }

      const result = await searchArticles({
        keywords: keywordList,
        maxResults: typeof body.maxResults === "number" ? Math.min(body.maxResults, 30) : 10,
        dateFrom: body.dateFrom || undefined,
        dateTo: body.dateTo || undefined,
        sources: effectiveSources,
      });
      return sendJson(reply, 200, result);
    } catch (error) {
      request.log.error({ err: error }, "paper study search failed");
      return sendError(reply, error instanceof Error ? error.message : "Search failed", 500);
    }
  });

  app.post("/api/paper-study/expand-query", async (request, reply) => {
    const auth = await requireUser(options, request, reply);
    if (!auth) return;
    try {
      return await withPaperBilling(auth.user.id, "搜索", clientAbortSignal(request), async (settle) => {
        const { question, llmProvider, llmModel } = await readJson<{
          question?: unknown;
          llmProvider?: string;
          llmModel?: string;
        }>(request);
        if (!question || typeof question !== "string" || !question.trim()) {
          return sendError(reply, "A non-empty question is required", 400);
        }
        if (!isAIAvailable()) {
          return sendError(reply, "AI is not configured. Please set DEEPSEEK_API_KEY in .env.local.", 503);
        }
        const { model } = llmProvider && llmModel
          ? getModelFromOverride(llmProvider, llmModel)
          : { model: await getConfiguredModel() };
        const { text } = await generateText({
          model,
          system: buildQueryExpansionPrompt(),
          prompt: question.trim(),
          abortSignal: clientAbortSignal(request),
        });
        const jsonMatch = text.match(/\{[\s\S]*\}/);
        if (!jsonMatch) return sendError(reply, "Failed to parse AI response", 500);
        const parsed = JSON.parse(jsonMatch[0]) as { keywords?: unknown; query?: unknown };
        const keywords: string[] = Array.isArray(parsed.keywords)
          ? parsed.keywords
              .filter((keyword): keyword is string => typeof keyword === "string" && keyword.trim() !== "")
              .map((keyword) => keyword.trim())
              .slice(0, MAX_EXPANDED_KEYWORDS)
          : [];
        const query = typeof parsed.query === "string" ? parsed.query.trim() : question.trim();
        if (keywords.length === 0) {
          return sendError(reply, "AI could not extract keywords from the question", 500);
        }
        return sendJson(reply, 200, { keywords, query, credits: await settle() });
      });
    } catch (error) {
      request.log.error({ err: error }, "query expansion failed");
      return paperFailure(reply, error, "Query expansion failed", false);
    }
  });

  app.post("/api/paper-study/summarize", async (request, reply) => {
    const auth = await requireUser(options, request, reply);
    if (!auth) return;
    try {
      return await withPaperBilling(auth.user.id, "总结", clientAbortSignal(request), async (settle) => {
        const { articles, llmProvider, llmModel } = await readJson<{
          articles?: unknown;
          llmProvider?: string;
          llmModel?: string;
        }>(request);
        if (!articles || !Array.isArray(articles) || articles.length === 0) {
          return sendError(reply, "At least one article is required", 400);
        }
        if (!isAIAvailable()) {
          return sendError(reply, "AI is not configured. Please set DEEPSEEK_API_KEY in .env.local.", 503);
        }
        const { model } = llmProvider && llmModel
          ? getModelFromOverride(llmProvider, llmModel)
          : { model: await getConfiguredModel() };
        const abortSignal = clientAbortSignal(request);
        const systemPrompt = buildPaperSummarizationPrompt(trimArticlesForLLM(articles));
        const result = await generateText({
          model,
          system: `${systemPrompt}\n\n请直接输出完整正文，不要把输出预算花在内部推理上；每个章节都要写完，避免句子中途截断。`,
          prompt: "Please analyze and summarize all the papers listed above.",
          maxOutputTokens: 16384,
          abortSignal,
        });
        let text = result.text.trim();
        if (result.finishReason === "length" && !abortSignal?.aborted) {
          text = await continueTruncatedResponse({
            model,
            systemPrompt,
            originalPrompt: "Please analyze and summarize all the papers listed above.",
            partialResponse: text,
            continuationTokens: 8192,
            abortSignal,
          });
        }
        return sendJson(reply, 200, { summary: text, credits: await settle() });
      });
    } catch (error) {
      request.log.error({ err: error }, "paper study summarize failed");
      return paperFailure(reply, error, "Summarization failed", false);
    }
  });

  // 单篇文献全文总结：优先抓全文（含图表信息）再喂给模型；全文不可得时退回摘要，
  // 并在返回值里标注 basis，前端如实展示。从 main 分支搬运。
  app.post("/api/paper-study/summarize-full", async (request, reply) => {
    const auth = await requireUser(options, request, reply);
    if (!auth) return;
    try {
      return await withPaperBilling(auth.user.id, "总结", clientAbortSignal(request), async (settle) => {
        const { article, llmProvider, llmModel } = await readJson<{
          article?: ArticleBody;
          llmProvider?: string;
          llmModel?: string;
        }>(request);
        if (!article || typeof article.title !== "string" || !article.title) {
          return sendError(reply, "缺少文献数据", 400);
        }
        const reference = authorizeReference(auth, typeof article.url === "string" ? article.url : "");
        if (typeof reference !== "string") return sendError(reply, reference.message, reference.status);
        if (!isAIAvailable()) {
          return sendError(reply, "AI is not configured. Please set DEEPSEEK_API_KEY in .env.local.", 503);
        }

        const content = await extractPaperFullContent({
          id: article.id || "",
          url: reference,
          pdfUrl: (article as { pdfUrl?: string }).pdfUrl,
          source: (article.source || "") as PaperArticleRef["source"],
        }, 30_000);
        const fullText = (content.fullText || "").trim();
        const abstract = typeof article.abstract === "string" ? article.abstract : "";
        const basis = fullText ? "full" : "abstract";
        const contextText = fullText || abstract;
        if (!contextText) {
          return sendError(reply, "该文献既没有全文也没有摘要，无法总结", 422);
        }

        const articleInfo = {
          title: article.title,
          authors: Array.isArray(article.authors)
            ? article.authors.filter((item): item is string => typeof item === "string")
            : [],
          publishedDate: article.publishedDate || "",
          source: article.source || "",
          abstract,
        };
        const { model } = llmProvider && llmModel
          ? getModelFromOverride(llmProvider, llmModel)
          : { model: await getConfiguredModel() };
        const baseSystemPrompt =
          buildPaperQuickSummaryPrompt(articleInfo, contextText, content.figures ?? []) +
          "\n\n请把关键结论、关键数字、核心创新点与主要局限用 Markdown 加粗语法 **...** 标出；其余内容保持普通文字。";
        // 推理型模型会把输出预算消耗在内部思考上，导致正文只写一段就断句。
        const systemPrompt =
          `${baseSystemPrompt}\n\n重要：直接输出完整正文，不要把 token 预算花在内部推理上；` +
          "每个章节都要写完并保持句子完整，不要在中途停止。";
        const abortSignal = clientAbortSignal(request);
        const result = await generateText({
          model,
          system: systemPrompt,
          prompt: "请基于以上完整内容输出结构化中文总结。",
          maxOutputTokens: 16384,
          abortSignal,
        });
        let text = result.text.trim();
        if (result.finishReason === "length" && !abortSignal?.aborted) {
          text = await continueTruncatedResponse({
            model,
            systemPrompt: baseSystemPrompt,
            originalPrompt: "请基于以上完整内容输出结构化中文总结。",
            partialResponse: text,
            continuationTokens: 8192,
            abortSignal,
          });
        }
        return sendJson(reply, 200, { summary: text, basis, credits: await settle() });
      });
    } catch (error) {
      request.log.error({ err: error }, "paper full summary failed");
      return paperFailure(reply, error, "Summarization failed", false);
    }
  });

  app.post("/api/paper-study/ideate", async (request, reply) => streamDiscussion(request, reply, options, "研究构思", "ideate"));
  app.post("/api/paper-study/discuss", async (request, reply) => streamDiscussion(request, reply, options, "讨论", "discuss"));

  // 前端切页/切文章/刷新后凭 jobId 拉回已产出的全部事件并继续轮询，直到 done。
  app.get("/api/paper-study/gen-state", async (request, reply) => {
    const auth = await requireUser(options, request, reply);
    if (!auth) return;
    const jobId = (request.query as { jobId?: string } | undefined)?.jobId ?? "";
    if (!jobId) return sendJson(reply, 200, { status: "missing", events: [] });
    const job = genJobs.get(genJobIdFor(auth.user.id, jobId));
    if (!job) return sendJson(reply, 200, { status: "missing", events: [] });
    return sendJson(reply, 200, { status: job.status, events: job.events });
  });

  // 用户主动停止：中止后台生成（若仍在跑），并立即把状态写成 done，
  // 避免下次拉状态时仍显示"进行中"。
  app.post("/api/paper-study/gen-stop", async (request, reply) => {
    const auth = await requireUser(options, request, reply);
    if (!auth) return;
    const body = await readJson<{ jobId?: string }>(request);
    const jobId = body.jobId ?? "";
    if (jobId) {
      const job = genJobs.get(genJobIdFor(auth.user.id, jobId));
      if (job) {
        job.abort?.abort();
        if (job.status === "running") job.status = "done";
        job.running = false;
        job.abort = undefined;
        job.updatedAt = Date.now();
      }
    }
    return sendJson(reply, 200, { ok: true });
  });

  // Retired UIMessage chat endpoints (I7). SPA uses discuss/ideate NDJSON instead.
  const gone = async (_request: FastifyRequest, reply: FastifyReply) =>
    sendError(reply, "The legacy paper-study UIMessage chat endpoint has been removed.", 410);
  app.post("/api/paper-study/chat", gone);
  app.post("/api/paper-study/note-chat", gone);
};

async function streamDiscussion(
  request: FastifyRequest,
  reply: FastifyReply,
  options: ProductRouteOptions,
  label: string,
  kind: "ideate" | "discuss",
) {
  const auth = await requireUser(options, request, reply);
  if (!auth) return;
  // 生成本身用独立的 job abort，不监听客户端断连——这样浏览器切文章/切 tab/
  // 刷新断开连接时后台仍继续跑完并写入缓存；账单会话也跟随该信号（停止即中断）。
  try {
    // 先读一次 body 拿到 jobId（withPaperBilling 内部还会再读，Fastify 已缓存原始 body）。
    const preBody = await readJson<{ jobId?: string }>(request);
    const jobKey = genJobIdFor(auth.user.id, preBody.jobId);
    const job = getOrCreateGenJob(jobKey);
    // 复用已有任务：同 jobId 正在跑就不重复发起，直接把缓存回放给新连接。
    const isOwner = !job.running;
    const jobController = isOwner ? new AbortController() : job.abort!;
    if (isOwner) {
      job.abort = jobController;
      job.running = true;
      job.status = "running";
      job.events = [];
      job.updatedAt = Date.now();
    }
    const signal = jobController.signal;

    return await withPaperBilling(auth.user.id, label, signal, async (settle) => {
      const body = preBody as typeof preBody & {
        article?: ArticleBody; mode?: string; locale?: string; userSeed?: string;
        llmProvider?: string; llmModel?: string;
      };
      const article = body.article;
      const mode = body.mode ?? "quick";
      const locale = body.locale ?? "en";
      if (!article || !article.title) return sendText(reply, "Missing article data", 400);
      if (mode !== "quick" && mode !== "full") {
        return sendText(reply, "Invalid mode, must be 'quick' or 'full'", 400);
      }
      const reference = authorizeReference(auth, typeof article.url === "string" ? article.url : "");
      if (typeof reference !== "string") return sendError(reply, reference.message, reference.status);
      if (!isAIAvailable()) {
        return sendText(reply, "AI is not configured. Please set DEEPSEEK_API_KEY in .env.local.", 503);
      }

      let providerId: string;
      let modelId: string | undefined;
      let model;
      if (body.llmProvider && body.llmModel) {
        const override = getModelFromOverride(body.llmProvider, body.llmModel);
        model = override.model;
        providerId = body.llmProvider;
        modelId = body.llmModel;
      } else {
        const configured = await getConfiguredModelWithProvider();
        model = configured.model;
        providerId = configured.providerId;
        modelId = configured.modelId;
      }
      const visionCapable = !billingGate.isEnforced() && modelSupportsVision(providerId, modelId);
      const withVision = await loadPaperContext(auth, { ...article, url: reference }, visionCapable);
      if (!("contextArticle" in withVision)) return sendError(reply, withVision.message, withVision.status);

      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          let streamOpen = true;
          // 事件先写服务端缓存（供切页回来恢复），再尝试推给当前连接。
          // 客户端已断开时 enqueue 会抛 ERR_INVALID_STATE —— 吞掉即可，生成不中断。
          const enqueue = (value: unknown) => {
            if (!streamOpen) return;
            try {
              const event = value as GenEvent;
              if (!isOwner) return; // 非 owner 连接只回放缓存，不重复记录事件
              recordGenEvent(job, event);
              controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
            } catch {
              streamOpen = false;
            }
          };
          // 阶段开始 / 增量文本 / 阶段完成三种事件走同一个 NDJSON 流，
          // 前端据此逐字追加渲染，实现"边生成边看到内容"。
          const emitStreamEvent = (event: IdeationStreamEvent | DiscussionStreamEvent) => {
            if (event.type === "stage_start") {
              enqueue({ type: "gen_stage_start", stageId: event.stageId, roleId: event.roleId });
            } else if (event.type === "delta") {
              enqueue({ type: "gen_delta", text: event.text });
            } else {
              enqueue(event.turn);
            }
          };
          const closeStream = () => {
            if (!streamOpen) return;
            streamOpen = false;
            try { controller.close(); } catch { /* 已关闭 */ }
          };
          try {
            if (!isOwner) {
              // 同 jobId 已有生成在跑/已完成：把缓存里的事件原样回放给这条新连接，
              // 不重复发起 LLM、不重复扣费。前端据此重建进度并继续轮询 gen-state。
              for (const event of job.events) {
                if (!streamOpen) break;
                controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
              }
              closeStream();
              return;
            }

            const pages = (withVision.paperContext.paperContent ?? [])
              .filter((part) => part.type === "image")
              .map((part) => ({ pageNumber: part.pageNumber, data: part.data, mimeType: part.mimeType }));
            if (pages.length > 0) enqueue({ type: "paper_pages", pages });

            if (kind === "ideate") {
              const context: IdeationSharedContext = {
                article: withVision.contextArticle,
                userSeed: body.userSeed || undefined,
                supportsVision: visionCapable,
                locale,
                mode,
                paperContent: withVision.paperContext.paperContent,
                retrievedEvidence: withVision.paperContext.retrievedEvidence,
              };
              const turns = await runFullIdeation(context, model, emitStreamEvent, signal);
              if (!signal.aborted && turns.length > 0 && turns.every((turn) => !turn.error)) {
                const credits = await settle();
                if (credits !== undefined) enqueue({ type: "billing_usage", credits });
              }
              job.status = "done";
              job.running = false;
              job.abort = undefined;
            } else {
              const context: PaperDiscussionSharedContext = {
                article: withVision.contextArticle,
                supportsVision: visionCapable,
                locale,
                mode,
                paperContent: withVision.paperContext.paperContent,
                retrievedEvidence: withVision.paperContext.retrievedEvidence,
              };
              const turns = await runFullPaperDiscussion(context, model, emitStreamEvent, signal);
              if (!signal.aborted && turns.length > 0 && turns.every((turn) => !turn.error)) {
                const credits = await settle();
                if (credits !== undefined) enqueue({ type: "billing_usage", credits });
              }
              job.status = "done";
              job.running = false;
              job.abort = undefined;
            }
            job.updatedAt = Date.now();
            closeStream();
          } catch (error) {
            // 生成异常：写进缓存并优雅关闭，绝不 controller.error（那会变成 500 network error）。
            job.status = "error";
            job.running = false;
            job.abort = undefined;
            job.updatedAt = Date.now();
            if (!signal.aborted) {
              recordGenEvent(job, { type: "gen_error", message: error instanceof Error ? error.message : String(error) });
              if (streamOpen) {
                try { controller.enqueue(encoder.encode(`${JSON.stringify({ type: "gen_error", message: error instanceof Error ? error.message : String(error) })}\n`)); } catch { /* 断开 */ }
              }
            }
            closeStream();
          }
        },
      });
      return sendNdjson(reply, stream);
    });
  } catch (error) {
    request.log.error({ err: error }, kind === "ideate" ? "research ideation failed" : "paper discussion failed");
    const fallback = kind === "ideate" ? "Ideation failed" : "Discussion failed";
    return paperFailure(reply, error, fallback, true);
  }
}
