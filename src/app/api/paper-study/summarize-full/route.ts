import { NextRequest, NextResponse } from "next/server";
import { generateText } from "ai";
import { getConfiguredModel, getModelFromOverride, isAIAvailable } from "@/lib/ai/provider";
import { paperBilling, type SettlePaperUsage } from "../paper-billing";
import { InsufficientCreditsError } from "@/lib/runtime/billing-contract/types";
import { buildPaperQuickSummaryPrompt } from "@/lib/ai/paper-prompts";
import { jsonError } from "@/lib/api-errors";
import { requireLocalReferenceAccess } from "@/lib/auth/local-reference";
import { extractPaperFullContent } from "../extract-paper-text";

/**
 * 单篇文献总结：优先抓全文（含图表信息）再喂给模型；
 * 全文不可得时退回摘要，并在返回值里标注 basis，前端如实展示。
 * 本地预览没有模型密钥时，把全文塞进远端 summarize 接口的 abstract 字段，
 * 这样无需改线上部署也能让远端模型基于全文总结。
 */
async function summarizeFull(req: NextRequest, settle: SettlePaperUsage) {
  try {
    const body = (await req.json()) as {
      article?: Record<string, unknown>;
      llmProvider?: string;
      llmModel?: string;
    };
    const article = body.article;
    if (!article || typeof article.title !== "string" || !article.title) {
      return jsonError("缺少文献数据", 400);
    }

    const access = await requireLocalReferenceAccess(
      req,
      typeof article.url === "string" ? article.url : "",
    );
    if (access instanceof NextResponse) return access;

    const ref = {
      id: typeof article.id === "string" ? article.id : "",
      url: access.canonicalReference,
      pdfUrl: typeof article.pdfUrl === "string" ? article.pdfUrl : undefined,
      source: (typeof article.source === "string" ? article.source : "") as Parameters<
        typeof extractPaperFullContent
      >[0]["source"],
    };
    const content = await extractPaperFullContent(ref, 30_000);
    const fullText = (content.fullText || "").trim();
    const abstract = typeof article.abstract === "string" ? article.abstract : "";
    const basis = fullText ? "full" : "abstract";
    const contextText = fullText || abstract;

    if (!contextText) {
      return jsonError("该文献既没有全文也没有摘要，无法总结", 422);
    }

    const articleInfo = {
      title: article.title,
      authors: Array.isArray(article.authors) ? article.authors.map(String) : [],
      publishedDate: typeof article.publishedDate === "string" ? article.publishedDate : "",
      source: ref.source,
      abstract,
    };

    if (!isAIAvailable()) {
      return jsonError("AI 未配置，暂时无法生成总结。", 503);
    }

    const { model } = body.llmProvider && body.llmModel
      ? getModelFromOverride(body.llmProvider, body.llmModel)
      : { model: await getConfiguredModel() };

    const systemPrompt =
      buildPaperQuickSummaryPrompt(articleInfo, contextText, content.figures ?? []) +
      "\n\n请把关键结论、关键数字、核心创新点与主要局限用 Markdown 加粗语法 **...** 标出；其余内容保持普通文字。";

    const { text } = await generateText({
      model,
      system: systemPrompt,
      prompt: "请基于以上完整内容输出结构化中文总结。",
      maxOutputTokens: 8192,
      abortSignal: req.signal,
    });

    return NextResponse.json({ summary: text, basis, credits: await settle() });
  } catch (error) {
    if (error instanceof InsufficientCreditsError) throw error;
    console.error("Paper full summary error:", error);
    const message = error instanceof Error ? error.message : "总结失败";
    return jsonError(message, 500);
  }
}

export async function POST(request: NextRequest) {
  return paperBilling(request, "总结", settle => summarizeFull(request, settle));
}
