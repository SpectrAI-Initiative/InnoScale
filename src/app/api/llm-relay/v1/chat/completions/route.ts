import { NextRequest } from "next/server";
import { generateViaRemoteModel, remoteAgentConfigured } from "@/lib/ai/remote-agent-proxy";

export const runtime = "nodejs";

/**
 * 本地预览专用的 OpenAI 兼容中继。
 *
 * main 的 provider 在「没有本地 key 但配了线上会话」时会把 baseURL 指向
 * /api/llm-relay/v1，但上游并没有这个路由，导致服务端模型调用直接 404。
 * 这里把 OpenAI 格式的请求折成一次线上 Agent 调用，再包装回 OpenAI 响应，
 * 让 Deep Research / 文献库等服务端调用也能复用线上模型。
 */

type RelayMessage = {
  role?: string;
  content?: unknown;
};

function textFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object") {
          const record = part as { type?: unknown; text?: unknown; content?: unknown };
          if (typeof record.text === "string") return record.text;
          if (typeof record.content === "string") return record.content;
        }
        return "";
      })
      .join("\n");
  }
  return "";
}

function buildPrompt(messages: RelayMessage[]): { system: string; prompt: string } {
  const systemLines: string[] = [];
  const promptLines: string[] = [];
  for (const message of messages) {
    const text = textFromContent(message.content).trim();
    if (!text) continue;
    if (message.role === "system") {
      systemLines.push(text);
    } else {
      const role = message.role === "assistant" ? "助手" : message.role === "tool" ? "工具" : "用户";
      promptLines.push(`${role}：${text}`);
    }
  }
  return { system: systemLines.join("\n\n"), prompt: promptLines.join("\n\n") };
}

export async function POST(req: NextRequest) {
  // 仅本地预览可用；生产环境即使路径公开也不会转发到线上账号。
  if (!remoteAgentConfigured()) {
    return new Response("Local model relay is not available", { status: 503 });
  }

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return new Response("请求体不是合法 JSON", { status: 400 });
  }

  const messages = Array.isArray(body.messages) ? (body.messages as RelayMessage[]) : [];
  const { system, prompt } = buildPrompt(messages);
  if (!prompt) {
    return new Response("消息内容为空", { status: 400 });
  }

  const model = typeof body.model === "string" ? body.model : "sci-reasoner-medium";
  const created = Math.floor(Date.now() / 1000);
  const id = `relay-${created}-${Math.random().toString(36).slice(2, 8)}`;

  try {
    const result = await generateViaRemoteModel({ system, prompt, locale: "zh-CN" });
    const usage = {
      prompt_tokens: result.inputTokens ?? 0,
      completion_tokens: result.outputTokens ?? 0,
      total_tokens: (result.inputTokens ?? 0) + (result.outputTokens ?? 0),
    };

    if (body.stream === true) {
      const encoder = new TextEncoder();
      const chunk = (delta: Record<string, unknown>, finishReason: string | null) =>
        `data: ${JSON.stringify({
          id,
          object: "chat.completion.chunk",
          created,
          model,
          choices: [{ index: 0, delta, finish_reason: finishReason }],
        })}\n\n`;

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(chunk({ role: "assistant", content: result.text }, null)));
          controller.enqueue(encoder.encode(chunk({}, "stop")));
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [], usage })}\n\n`));
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
        },
      });
      return new Response(stream, {
        headers: {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          "x-accel-buffering": "no",
        },
      });
    }

    return Response.json({
      id,
      object: "chat.completion",
      created,
      model,
      choices: [
        { index: 0, message: { role: "assistant", content: result.text }, finish_reason: "stop" },
      ],
      usage,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return new Response(message, {
      status: 502,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }
}
