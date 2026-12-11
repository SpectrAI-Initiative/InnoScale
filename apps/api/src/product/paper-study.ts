import { Readable } from "node:stream";
import path from "node:path";
import { generateText } from "ai";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { getConfiguredModel, getConfiguredModelWithProvider, getModelFromOverride, isAIAvailable } from "@/lib/ai/provider";
import { modelSupportsVision } from "@/lib/ai/models";
import { buildPaperSummarizationPrompt, buildQueryExpansionPrompt, MAX_EXPANDED_KEYWORDS } from "@/lib/ai/prompts";
import { buildPaperQuickSummaryPrompt } from "@/lib/ai/paper-prompts";
import { extractPaperFullContent } from "@/app/api/paper-study/extract-paper-content";
import { trimArticlesForLLM } from "@/lib/ai/paper-utils";
import { searchArticles, SEARCHABLE_ARTICLE_SOURCES, type ArticleSource } from "@/lib/article-search";
import { resolveProvisioningPath } from "@/lib/auth/workspace-roots";
import { billingGate } from "@/lib/runtime/billing-contract/default";
import { buildPaperModelContext } from "@/app/api/paper-study/paper-model-context";
import type { PaperArticleRef } from "@/app/api/paper-study/article-ref";
import { runFullIdeation } from "@/lib/research-ideation/orchestrator";
import { runFullPaperDiscussion } from "@/lib/paper-discussion/orchestrator";
import type { IdeationSharedContext, IdeationTurn } from "@/lib/research-ideation/types";
import type { DiscussionTurn, PaperDiscussionSharedContext } from "@/lib/paper-discussion/types";
import type { AuthContext } from "@/types/auth";
import { deepResearchErrorPayload } from "@/lib/deep-research/route-core";
import { clientAbortSignal, withPaperBilling } from "./billing";
import { readJson, requireUser, sendError, sendJson, type ProductRouteOptions } from "./http";

const VALID_SOURCES = new Set<string>(SEARCHABLE_ARTICLE_SOURCES);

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
        const { text } = await generateText({
          model,
          system: buildPaperSummarizationPrompt(trimArticlesForLLM(articles)),
          prompt: "Please analyze and summarize all the papers listed above.",
          maxOutputTokens: 8192,
          abortSignal: clientAbortSignal(request),
        });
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
        const systemPrompt =
          buildPaperQuickSummaryPrompt(articleInfo, contextText, content.figures ?? []) +
          "\n\n请把关键结论、关键数字、核心创新点与主要局限用 Markdown 加粗语法 **...** 标出；其余内容保持普通文字。";
        const { text } = await generateText({
          model,
          system: systemPrompt,
          prompt: "请基于以上完整内容输出结构化中文总结。",
          maxOutputTokens: 8192,
          abortSignal: clientAbortSignal(request),
        });
        return sendJson(reply, 200, { summary: text, basis, credits: await settle() });
      });
    } catch (error) {
      request.log.error({ err: error }, "paper full summary failed");
      return paperFailure(reply, error, "Summarization failed", false);
    }
  });

  app.post("/api/paper-study/ideate", async (request, reply) => streamDiscussion(request, reply, options, "研究构思", "ideate"));
  app.post("/api/paper-study/discuss", async (request, reply) => streamDiscussion(request, reply, options, "讨论", "discuss"));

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
  const signal = clientAbortSignal(request);
  try {
    return await withPaperBilling(auth.user.id, label, signal, async (settle) => {
      const body = await readJson<{
        article?: ArticleBody;
        mode?: string;
        locale?: string;
        userSeed?: string;
        llmProvider?: string;
        llmModel?: string;
      }>(request);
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
          const enqueue = (value: unknown) => {
            controller.enqueue(encoder.encode(`${JSON.stringify(value)}\n`));
          };
          try {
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
              const turns = await runFullIdeation(context, model, (turn: IdeationTurn) => enqueue(turn), signal);
              if (!signal.aborted && turns.length > 0 && turns.every((turn) => !turn.error)) {
                const credits = await settle();
                if (credits !== undefined) enqueue({ type: "billing_usage", credits });
              }
            } else {
              const context: PaperDiscussionSharedContext = {
                article: withVision.contextArticle,
                supportsVision: visionCapable,
                locale,
                mode,
                paperContent: withVision.paperContext.paperContent,
                retrievedEvidence: withVision.paperContext.retrievedEvidence,
              };
              const turns = await runFullPaperDiscussion(context, model, (turn: DiscussionTurn) => enqueue(turn), signal);
              if (!signal.aborted && turns.length > 0 && turns.every((turn) => !turn.error)) {
                const credits = await settle();
                if (credits !== undefined) enqueue({ type: "billing_usage", credits });
              }
            }
            controller.close();
          } catch (error) {
            if (signal.aborted) {
              controller.close();
              return;
            }
            controller.error(error);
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
