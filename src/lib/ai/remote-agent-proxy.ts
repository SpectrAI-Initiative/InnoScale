import { resolveRuntimeModel } from "@/lib/ai/models";
import { NextRequest } from "next/server";
import {
  buildDiscussionDemo,
  buildIdeationDemo,
  insightDemoModeEnabled,
  toNdjson,
} from "@/lib/ai/insight-demo-data";

/**
 * Local verification only: when the local LLM credential is a placeholder,
 * forward the agent chat stream to the real online Innoscale backend using a
 * local-only session. No credentials are stored in source code.
 */

type RemoteConfig = {
  baseUrl: string;
  /** Pre-issued application session Cookie header value (not a password). */
  cookie: string;
  workspaceId: string;
};

let cachedCookie = "";
let cachedCookieAt = 0;
let cachedCwd = "";
/** Set when the upstream rejected the configured cookie twice in a row. */
let authFailed = false;

/** True when the last upstream call failed authentication (cookie expired). */
export function remoteAgentAuthFailed(): boolean {
  return authFailed;
}

export function shouldUseRemoteAgent(): boolean {
  return Boolean(
    process.env.REMOTE_AGENT_COOKIE?.trim() &&
      process.env.REMOTE_AGENT_WORKSPACE_ID,
  );
}

/**
 * Local preview only. "ask" keeps the upstream agent read-only so clicking
 * around the local UI can never modify the online workspace or start jobs.
 * Set REMOTE_AGENT_MODE=agent when you explicitly want tools to run remotely.
 */
function remoteAgentMode(): "ask" | "agent" {
  return process.env.REMOTE_AGENT_MODE === "agent" ? "agent" : "ask";
}

/**
 * True when a real model credential is present locally. In that case the
 * local server must call the provider directly instead of proxying upstream.
 */
export function hasLocalModelKey(): boolean {
  const key = process.env.DEEPSEEK_API_KEY?.trim();
  if (!key) return false;
  return !(key === "none" || key.startsWith("ssm:"));
}

/** Local preview can use the remote model without exposing its cookie to the browser. */
export function remoteAgentConfigured(): boolean {
  return localPreviewEnabled() && shouldUseRemoteAgent() && !hasLocalModelKey();
}

/**
 * Local preview mode: a dev server, or a production build that was explicitly
 * started with LOCAL_PREVIEW=1 while auth is disabled. The remote model proxy
 * must never be reachable from a real deployment.
 */
export function localPreviewEnabled(): boolean {
  if (process.env.NODE_ENV !== "production") return true;
  return (
    process.env.LOCAL_PREVIEW === "1" &&
    process.env.AUTH_MODE === "disabled"
  );
}

/**
 * 远端文件代理是否启用。这是本地验证专用能力：生产环境默认关闭，
 * 必须显式设置 REMOTE_AGENT_FILE_PROXY=1 才会开启。
 *
 * 原因：代理使用固定的远端账号凭据读取文件，若在生产开启，
 * 会让「本地鉴权失败」的请求绕过归属校验去读远端工作区，构成越权风险。
 */
export function shouldProxyRemoteFiles(): boolean {
  return shouldUseRemoteAgent() && process.env.REMOTE_AGENT_FILE_PROXY === "1";
}

/**
 * 校验交给远端代理的路径：必须是绝对路径，且不含 .. 穿越段。
 * 远端同名 API 会做基于其自身工作区的归属校验，这里再加一层本地防穿越。
 */
function isValidRemoteProxyPath(filePath: string): boolean {
  if (!filePath.startsWith("/")) return false;
  return !filePath.split("/").some((segment) => segment === "..");
}

/**
 * 本地验证模式：Agent 实际在远端工作区执行，生成的文件只存在于远端磁盘。
 * 右侧预览的 /api/files/* 若只读本地磁盘会因路径不在本地工作区而 403/ENOENT。
 * 这里把文件读取转发到远端同名 API（复用远端登录 Cookie），使 md/pdf/图片等
 * 交付物能被正常打开。远端不可用时返回 null，由调用方回退本地逻辑。
 */
export async function proxyRemoteFileRequest(
  endpoint: "read" | "raw" | "browse",
  filePath: string,
): Promise<Response | null> {
  if (!shouldProxyRemoteFiles() || !isValidRemoteProxyPath(filePath)) return null;
  const cfg = getRemoteConfig();
  if (!cfg) return null;

  const url = `${cfg.baseUrl}/api/files/${endpoint}?path=${encodeURIComponent(filePath)}`;
  const send = (authCookie: string) =>
    fetch(url, {
      headers: { cookie: authCookie },
      cache: "no-store",
      signal: AbortSignal.timeout(15_000),
    });

  try {
    let cookie = await getCookie(cfg);
    let upstream = await send(cookie);
    if (upstream.status === 401 || upstream.status === 403) {
      cookie = await getCookie(cfg, true);
      upstream = await send(cookie);
    }
    if (!upstream.ok || !upstream.body) return null;
    return new Response(upstream.body, {
      status: upstream.status,
      headers: {
        "content-type": upstream.headers.get("content-type") || "application/json; charset=utf-8",
      },
    });
  } catch {
    return null;
  }
}

/**
 * Local verification only: upload a file to the ONLINE workspace so the remote
 * Agent (whose cwd lives on the server) can actually read and analyse it.
 * Without this, files uploaded to the local workspace are invisible upstream.
 * Returns the online file path, or null when remote upload is unavailable.
 */
export async function uploadFileToRemoteWorkspace(
  file: File,
): Promise<{ path: string } | null> {
  if (!shouldUseRemoteAgent()) return null;
  const cfg = getRemoteConfig();
  if (!cfg) return null;
  // Target the online workspace's own cwd (not the local folder path).
  let folderPath: string;
  try {
    const cookie = await getCookie(cfg);
    folderPath = await getRemoteCwd(cfg, cookie);
  } catch {
    return null;
  }
  if (!isValidRemoteProxyPath(folderPath)) return null;

  const send = (authCookie: string) => {
    const form = new FormData();
    form.append("file", file);
    form.append("targetDir", folderPath);
    return fetch(`${cfg.baseUrl}/api/files/upload`, {
      method: "POST",
      headers: { cookie: authCookie },
      body: form,
      cache: "no-store",
      signal: AbortSignal.timeout(20_000),
    });
  };

  try {
    let cookie = await getCookie(cfg);
    let upstream = await send(cookie);
    if (upstream.status === 401 || upstream.status === 403) {
      cookie = await getCookie(cfg, true);
      upstream = await send(cookie);
    }
    if (!upstream.ok) return null;
    const data = (await upstream.json()) as { path?: string };
    return data.path ? { path: data.path } : null;
  } catch {
    return null;
  }
}

/**
 * Local verification only: run a plain system/user prompt against the real
 * online model (via the online Agent endpoint) and return the assembled text.
 * Used by the local OpenAI-compatible relay so server-side callers such as
 * Deep Research can reach a working model when the local key is a placeholder.
 */
export async function generateViaRemoteModel(params: {
  system?: string;
  prompt: string;
  locale?: string;
}): Promise<{ text: string; inputTokens?: number; outputTokens?: number }> {
  const cfg = getRemoteConfig();
  if (!cfg) throw new Error("远程模型未配置");

  const messages: Array<{ role: string; parts: Array<{ type: string; text: string }> }> = [];
  if (params.system) {
    messages.push({ role: "system", parts: [{ type: "text", text: params.system }] });
  }
  messages.push({ role: "user", parts: [{ type: "text", text: params.prompt }] });

  const send = (authCookie: string, cwd: string) =>
    fetch(`${cfg.baseUrl}/api/agent`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "text/event-stream",
        cookie: authCookie,
      },
      body: JSON.stringify({
        messages,
        workspaceId: cfg.workspaceId,
        cwd,
        uiLocale: params.locale || "en",
      }),
      cache: "no-store",
    });

  let cookie = await getCookie(cfg);
  let cwd = await getRemoteCwd(cfg, cookie);
  let upstream = await send(cookie, cwd);
  if (upstream.status === 401 || upstream.status === 403) {
    cookie = await getCookie(cfg, true);
    cachedCwd = "";
    cwd = await getRemoteCwd(cfg, cookie);
    upstream = await send(cookie, cwd);
  }
  if (!upstream.ok || !upstream.body) {
    const detail = await upstream.text().catch(() => "");
    throw new Error(`远程模型 HTTP ${upstream.status}：${detail.slice(0, 300)}`);
  }

  const reader = upstream.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let text = "";
  let streamError = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() || "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;
      const raw = trimmed.slice(5).trim();
      if (!raw || raw === "[DONE]") continue;
      try {
        const evt = JSON.parse(raw) as {
          type?: string;
          delta?: string;
          errorText?: string;
        };
        if (evt.type === "text-delta" && typeof evt.delta === "string") {
          text += evt.delta;
        } else if (evt.type === "error" && typeof evt.errorText === "string") {
          streamError = evt.errorText;
        }
      } catch {
        // ignore non-json events
      }
    }
  }
  if (streamError) throw new Error(streamError);
  return { text };
}

/**
 * Local verification only: replay a JSON request against the SAME endpoint on
 * the online deployment. Paper-study features (summarize, query expansion) call
 * the model server-side, so without a local DEEPSEEK_API_KEY they returned a
 * "not configured" error even though the preview has a working model upstream.
 * Returns null when the proxy is not enabled or the upstream call fails, so the
 * caller can fall back to its own error path.
 */
export async function proxyRemoteJson(
  path: string,
  body: unknown,
  timeoutMs = 90_000,
): Promise<Record<string, unknown> | null> {
  if (!remoteAgentConfigured()) return null;
  const cfg = getRemoteConfig();
  if (!cfg) return null;

  const send = (authCookie: string) =>
    fetch(`${cfg.baseUrl}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: authCookie },
      body: JSON.stringify(body),
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
    });

  try {
    let cookie = await getCookie(cfg);
    let upstream = await send(cookie);
    if (upstream.status === 401 || upstream.status === 403) {
      cookie = await getCookie(cfg, true);
      upstream = await send(cookie);
    }
    if (!upstream.ok) {
      const detail = await upstream.text().catch(() => "");
      console.error(
        `Remote JSON proxy ${path} failed: HTTP ${upstream.status} ${detail.slice(0, 200)}`,
      );
      return null;
    }
    const data = (await upstream.json()) as unknown;
    return data && typeof data === "object" ? (data as Record<string, unknown>) : null;
  } catch (error) {
    console.error(`Remote JSON proxy ${path} error:`, error);
    return null;
  }
}

function getRemoteConfig(): RemoteConfig | null {
  const cookie = process.env.REMOTE_AGENT_COOKIE?.trim();
  const workspaceId = process.env.REMOTE_AGENT_WORKSPACE_ID;
  if (!cookie || !workspaceId) return null;
  return {
    baseUrl: (process.env.REMOTE_AGENT_BASE_URL || "http://innoscale.cn").replace(/\/$/, ""),
    cookie,
    workspaceId,
  };
}

async function login(cfg: RemoteConfig): Promise<string> {
  // Password login was removed; operators must supply a fresh session Cookie
  // obtained after Keycloak browser login (for local verification only).
  const cookie = cfg.cookie;
  if (!cookie) {
    throw new Error("REMOTE_AGENT_COOKIE is required (password login is disabled)");
  }

  cachedCookie = cookie;
  cachedCookieAt = Date.now();
  authFailed = false;
  return cookie;
}
async function getCookie(cfg: RemoteConfig, force = false): Promise<string> {
  if (!force && cachedCookie && Date.now() - cachedCookieAt < 30 * 60 * 1000) {
    return cachedCookie;
  }
  return login(cfg);
}

async function getRemoteCwd(cfg: RemoteConfig, cookie: string): Promise<string> {
  if (cachedCwd) return cachedCwd;
  const res = await fetch(
    `${cfg.baseUrl}/api/workspaces/${encodeURIComponent(cfg.workspaceId)}`,
    { headers: { cookie }, cache: "no-store" },
  );
  if (!res.ok) {
    // 会话过期时明确置位，让 /api/settings 下发 remoteModelAuthFailed，
    // 前端可提示「远程会话已过期」而不是笼统的 AI 不可用。
    if (res.status === 401 || res.status === 403) authFailed = true;
    throw new Error(`读取远程工作空间失败（HTTP ${res.status}）`);
  }
  const workspace = (await res.json()) as { folderPath?: string };
  if (!workspace.folderPath) {
    throw new Error("远程工作空间没有 folderPath");
  }
  cachedCwd = workspace.folderPath;
  return cachedCwd;
}

/**
 * Errors from this module are rendered verbatim in the chat bubble, so return
 * plain text: the AI SDK surfaces `response.text()` as the error message.
 */
function errorResponse(message: string, status = 502): Response {
  return new Response(message, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}

const COOKIE_EXPIRED_HINT =
  "本地预览使用的线上会话已失效（HTTP 401/403）。\n" +
  "处理方式：浏览器登录 http://innoscale.cn → DevTools → Network → 任意 /api 请求 → 复制完整 cookie → " +
  "更新 .env.local 里的 REMOTE_AGENT_COOKIE → 重启开发服务（Cookie 只能用于本地验证）。\n" +
  "或者在本机配置真实模型密钥 DEEPSEEK_API_KEY，本地将改为直连模型，不再依赖线上会话。";

export async function handleRemoteAgent(req: NextRequest): Promise<Response> {
  const cfg = getRemoteConfig();
  if (!cfg) {
    return errorResponse("远程 Agent 未配置", 503);
  }

  let incoming: Record<string, unknown>;
  try {
    incoming = (await req.json()) as Record<string, unknown>;
  } catch {
    return errorResponse("请求体不是合法 JSON", 400);
  }

  try {
    let cookie = await getCookie(cfg);
    const cwd = await getRemoteCwd(cfg, cookie);

    const payload: Record<string, unknown> = {
      ...incoming,
      workspaceId: cfg.workspaceId,
      cwd,
      // The local workspace path and local file data must never be sent upstream.
      // Default preview mode is read-only (see remoteAgentMode).
      mode: remoteAgentMode(),
    };
    // Local skill ids are not guaranteed to exist online; keep the plain agent mode.
    delete payload.skillId;
    delete payload.paramValues;
    delete payload.sessionCreatedAt;

    if (typeof payload.llmProvider === "string" && typeof payload.llmModel === "string") {
      const selection = resolveRuntimeModel(payload.llmProvider, payload.llmModel);
      payload.llmProvider = selection.providerId;
      payload.llmModel = selection.modelId;
    }

    // Conversation style is a local-only setting for now. Turn it into a
    // system message so the online agent applies it without a backend change.
    const style = payload.conversationStyle;
    delete payload.conversationStyle;
    if (typeof style === "string" && style.trim()) {
      const messages = Array.isArray(payload.messages) ? payload.messages : [];
      payload.messages = [
        {
          role: "system",
          parts: [
            {
              type: "text",
              text: `用户要求你遵循以下对话风格，请在本次及后续回复中始终遵守：\n${style.trim()}`,
            },
          ],
        },
        ...messages,
      ];
    }

    const send = (authCookie: string) =>
      fetch(`${cfg.baseUrl}/api/agent`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "text/event-stream",
          cookie: authCookie,
        },
        body: JSON.stringify(payload),
        signal: req.signal,
        cache: "no-store",
      });

    let upstream = await send(cookie);
    if (upstream.status === 401 || upstream.status === 403) {
      cookie = await getCookie(cfg, true);
      cachedCwd = "";
      const refreshedCwd = await getRemoteCwd(cfg, cookie);
      payload.cwd = refreshedCwd;
      upstream = await send(cookie);
    }

    if (upstream.status === 401 || upstream.status === 403) {
      // The configured cookie is stale and cannot be refreshed without a
      // browser login. Remember it so the settings UI can flag the state.
      authFailed = true;
      return errorResponse(COOKIE_EXPIRED_HINT, 401);
    }

    if (!upstream.ok || !upstream.body) {
      const detail = await upstream.text().catch(() => "");
      return errorResponse(
        `远程对话接口返回 HTTP ${upstream.status}。${detail.slice(0, 400)}`,
      );
    }

    return new Response(upstream.body, {
      status: 200,
      headers: {
        "content-type": upstream.headers.get("content-type") || "text/event-stream",
        "cache-control": "no-cache, no-transform",
        "x-accel-buffering": "no",
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return errorResponse(`远程 Agent 代理失败：${message}`);
  }
}

/**
 * Local verification only: prefer the REAL online model for paper-study
 * ideation/discussion (via the working LLM relay), and fall back to clearly
 * labelled local demo data only when the real call fails or times out.
 * Set INSIGHT_DEMO_MODE=0 to disable the demo fallback.
 */
const PAPER_STUDY_REAL_TIMEOUT_MS = 30_000;

const IDEATE_STAGES = [
  { stageId: "hypothesis_generation", roleId: "ideator" },
  { stageId: "feasibility_review", roleId: "feasibility_checker" },
  { stageId: "experiment_design", roleId: "experimentalist" },
  { stageId: "review", roleId: "reviewer" },
  { stageId: "final_report", roleId: "scribe" },
];
const DISCUSS_STAGES = [
  { stageId: "agenda", roleId: "moderator" },
  { stageId: "evidence_summary", roleId: "librarian" },
  { stageId: "critique", roleId: "skeptic" },
  { stageId: "reproducibility_check", roleId: "reproducer" },
  { stageId: "convergence", roleId: "moderator" },
  { stageId: "final_report", roleId: "scribe" },
];

type GeneratedTurn = { stageId: string; roleId: string; content: string; timestamp: string };

async function generateRealPaperStudy(params: {
  endpoint: "ideate" | "discuss";
  title: string;
  abstract?: string;
  userSeed?: string;
}): Promise<GeneratedTurn[]> {
  const isIdeate = params.endpoint === "ideate";
  const stages = isIdeate ? IDEATE_STAGES : DISCUSS_STAGES;
  const stageList = stages
    .map((s, i) => `${i + 1}. stageId="${s.stageId}"：${isIdeate
      ? ["提出可检验假设", "评估可行性与风险", "给出可落地的实验设计", "批判性审查并补漏", "汇总为最终构思"][i]
      : ["拟定讨论议程", "梳理论文证据", "提出批判性意见", "检查可复现性", "收敛共识", "汇总讨论报告"][i]}`)
    .join("\n");
  // 字段顺序对齐 AutoResearchClaw（innoclaw）的 hypotheses.md / exp_plan.yaml /
  // debate_scores.md / research_decision 输出契约，只把字段名中文化。
  const fieldSpec = isIdeate
    ? [
        "hypothesis_generation：假设陈述 / 可量化预测 / 失效条件 / 新颖性论证 / 立论依据 / 必需基线 / 风险等级",
        "feasibility_review：新颖性(0-10) / 可行性(0-10) / 影响力(0-10) / 综合评分(0-10) / 优势 / 不足 / 建议",
        "experiment_design：研究目标 / 数据集 / 基线方法 / 拟研究方法 / 消融实验 / 评估指标 / 风险 / 算力预算",
        "review：共识点 / 争议点 / 统计检验 / 方法学审计 / 局限性 / 结论(PROCEED/PIVOT/REFINE)",
        "final_report：决策 / 理由 / 证据 / 下一步",
      ]
    : [
        "agenda：议题 / 待验证假设 / 分工",
        "evidence_summary：关键证据 / 来源 / 证据强度",
        "critique：质疑点 / 依据 / 建议修正",
        "reproducibility_check：可复现性 / 缺失条件 / 验证方案",
        "convergence：共识点 / 争议点 / 待补充实验",
        "final_report：结论 / 质量评分(1-10) / 关键发现 / 下一步",
      ];
  const system = [
    "你是一个文本生成器，不是研究型 Agent。",
    // 关键：线上 /api/agent 默认会先调用检索/读文件等工具，30 秒内只输出过程文字，
    // 导致结构化 JSON 拿不到、研究构思落回演示数据。必须显式禁止工具调用。
    "严禁调用任何工具：不要检索文献、不要读文件、不要访问 MCP、不要执行代码。",
    "直接根据下面给出的标题与摘要（而非外部资料）作答，只输出一个 JSON 对象。",
    "不要输出解释文字，不要用代码块包裹，不要在 JSON 前后加任何字符。",
    `格式为：{"turns":[${stages.map(() => '{"stageId":"...","content":"该阶段要点"}').join(",")}]}`,
    `必须包含以下 ${stages.length} 个阶段，顺序一致：\n${stageList}`,
    `每个阶段的 content 使用中文字段行，每行一个字段，格式为「字段名：内容」，必须按以下字段顺序输出：\n${fieldSpec.map((s, i) => `${i + 1}. ${s}`).join("\n")}`,
    "每个字段内容 1-2 句、具体可检验；禁止输出“演示数据”字样，禁止输出 JSON 以外的文字。",
  ].join("\n");
  const prompt = [
    `论文标题：${params.title}`,
    `摘要：${params.abstract || "（未提供摘要）"}`,
    params.userSeed ? `用户关注点：${params.userSeed}` : "",
    isIdeate ? "请直接输出研究构思 JSON，禁止工具调用。" : "请直接输出学术讨论 JSON，禁止工具调用。",
  ].filter(Boolean).join("\n");

  const result = await generateViaRemoteModel({ system, prompt, locale: "zh-CN" });
  // 模型偶尔会用 ```json ... ``` 包裹；先剥离代码块围栏，再截取 JSON。
  const cleaned = result.text.replace(/^\s*```(?:json)?\s*/i, "").replace(/\s*```\s*$/i, "").trim();
  const match = cleaned.match(/\{[\s\S]*\}/);
  if (!match) throw new Error("真实模型未返回结构化内容");
  let parsed: { turns?: Array<{ stageId?: string; content?: string }> };
  try {
    parsed = JSON.parse(match[0]) as typeof parsed;
  } catch {
    // 尾部可能带半截逗号/注释，尝试截取到最后一个完整的 } 再解析一次。
    const balanced = match[0].replace(/,\s*([}\]])/g, "$1");
    parsed = JSON.parse(balanced) as typeof parsed;
  }
  const rawTurns = Array.isArray(parsed.turns) ? parsed.turns : [];
  const turns = rawTurns
    .filter((t) => typeof t.content === "string" && t.content.trim())
    .map((t, i) => ({
      stageId: t.stageId || stages[i]?.stageId || `stage_${i + 1}`,
      roleId: stages.find((s) => s.stageId === t.stageId)?.roleId || stages[i]?.roleId || "assistant",
      content: (t.content as string).trim(),
      timestamp: new Date().toISOString(),
    }));
  if (turns.length === 0) throw new Error("真实模型返回内容为空");
  return turns;
}

export async function handleRemotePaperStudy(
  req: NextRequest,
  endpoint: "ideate" | "discuss",
  parsedBody?: Record<string, unknown>,
): Promise<Response> {
  const cfg = getRemoteConfig();
  if (!cfg) return errorResponse("远程服务未配置", 503);

  let articleInfo: { title: string; abstract?: string } = { title: "该论文" };
  let userSeed: string | undefined;
  let mode: string | undefined;
  try {
    const payload = (parsedBody ?? (await req.json())) as Record<string, unknown>;
    if (payload.article && typeof payload.article === "object") {
      const article = payload.article as { title?: string; abstract?: string };
      articleInfo = {
        title: typeof article.title === "string" ? article.title : "该论文",
        abstract: typeof article.abstract === "string" ? article.abstract : undefined,
      };
    }
    userSeed = typeof payload.userSeed === "string" ? payload.userSeed : undefined;
    mode = typeof payload.mode === "string" ? payload.mode : undefined;
  } catch {
    // ignore malformed body; fall through to defaults
  }

  const ndjsonHeaders = {
    "content-type": "application/x-ndjson; charset=utf-8",
    "cache-control": "no-cache, no-transform",
  };

  // ① 真实数据优先：走本地 LLM 中继（已验证可调用线上真实模型），带超时。
  try {
    const timeout = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("真实模型响应超时")), PAPER_STUDY_REAL_TIMEOUT_MS),
    );
    const turns = await Promise.race([
      generateRealPaperStudy({ endpoint, title: articleInfo.title, abstract: articleInfo.abstract, userSeed }),
      timeout,
    ]);
    return new Response(toNdjson(turns, "real"), { status: 200, headers: ndjsonHeaders });
  } catch (error) {
    console.error("Real paper study failed, will use demo fallback:", error);
  }

  // ② 真实接口调不通 → 演示数据兜底（内容明确标注为演示）
  if (insightDemoModeEnabled()) {
    const turns = endpoint === "ideate"
      ? buildIdeationDemo({ title: articleInfo.title, abstract: articleInfo.abstract, userSeed, mode })
      : buildDiscussionDemo({ title: articleInfo.title, abstract: articleInfo.abstract, mode });
    return new Response(toNdjson(turns), { status: 200, headers: ndjsonHeaders });
  }
  return errorResponse(
    `真实模型不可用，且演示数据已关闭（INSIGHT_DEMO_MODE=0）`,
    502,
  );
}

export function relayErrorFromText(text: string): string | null {
  try {
    const parsed = JSON.parse(text.trim()) as Record<string, unknown>;
    const message = parsed.__relay_error__;
    return typeof message === "string" && message ? message : null;
  } catch {
    return null;
  }
}
