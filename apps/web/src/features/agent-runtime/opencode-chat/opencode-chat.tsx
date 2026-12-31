import { applySettledCreditsBySession, parseSettledUsageBySession, type SettledBySession } from "./settled-credits";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import { CsvUpload } from "./csv-upload";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import rehypeHighlight from "rehype-highlight";
import {
  AlertCircle,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Gem,
  Loader2,
  Eraser,
  Download,
  FileArchive,
  FileCode2,
  FileSpreadsheet,
  FileText,
  FolderOpen,
  Globe2,
  Image as ImageIcon,
  Pencil,
  Plus,
  Presentation,
  RotateCcw,
  Search,
  Share2,
  SlidersHorizontal,
  Sparkles,
  Square,
  Terminal,
  ThumbsDown,
  ThumbsUp,
  Volume2,
  VolumeX,
  Wrench,
  X,
  Zap,
} from "lucide-react";
import { useLocale, useTranslations } from "@/i18n";
import { fetchAgentSessionDetail } from "@/lib/agent/agent-history-client";
import { isDefaultSessionName } from "@/lib/agent/session-title";
import { acknowledgeBootedPrompt, getBootedPrompt, QUEUE_CANCELLED, QUEUE_UPDATE_UNCONFIRMED } from "../background-launches";
import { clearSessionDraft, draftStorageKey, readSessionDraft, writeSessionDraft } from "../session-drafts";
import { useHostOverview } from "../host-overview-context";
import type { DisplayHostState } from "../host-copy";
import { useSkills } from "@/lib/hooks/use-skills";
import type { Skill } from "@/types";
import { installGatewayWatch, type GatewaySignal } from "../gateway-watch";
import { mergeApiMessages, toDisplayOrder } from "./message-order";
import "./opencode-chat.css";

/**
 * A chat-surface replacement for the stand-in OpenCode App.
 *
 * It talks to the SAME Agent Gateway endpoints (`/api/opencode/api/session/...`)
 * as the official App. Nothing in the runtime, control plane, gateway or billing
 * changes: this only renders messages as an ordinary question/answer stream.
 *
 * Live rendering: the Gateway already byte-forwards OpenCode's `/api/event`
 * SSE stream. We subscribe with fetch (EventSource cannot send the session
 * header) and fold `message.part.updated` text/reasoning into an in-flight
 * answer, so text appears line by line instead of all at once. The message
 * poll is kept as the authoritative fallback and final convergence — if an
 * SSE frame is missed or an event name drifts, the poll still fills the gap.
 *
 * Kept as a separate surface so the iframe mount can be restored by one line
 * in open-code-runtime.tsx.
 */

type Role = "user" | "assistant";

interface ChatBlock {
  id: string;
  type: "text" | "reasoning" | "tool";
  text: string;
  tool?: string;
  state?: string;
  /** tool step: short input summary (command / path / query). */
  detail?: string;
  /** tool step: concluded output shown inline on the step row. */
  result?: string;
  /** tool step: wall-clock duration in ms (completed - created). */
  duration?: number;
}

interface ChatAttachment {
  name: string;
  mime: string;
  /** data URL for local preview; stripped to raw base64 when posted via files[].uri */
  uri: string;
}

export interface ChatMessage {
  id: string;
  role: Role;
  blocks: ChatBlock[];
  error: string | null;
  /** True when the turn was stopped/aborted by the user rather than completed normally. */
  interrupted?: boolean;
  /** OpenCode session id that produced this message (preserved in L1 COS snapshots). */
  opencodeSessionId?: string;
  time: number;
  /** assistant: completion timestamp; absent while the answer is still streaming */
  completed?: number;
  /** assistant: opencode finish reason (e.g. "stop", "tool-calls") */
  finish?: string;
  model?: string;
  attachments?: ChatAttachment[];
  /** Per-reply billing usage from the runtime message's authoritative counters. */
  usage?: ReplyUsage;
}

interface ReplyUsage {
  tokens: number;
  credits: number;
  settled?: boolean;
}

const TOKENS_PER_CREDIT = 20_000;
const CREDIT_SCALE = 10;
/** Mirrors the server's tokensToCredits: round to one decimal, floor 0.1 for any usage. */
function tokensToCredits(tokens: number): number {
  if (tokens <= 0) return 0;
  const rounded = Math.round(tokens / (TOKENS_PER_CREDIT / CREDIT_SCALE)) / CREDIT_SCALE;
  return Math.max(0.1, Math.round(rounded * CREDIT_SCALE) / CREDIT_SCALE);
}
/** OpenCode counters provide an estimate until the gateway settles the turn. */
function readReplyUsage(raw: Record<string, unknown>, info: Record<string, unknown>): ReplyUsage | undefined {
  const tokensObj = record(raw.tokens ?? info.tokens);
  const input = number(tokensObj.input) ?? 0;
  const output = number(tokensObj.output) ?? 0;
  const reasoning = number(tokensObj.reasoning) ?? 0;
  // Cache reads are a replay of history, not new work; excluded to match the
  // gateway meter and the platform's existing `input + output` token口径.
  const total = input + output + reasoning;
  if (total <= 0) return undefined;
  return { tokens: total, credits: tokensToCredits(total) };
}

interface OpencodeChatProps {
  serverUrl: string;
  sessionId: string;
  productSessionId: string;
  workspaceId: string;
  locale: "zh" | "en";
  onGatewaySignal: (signal: GatewaySignal) => void;
  onHistoryFallback?: () => void;
  /** Open an agent-produced artifact in the right-hand preview panel. */
  onOpenPreview?: (path: string) => void;
  /** First-question auto-title. Called once after the first prompt succeeds;
   *  the parent decides whether the current name is still a default and renames. */
  onFirstPrompt?: (text: string) => void;
  /** True while this dialogue still has a turn in flight. */
  onExecutingChange?: (executing: boolean) => void;
  /** Lets the shell stop this turn before leaving the dialogue. */
  onBindStop?: (stop: (() => Promise<void>) | null) => void;
  /** A message typed in the cold view; sent once as soon as the chat is ready. */
  initialPrompt?: string | null;
  /** Already sent by the queue. Only shown while the first transcript is loading. */
  historyPreview?: string | null;
  /** Called when `initialPrompt` has been handed to the runtime. */
  onInitialPromptConsumed?: () => void;
  /** Unsent prompt restored back into the composer when cold-boot dispatch fails. */
  restoredDraft?: { id: number; text: string; message?: string } | null;
  /** True when L1 cloud history was injected into a newly rebuilt OpenCode session. */
  contextBridged?: boolean;
  /** Product conversation title, used to avoid showing first-time onboarding on titled empty sessions. */
  sessionName?: string;
  /** Per-user storage scope for persisting unsent composer drafts. */
  storageScope?: string | null;
}

/** What the user reads when the Gateway refuses a prompt. */
function promptRefusalText(status: number, raw: string, zh: boolean): string {
  let code = "";
  let message = "";
  try {
    const parsed = JSON.parse(raw) as { code?: unknown; error?: unknown };
    if (typeof parsed.code === "string") code = parsed.code;
    if (typeof parsed.error === "string") message = parsed.error;
  } catch {
    message = raw.trim();
  }
  if (code === "sandbox_paused" || code === "sandbox_stopped") {
    return zh ? "主机当前未启动，消息已退回输入框。再次发送即可继续。" : "The host is off; your message is back in the box. Send again to continue.";
  }
  if (code === "sandbox_starting") {
    return zh ? "主机还在启动，请稍后再发送。" : "The host is still starting; try again in a moment.";
  }
  if (status === 413) {
    return zh
      ? "输入内容过大，超出单次发送上限，请精简内容或转为文本附件发送，原内容已保留在输入框。"
      : "Input is too large for a single request. Shorten it or convert it to a text attachment; your text has been kept.";
  }
  if (status === 402) {
    return zh
      ? "算力余额不足，无法发送消息，原内容已保留在输入框。"
      : "Insufficient compute balance; your message is kept in the input box.";
  }
  if (status === 502 || status === 503) {
    return zh ? "主机暂时无法连接，正在刷新状态，消息已退回输入框。" : "The host cannot be reached right now; your message is back in the box.";
  }
  return (message || `HTTP ${status}`).slice(0, 200);
}

const POLL_MS = 2000;
const FIRST_POLL_MS = 250;
const MAX_ERROR_CHARS = 600;
/**
 * 整轮完成的唯一可信信号是最终 assistant 消息的 finish=stop/length。
 * OpenCode 每个中间工具步骤也带 time.completed，只代表该步骤结束，
 * 绝不是整轮结束——用它 settle 会把后续正文冻结掉（没回答却先出用量）。
 */
function isTerminalFinish(finish: string | undefined): boolean {
  return finish === "stop" || finish === "length";
}

/** 当前会话正在进行的轮次，跨页面切换保存，切回来不会出现「思考状态消失」。 */
function activeTurnKey(sessionId: string): string {
  return `innoscale:active-turn:${sessionId}`;
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  const data = record(value).data;
  return Array.isArray(data) ? data : [];
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function number(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Stable id: never `Math.random()`, or every poll rebuilds the whole timeline. */
function messageId(raw: Record<string, unknown>, index: number, fallbackRole: Role): string {
  const info = record(raw.info);
  const candidate = raw.id ?? raw.messageID ?? info.id ?? info.messageID;
  if (typeof candidate === "string" && candidate) return candidate;
  const time = record(raw.time);
  const created = time.created ?? record(info.time).created ?? info.timeCreated;
  if (typeof created === "number" || typeof created === "string") {
    return `${fallbackRole}-${String(created)}-${index}`;
  }
  return `${fallbackRole}-${index}`;
}

/** Turn one opencode tool part into a display-ready step. Tolerates both the
 *  settled message shape (`name` + `state.input/content`) and the live SSE shape. */
function parseToolPart(part: Record<string, unknown>): { tool: string; state: string; detail: string; result: string; duration?: number } {
  const state = record(part.state);
  const tool = text(part.name) || text(part.tool) || text(state.title) || "tool";
  const status = text(state.status);
  const input = record(state.input);
  // Prefer a short, human-readable argument: command / path / url / query.
  const detail = text(input.command) || text(input.path) || text(input.url) || text(input.query)
    || text(input.pattern) || text(input.code) || text(input.filePath) || "";
  const content = asArray(state.content);
  const result = content.map((c) => text(record(c).text)).filter(Boolean).join("\n");
  const time = record(part.time);
  const start = number(time.created) ?? number(time.ran);
  const end = number(time.completed);
  const duration = start !== undefined && end !== undefined && end >= start ? end - start : undefined;
  return { tool, state: status, detail, result, duration };
}

/** Reasoning text may live on `text`, `reasoning`, or nested content parts. */
function reasoningText(part: Record<string, unknown>): string {
  return (
    text(part.text)
    || text(part.reasoning)
    || text(record(part.delta).text)
    || asArray(part.content)
      .map((c) => text(record(c).text) || text(record(c).reasoning))
      .filter(Boolean)
      .join("\n")
  );
}

function normalizeBlocks(raw: Record<string, unknown>, id: string): ChatBlock[] {
  const parts = Array.isArray(raw.parts) ? raw.parts : raw.content;
  const list = asArray(parts);
  const blocks: ChatBlock[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const part = record(list[i]);
    const type = text(part.type);
    if (type === "reasoning" || type === "thinking") {
      const body = reasoningText(part);
      if (body) blocks.push({ id: `${id}-r${i}`, type: "reasoning", text: body });
    } else if (type === "tool" || type === "tool_use" || type === "tool_call") {
      const parsed = parseToolPart(part);
      blocks.push({
        id: `${id}-t${i}`,
        type: "tool",
        text: parsed.result,
        tool: parsed.tool,
        state: parsed.state,
        detail: parsed.detail,
        result: parsed.result,
        duration: parsed.duration,
      });
    } else {
      const body = text(part.text);
      if (body) blocks.push({ id: `${id}-p${i}`, type: "text", text: body });
    }
  }
  // Old-format user messages carry a top-level `text` and no parts/content.
  if (blocks.length === 0) {
    const direct = text(raw.text);
    if (direct) blocks.push({ id: `${id}-p0`, type: "text", text: direct });
  }
  return blocks;
}

function normalizeMessage(raw: unknown, index: number): ChatMessage | null {
  const item = record(raw);
  const info = record(item.info);
  let role: Role | null = null;
  const declared = item.role ?? info.role;
  if (declared === "user" || declared === "assistant") role = declared;
  if (!role) {
    if (item.type === "assistant") role = "assistant";
    else if (item.type === "user") role = "user";
    else if (Array.isArray(item.content) || Array.isArray(item.parts)) role = "assistant";
    else if (typeof item.text === "string") role = "user";
  }
  if (!role) return null;

  const id = messageId(item, index, role);
  const blocks = normalizeBlocks(item, id);
  if (blocks.length === 0) return null;

  const errorValue = item.error ?? info.error;
  const errorObj = record(errorValue);
  let error: string | null = null;
  if (errorValue && typeof errorValue === "object") {
    const bodyText = text(record(errorObj.response).body);
    let messageZh = "";
    if (bodyText) {
      try {
        const parsed = record(JSON.parse(bodyText).error);
        messageZh = text(parsed.message_zh);
      } catch {
        // Not a JSON error body; keep the top-level message.
      }
    }
    error = messageZh || text(errorObj.message) || null;
  } else if (typeof errorValue === "string" && errorValue) {
    error = errorValue;
  }
  // A user-requested stop surfaces from OpenCode as a "Step interrupted" /
  // "aborted" / "MessageAbortedError" marker. Preserve `interrupted: true` so
  // reloads & L1 snapshots never disguise a partial aborted reply as "结论",
  // while clearing `error` so it does not render a red model-failure card.
  const errorType = text(errorObj.type) || text(errorObj.name);
  const rawFinish = text(item.finish) || text(info.finish);
  const interrupted =
    item.interrupted === true
    || info.interrupted === true
    || /^(aborted|interrupted|cancelled|canceled|messageabortederror)$/i.test(errorType)
    || Boolean(error && /step interrupted|message aborted|stopped by user/i.test(error))
    || /^(aborted|interrupted|cancelled|canceled)$/i.test(rawFinish);
  if (interrupted) error = null;
  if (error && error.length > MAX_ERROR_CHARS) error = `${error.slice(0, MAX_ERROR_CHARS)}…`;

  // Newer builds put the timestamp on `info.time`, older ones on the message.
  // `time` may itself be a number (epoch ms) rather than `{ created }`.
  const time = record(item.time);
  const infoTime = record(info.time);
  const created =
    time.created
    ?? infoTime.created
    ?? info.timeCreated
    ?? (typeof item.time === "number" ? item.time : undefined)
    ?? (typeof info.time === "number" ? info.time : undefined);
  const sortTime = typeof created === "number" ? created : Date.parse(text(created));
  const completedRaw = time.completed ?? infoTime.completed ?? info.timeCompleted;
  const completed = typeof completedRaw === "number" ? completedRaw : undefined;
  const finish = rawFinish || undefined;
  const model = text(record(item.model).id) || text(record(info.model).id) || undefined;
  const opencodeSessionId =
    text(item.opencodeSessionId)
    || text(item.sessionID)
    || text(info.sessionID)
    || text(info.opencodeSessionId)
    || undefined;
  const usage = role === "assistant" ? readReplyUsage(item, info) : undefined;

  // User messages that carried images come back as `files[].data` (raw base64).
  const rawFiles = Array.isArray(item.files) ? item.files : [];
  const attachments: ChatAttachment[] = rawFiles
    .map((f) => {
      const file = record(f);
      const data = text(file.data);
      const mime = text(file.mime) || "image/png";
      if (!data) return null;
      return {
        name: text(file.name) || "image",
        mime,
        uri: data.startsWith("data:") ? data : `data:${mime};base64,${data}`,
      } satisfies ChatAttachment;
    })
    .filter((a): a is ChatAttachment => a !== null);

  return {
    id,
    role,
    blocks,
    error,
    interrupted: interrupted || undefined,
    opencodeSessionId,
    time: Number.isFinite(sortTime) ? sortTime : 0,
    completed,
    finish,
    model,
    usage,
    attachments: attachments.length ? attachments : undefined,
  };
}

/**
 * Display order is chronological (oldest at top / newest at the BOTTOM).
 *
 * Pairing is already correct in the API/COS list — only the overall direction
 * may be newest-first. `toDisplayOrder` reverses once when needed and never
 * re-sorts by role (that used to turn U,A,U,A into U,U,A,A and merge replies).
 *
 * NOTE: narrative text from every agent step is kept as visible body text and
 * appended in order (see mergeTurns). Earlier we demoted intermediate text to
 * folded reasoning, which made the conclusion swap as each new step arrived —
 * the user saw prior notes "disappear". The transcript must only ever grow.
 */
function orderFromApi(apiMessages: ChatMessage[], previous: ChatMessage[]): ChatMessage[] {
  // Merge first: a short live Gateway window must not wipe a longer COS seed.
  const ordered = mergeApiMessages(previous, apiMessages);
  const seen = new Set(ordered.map((message) => message.id));
  // A real user message echoed by the server carries the same text as the
  // optimistic `local-…` placeholder. Treat those as delivered so the
  // placeholder can be retired the instant the real message arrives — no
  // flash of the just-sent question disappearing while the first poll runs.
  const realUserText = new Set(
    ordered
      .filter((message) => message.role === "user")
      .flatMap((message) => message.blocks.filter((b) => b.type === "text").map((b) => b.text.trim()))
      .filter(Boolean),
  );
  const pending = previous.filter((message) => {
    if (!message.id.startsWith("local-") || seen.has(message.id)) return false;
    const localText = message.blocks.find((b) => b.type === "text")?.text.trim();
    if (localText && realUserText.has(localText)) return false; // real copy arrived
    return true;
  });
  return mergeTurns([...ordered, ...pending]);
}

/**
 * OpenCode's agent loop emits one assistant message per step: an intermediate
 * one (`finish:"tool-calls"`) that thinks out loud and calls a tool, then the
 * final one (`finish:"stop"`) carrying the conclusion. Fold every assistant
 * message of a single user turn into one reply row.
 *
 * Every step's narrative text is kept as VISIBLE body text in chronological
 * order, so the transcript only ever grows. We used to demote intermediate
 * steps' text to folded `reasoning` — but then each new step replaced the
 * "last" text on screen and the previous notes vanished, which read as the
 * answer changing. Tool calls and reasoning parts stay in the folded "执行过程"
 * timeline; only the agent's own prose accumulates in the body. Per-reply
 * usage is summed across the steps.
 */
function mergeTurns(ordered: ChatMessage[]): ChatMessage[] {
  const result: ChatMessage[] = [];
  let steps: ChatMessage[] = [];
  const flush = () => {
    if (!steps.length) return;
    if (steps.length === 1) {
      // Keep intermediate prose visible. Demoting it to `reasoning` made the
      // text disappear from the body the moment the next step arrived; the
      // conclusion marker is now state-driven (not inferred from block type),
      // so visible text before `finish:"stop"` can no longer masquerade as a
      // finished answer.
      result.push(steps[0]);
    } else {
      const last = steps[steps.length - 1];
      const blocks: ChatBlock[] = [];
      // Append every step's prose in order. Nothing is hidden or replaced, so
      // earlier notes stay on screen as the agent works — the body only grows.
      steps.forEach((step) => {
        for (const block of step.blocks) blocks.push(block);
      });
      const tokens = steps.reduce((sum, step) => sum + (step.usage?.tokens ?? 0), 0);
      // Bill per whole turn, not per step: the gateway settles one delta for the
      // turn using tokensToCredits(total). Summing per-step charges would overcount.
      const credits = tokens > 0 ? tokensToCredits(tokens) : 0;
      result.push({
        ...last,
        time: steps[0].time,
        completed: last.completed,
        finish: last.finish,
        interrupted: steps.some((step) => Boolean(step.interrupted)) || undefined,
        opencodeSessionId: last.opencodeSessionId ?? steps.find((step) => step.opencodeSessionId)?.opencodeSessionId,
        blocks,
        usage: tokens > 0 ? { tokens, credits } : undefined,
      });
    }
    steps = [];
  };
  for (const message of ordered) {
    if (message.role === "user") {
      flush();
      result.push(message);
    } else {
      steps.push(message);
    }
  }
  flush();
  return result;
}

/** Append an optimistic local message at the bottom of the transcript. */
function appendLocal(previous: ChatMessage[], local: ChatMessage): ChatMessage[] {
  if (previous.some((message) => message.id === local.id)) return previous;
  return [...previous, local];
}

/**
 * Finalize COS-loaded L1 messages for display.
 *
 * Legacy UIMessage records lack `opencodeSessionId`/`finish` and default to
 * `finish: "stop"`. OpenCode transcripts captured incrementally mid-turn before
 * a container crash or kill lack a terminal finish (`stop`/`length`) or retain
 * `running`/`pending` tool steps: mark them `interrupted: true` (and stop stuck
 * tool spinners) instead of falsely synthesizing `finish: "stop"` ("结论").
 */
function isInterruptedIdleRecord(raw: unknown): boolean {
  const item = record(raw);
  const info = record(item.info);
  const type = text(item.type) || text(info.type);
  const outcome = text(item.outcome) || text(info.outcome);
  return type === "idle" && /^(interrupted|aborted|cancelled|canceled)$/i.test(outcome);
}

function readRawMessageTime(raw: unknown): number {
  const item = record(raw);
  const info = record(item.info);
  const time = record(item.time);
  const infoTime = record(info.time);
  const created =
    time.created
    ?? infoTime.created
    ?? info.timeCreated
    ?? (typeof item.time === "number" ? item.time : undefined)
    ?? (typeof info.time === "number" ? info.time : undefined);
  const parsed = typeof created === "number" ? created : Date.parse(text(created));
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Normalize raw OpenCode/COS message records into ChatMessages while pairing
 * OpenCode v2.4+'s separate `{ type: "idle", outcome: "interrupted" }` records
 * onto the preceding assistant turn (including turns stopped during early
 * reasoning before any visible text or tool block was flushed).
 */
function normalizeRawMessages(raw: unknown[], fallbackOpencodeSessionId?: string): ChatMessage[] {
  const items = asArray(raw);
  const firstTime = items.length > 1 ? readRawMessageTime(items[0]) : 0;
  const lastTime = items.length > 1 ? readRawMessageTime(items[items.length - 1]) : 0;
  const orderedRaw = firstTime > 0 && lastTime > 0 && firstTime > lastTime ? [...items].reverse() : items;

  const result: ChatMessage[] = [];
  let pendingEmptyAssistant: {
    id: string;
    time: number;
    opencodeSessionId?: string;
    model?: string;
  } | null = null;

  for (let i = 0; i < orderedRaw.length; i += 1) {
    const entry = orderedRaw[i];
    if (isInterruptedIdleRecord(entry)) {
      const item = record(entry);
      const info = record(item.info);
      const ocSessionId =
        text(item.opencodeSessionId)
        || text(item.sessionID)
        || text(info.sessionID)
        || text(info.opencodeSessionId)
        || pendingEmptyAssistant?.opencodeSessionId
        || fallbackOpencodeSessionId;
      const prev = result[result.length - 1];
      if (prev && prev.role === "assistant") {
        const blocks = prev.blocks.map((b) =>
          b.type === "tool" && (b.state === "running" || b.state === "pending")
            ? { ...b, state: "error" }
            : b,
        );
        result[result.length - 1] = {
          ...prev,
          blocks,
          error: null,
          interrupted: true,
          opencodeSessionId: prev.opencodeSessionId ?? ocSessionId,
        };
      } else if (pendingEmptyAssistant || (prev && prev.role === "user")) {
        result.push({
          id: pendingEmptyAssistant?.id ?? messageId(item, i, "assistant"),
          role: "assistant",
          blocks: [],
          error: null,
          interrupted: true,
          opencodeSessionId: ocSessionId,
          time: pendingEmptyAssistant?.time || readRawMessageTime(entry),
          model: pendingEmptyAssistant?.model,
        });
      }
      pendingEmptyAssistant = null;
      continue;
    }

    const msg = normalizeMessage(entry, i);
    if (msg) {
      pendingEmptyAssistant = null;
      result.push(
        fallbackOpencodeSessionId && !msg.opencodeSessionId
          ? { ...msg, opencodeSessionId: fallbackOpencodeSessionId }
          : msg,
      );
      continue;
    }

    const item = record(entry);
    const info = record(item.info);
    const declared = item.role ?? info.role ?? item.type;
    if (declared === "assistant") {
      pendingEmptyAssistant = {
        id: messageId(item, i, "assistant"),
        time: readRawMessageTime(entry),
        opencodeSessionId:
          text(item.opencodeSessionId)
          || text(item.sessionID)
          || text(info.sessionID)
          || text(info.opencodeSessionId)
          || fallbackOpencodeSessionId,
        model: text(record(item.model).id) || text(record(info.model).id) || undefined,
      };
    } else if (declared === "user") {
      pendingEmptyAssistant = null;
    }
  }
  return result;
}

export function finalizeStoredTranscript(raw: unknown[], activeOpencodeSessionId?: string): ChatMessage[] {
  const normalized = normalizeRawMessages(raw);
  return mergeTurns(toDisplayOrder(normalized)).map((m) => {
    if (m.role !== "assistant") return m;
    if (m.opencodeSessionId) {
      if (activeOpencodeSessionId && m.opencodeSessionId === activeOpencodeSessionId) {
        return m;
      }
      const hasUnfinishedTool = m.blocks.some(
        (b) => b.type === "tool" && (b.state === "running" || b.state === "pending"),
      );
      if (m.interrupted || hasUnfinishedTool || !isTerminalFinish(m.finish)) {
        const blocks = hasUnfinishedTool
          ? m.blocks.map((b) =>
              b.type === "tool" && (b.state === "running" || b.state === "pending")
                ? { ...b, state: "error" }
                : b,
            )
          : m.blocks;
        return { ...m, blocks, interrupted: true };
      }
      return m;
    }
    return !m.finish && !m.interrupted ? { ...m, finish: "stop" } : m;
  });
}

function sameMessages(a: ChatMessage[], b: ChatMessage[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((message, i) => {
    const other = b[i];
    return (
      message.id === other.id &&
      message.error === other.error &&
      Boolean(message.interrupted) === Boolean(other.interrupted) &&
      message.opencodeSessionId === other.opencodeSessionId &&
      message.model === other.model &&
      message.finish === other.finish &&
      message.usage?.tokens === other.usage?.tokens &&
      message.blocks.length === other.blocks.length &&
      message.blocks.every((block, j) => block.text === other.blocks[j].text && block.type === other.blocks[j].type)
    );
  });
}

/* ---------- Render grouping: keep source order, fold consecutive tools ---------- */

type RenderGroup =
  | { kind: "text"; blocks: ChatBlock[] }
  | { kind: "reasoning"; block: ChatBlock }
  | { kind: "tools"; blocks: ChatBlock[] };

function groupBlocks(blocks: ChatBlock[]): RenderGroup[] {
  const groups: RenderGroup[] = [];
  let pendingTools: ChatBlock[] = [];
  const flushTools = () => {
    if (pendingTools.length) {
      groups.push({ kind: "tools", blocks: pendingTools });
      pendingTools = [];
    }
  };
  for (const block of blocks) {
    if (block.type === "tool") {
      pendingTools.push(block);
      continue;
    }
    flushTools();
    if (block.type === "reasoning") {
      if (!block.text.trim()) continue;
      // Merge consecutive reasoning chunks into one "思考过程" row. OpenCode
      // splits a single thought into many reasoning parts; rendering each one
      // produces a noisy stack of identical rows.
      const last = groups[groups.length - 1];
      if (last && last.kind === "reasoning") {
        last.block = { ...last.block, text: `${last.block.text}\n\n${block.text}` };
      } else {
        groups.push({ kind: "reasoning", block });
      }
    } else if (block.text.trim()) {
      const last = groups[groups.length - 1];
      if (last && last.kind === "text") last.blocks.push(block);
      else groups.push({ kind: "text", blocks: [block] });
    }
  }
  flushTools();
  return groups;
}

function Markdown({ children }: { children: string }) {
  return (
    <div className="oc-chat-prose">
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkMath]}
        rehypePlugins={[rehypeKatex, rehypeHighlight]}
      >
        {children}
      </ReactMarkdown>
    </div>
  );
}

function formatStepDuration(ms?: number, zh = true): string {
  if (ms === undefined) return "";
  if (ms < 1000) return `${ms}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const minutes = Math.floor(seconds / 60);
  return zh ? `${minutes}m${Math.round(seconds % 60)}s` : `${minutes}m${Math.round(seconds % 60)}s`;
}

/** Map an opencode tool name to a small icon + friendly label. */
function toolVisual(name: string): { Icon: typeof Wrench; label: string } {
  const key = name.toLowerCase();
  if (/shell|bash|execute|command|terminal/.test(key)) return { Icon: Terminal, label: "运行命令" };
  if (/write|edit|patch|apply/.test(key)) return { Icon: Pencil, label: "写入文件" };
  if (/read|cat|view/.test(key)) return { Icon: FileText, label: "读取文件" };
  if (/glob|find|list|ls/.test(key)) return { Icon: FolderOpen, label: "查找文件" };
  if (/grep|search|rg/.test(key)) return { Icon: Search, label: "检索内容" };
  if (/web|fetch|http|browse/.test(key)) return { Icon: Globe2, label: "联网检索" };
  if (/code|python|node|js/.test(key)) return { Icon: FileCode2, label: "执行代码" };
  return { Icon: Wrench, label: name };
}

/** Condense a raw reasoning/tool transcript into ONE readable conclusion line.
 *  WorkBuddy shows a natural-language takeaway per step, never a raw dump. */
function stepConclusion(raw: string, max = 64): string {
  if (!raw) return "";
  // Drop shell command echoes / config dumps: keep the first meaningful prose line.
  const lines = raw.split("\n").map((line) => line.trim()).filter(Boolean);
  for (const line of lines) {
    if (/^[=$>#]|\$|==|\{/.test(line)) continue;       // command / config noise
    if (line.length < 6) continue;                       // fragments
    const clean = line.replace(/^[\-•*\d.\s]+/, "").trim();
    if (clean.length >= 6) return clean.length > max ? `${clean.slice(0, max)}…` : clean;
  }
  return "";
}

/** Turn a tool call into one plain-language sentence describing WHAT the step
 *  is doing, so users never have to read raw shell commands or file paths.
 *  The exact command/path stays available in the expandable detail. */
function humanizeToolStep(block: ChatBlock, zh: boolean): string {
  const tool = (block.tool || "").toLowerCase();
  const raw = `${block.detail ?? ""} ${block.result ?? ""} ${block.text ?? ""}`;
  const base = raw.split("\n").map((l) => l.trim()).filter(Boolean).join(" ");
  const file = () => {
    const m = base.match(/(?:Read file|读取文件|cat|open)\s+([^\s]+?\.[A-Za-z0-9]+)/i)
      || base.match(/([^\s/\\]+\.[A-Za-z0-9]+)\s*(?:read|已读取)?/i);
    return m ? m[1].replace(/[),.;：]+$/, "") : "";
  };
  const nameFromFile = () => {
    const p = file();
    if (!p) return "";
    const seg = p.split("/").pop() || p;
    return seg.length > 22 ? `${seg.slice(0, 22)}…` : seg;
  };

  // shell / command execution
  if (/shell|bash|execute|command|terminal/.test(tool)) {
    if (/soffice|libreoffice|convert-to|--headless/.test(base)) return zh ? "把文档转换成可预览的文件" : "Converting document for preview";
    if (/python3?\s|node\s|\bnpm\b|\bnpx\b|command\s+-v|which\s|not\s+found/.test(base)) return zh ? "检查运行环境是否齐全" : "Checking the runtime environment";
    if (/mkdir|touch|cp\s|mv\s|rm\s|chmod/.test(base)) return zh ? "准备工作目录和文件" : "Preparing files and folders";
    if (/ls\b|find\b|dir\b/.test(base)) return zh ? "查看工作目录里的内容" : "Listing workspace contents";
    if (/pptx|python-pptx|Presentation/.test(base)) return zh ? "正在生成演示文稿" : "Generating the presentation";
    if (/\.md\b|\.docx\b|write|open\(.*"w"/.test(base)) return zh ? "正在生成文档内容" : "Writing the document";
    return zh ? "正在执行命令并把结果整理成文件" : "Running a command to produce the file";
  }
  // read / write / edit
  if (/read|cat|view|open/.test(tool)) {
    const n = nameFromFile();
    return zh ? (n ? `读取资料：${n}` : "查看已有的资料") : (n ? `Reading ${n}` : "Reviewing existing material");
  }
  if (/write|edit|patch|apply|save/.test(tool)) {
    const n = nameFromFile();
    return zh ? (n ? `写入文件：${n}` : "生成并保存文件") : (n ? `Writing ${n}` : "Saving the generated file");
  }
  if (/glob|find|list|ls/.test(tool)) return zh ? "在资料库里查找相关文件" : "Finding relevant files";
  if (/grep|search|rg/.test(tool)) return zh ? "检索资料中的关键内容" : "Searching through the material";
  if (/web|fetch|http|browse/.test(tool)) return zh ? "联网检索并收集资料" : "Searching the web for sources";
  if (/code|python|node|js/.test(tool)) return zh ? "运行脚本计算结果" : "Running a script for the result";
  return zh ? "处理中…" : "Working…";
}

/** A thinking step: show only a short conclusion inline by default; the raw
 *  reasoning stays one click away. While streaming the summary updates live. */
function ReasoningBlock({ block, live, zh }: { block: ChatBlock; live?: boolean; zh: boolean }) {
  const t = useTranslations("agentRuntime");
  const [open, setOpen] = useState(false);
  // Show a calm, generic label instead of the model's raw English inner
  // monologue. Users only need to know a step of thinking happened.
  const conclusion = live
    ? (zh ? "正在理解任务并规划步骤…" : "Planning the next step…")
    : (zh ? "已梳理思路，确定下一步做法" : "Reasoned through the next step");
  return (
    <details className="oc-chat-step oc-chat-step-think" open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>
        <Sparkles className="oc-chat-step-icon" aria-hidden="true" />
        <span className="oc-chat-step-label">{conclusion}</span>
        {live && <span className="oc-chat-exec-live">{zh ? "生成中…" : "generating…"}</span>}
        <ChevronRight className={`oc-chat-exec-chevron ${open ? "oc-chat-exec-chevron-open" : ""}`} />
      </summary>
      <div className="oc-chat-step-body"><pre>{block.text}</pre></div>
    </details>
  );
}

/** One tool call as a WorkBuddy-style timeline row: an icon + one conclusion
 *  line + elapsed time. The command/output is tucked into an expandable detail
 *  so a step never dumps pages of code. */
function ToolStep({ block, zh }: { block: ChatBlock; zh: boolean }) {
  const { Icon } = toolVisual(block.tool || "tool");
  const running = block.state === "running" || block.state === "pending";
  const failed = block.state === "error";
  // One plain-language sentence is all users see. Raw commands / paths are
  // tucked away in the disclosure below — never shown as the step headline.
  const sentence = humanizeToolStep(block, zh);
  const hasRaw = !!(block.result || block.text || block.detail);
  return (
    <div className={`oc-chat-step oc-chat-step-tool${running ? " is-running" : ""}${failed ? " is-error" : ""}`}>
      <span className="oc-chat-step-rail" aria-hidden="true"><Icon className="oc-chat-step-icon" /></span>
      <div className="oc-chat-step-main">
        <div className="oc-chat-step-head">
          <span className="oc-chat-step-label oc-chat-step-label-human">{sentence}</span>
          {running && <Loader2 className="oc-chat-step-spin" aria-hidden="true" />}
          {failed && <X className="oc-chat-step-fail" aria-hidden="true" />}
          {!running && !failed && block.state && <Check className="oc-chat-step-ok" aria-hidden="true" />}
          {block.duration !== undefined && <span className="oc-chat-step-time">{formatStepDuration(block.duration, zh)}</span>}
        </div>
        {hasRaw && (
          <details className="oc-chat-step-raw">
            <summary>{zh ? "查看技术细节" : "technical details"}</summary>
            {block.detail && <pre className="oc-chat-step-detail">{block.detail}</pre>}
            {(block.result || block.text) && <pre className="oc-chat-step-result">{block.result || block.text}</pre>}
          </details>
        )}
      </div>
    </div>
  );
}

function ToolGroup({ blocks, zh }: { blocks: ChatBlock[]; zh: boolean }) {
  return (
    <div className="oc-chat-steps" role="list">
      {blocks.map((block) => <ToolStep key={block.id} block={block} zh={zh} />)}
    </div>
  );
}

/** Split the group timeline into "rounds": one reasoning note plus the tool
 *  calls that follow it. Used to auto-collapse older thinking rounds so a
 *  long task never becomes a wall of near-identical steps. */
function splitRounds(groups: RenderGroup[]): RenderGroup[][] {
  const rounds: RenderGroup[][] = [];
  let current: RenderGroup[] = [];
  for (const group of groups) {
    if (group.kind === "reasoning" && current.length) {
      rounds.push(current);
      current = [];
    }
    current.push(group);
  }
  if (current.length) rounds.push(current);
  return rounds;
}

function countSteps(groups: RenderGroup[]): number {
  return groups.reduce((n, g) => n + (g.kind === "tools" ? g.blocks.length : 1), 0);
}

/**
 * WorkBuddy keeps the noisy middle out of the way: many reasoning + tool
 * steps collapse into a single "N steps" line. While the turn is live the
 * panel is open so the user can watch progress; once the answer settles it
 * folds back to the summary, leaving the conclusion as the visual focus.
 * Only the latest thinking round stays expanded — earlier rounds fold behind
 * one "show earlier steps" line, so the panel stays short even on long tasks.
 */
function ProcessTimeline({ groups, live, zh }: { groups: RenderGroup[]; live: boolean; zh: boolean }) {
  const [open, setOpen] = useState(live);
  useEffect(() => { if (!live) setOpen(false); }, [live]);
  const stepCount = countSteps(groups);

  const VISIBLE_ROUNDS = 1;
  const rounds = splitRounds(groups);
  const fold = rounds.length > VISIBLE_ROUNDS + 1;
  const older = fold ? rounds.slice(0, -VISIBLE_ROUNDS) : [];
  const recent = fold ? rounds.slice(-VISIBLE_ROUNDS) : rounds;
  const olderCount = countSteps(older.flat());

  const renderGroups = (list: RenderGroup[]) => list.map((group, i) => {
    if (group.kind === "reasoning") {
      return <ReasoningBlock key={`r-${group.block.id || i}`} block={group.block} live={live} zh={zh} />;
    }
    return <ToolGroup key={`t-${group.blocks[0]?.id || i}`} blocks={group.blocks} zh={zh} />;
  });

  return (
    <details className="oc-chat-process" open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>
        <ChevronRight className="oc-chat-process-chevron" aria-hidden="true" />
        <Wrench className="oc-chat-step-icon" aria-hidden="true" />
        <span>
          {live
            ? (zh ? `正在执行 · 已完成 ${stepCount} 步` : `Working · ${stepCount} steps`)
            : (zh ? `查看执行过程 · ${stepCount} 步` : `Show work · ${stepCount} steps`)}
        </span>
        {live && <span className="oc-chat-process-live">…</span>}
      </summary>
      <div className="oc-chat-process-body">
        {older.length > 0 && (
          <details className="oc-chat-process-earlier">
            <summary>
              <ChevronRight className="oc-chat-process-chevron" aria-hidden="true" />
              {zh ? `展开更早的 ${olderCount} 步` : `Show ${olderCount} earlier steps`}
            </summary>
            <div className="oc-chat-process-body">{renderGroups(older.flat())}</div>
          </details>
        )}
        {renderGroups(recent.flat())}
      </div>
    </details>
  );
}

/** Read an image File into a data URL suitable for both preview and files[].uri. */
function fileToAttachment(file: File): Promise<ChatAttachment | null> {
  if (!file.type.startsWith("image/")) return Promise.resolve(null);
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      resolve(result ? { name: file.name || "image", mime: file.type, uri: result } : null);
    };
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(file);
  });
}

const MODEL_OPTIONS = [
  { label: "SciReasoner Medium", desc: "科研专用" },
  { label: "SciReasoner Max", desc: "科研专用" },
];

const MODE_OPTIONS = [
  { label: "长交互智能体", desc: "长时间多步骤交互" },
  { label: "智能体", desc: "读写文件、执行代码" },
  { label: "规划", desc: "分析代码、制定方案" },
  { label: "提问", desc: "回答代码相关问题" },
];

function formatClock(ts: number): string {
  if (!ts) return "";
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** Thinking time — shown ONLY once the whole turn is settled. While the answer
 *  is in progress the user sees a "正在思考" indicator instead (no ticking
 *  number), because the requirement is: elapsed time, action buttons and
 *  compute usage all appear together, exactly when the answer finishes. */
function ThinkingDuration({ message, zh }: { message: ChatMessage; zh: boolean }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (message.completed) return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [message.completed]);
  if (!message.time) return null;
  const end = message.completed ? message.completed : now;
  const secs = Math.max(1, Math.round((end - message.time) / 1000));
  return <span className="oc-chat-duration">{zh ? `思考 ${secs} 秒` : `thought for ${secs}s`}</span>;
}

/**
 * Answer footer, mirroring the online workspace: a row of actionable icons
 * (copy / like / dislike / read aloud / share) followed by the compute usage,
 * then a row of follow-up suggestions. Everything here is a real client-side
 * action — no placeholder buttons. Suggestions feed the composer via onPrompt.
 * This is pure UI and never touches the OpenCode runtime.
 */
function AnswerActionBar({
  text,
  usage,
  zh,
  t,
  onPrompt,
  showFollowups,
}: {
  text: string;
  usage?: ReplyUsage;
  zh: boolean;
  t: (key: string) => string;
  onPrompt: (value: string) => void;
  showFollowups: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const [vote, setVote] = useState<"up" | "down" | null>(null);
  const [speaking, setSpeaking] = useState(false);

  useEffect(() => () => {
    if (typeof window !== "undefined" && "speechSynthesis" in window) window.speechSynthesis.cancel();
  }, []);

  const copy = async () => {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // Fallback for insecure contexts / older browsers.
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand("copy"); } catch { /* no-op */ }
      document.body.removeChild(ta);
    }
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  };

  const toggleSpeak = () => {
    if (!("speechSynthesis" in window)) return;
    if (speaking) {
      window.speechSynthesis.cancel();
      setSpeaking(false);
      return;
    }
    if (!text) return;
    const utter = new SpeechSynthesisUtterance(text);
    utter.lang = zh ? "zh-CN" : "en-US";
    utter.onend = () => setSpeaking(false);
    utter.onerror = () => setSpeaking(false);
    window.speechSynthesis.speak(utter);
    setSpeaking(true);
  };

  const share = async () => {
    if (!text) return;
    try {
      if (navigator.share) {
        await navigator.share({ title: "InnoScale", text });
      } else {
        await navigator.clipboard.writeText(text);
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1600);
      }
    } catch {
      // User dismissed the share sheet — nothing to do.
    }
  };

  const followups = zh
    ? ["展开讲讲关键细节", "给出可执行的下一步", "整理成表格"]
    : ["Explain in more detail", "Suggest next steps", "Organize into a table"];

  return (
    <div className="oc-chat-actionbar-wrap">
      <div className="oc-chat-actionbar">
        <div className="oc-chat-action-icons">
          <button type="button" className="oc-chat-action-icon" title={copied ? t("copied") : t("copy")}
            aria-label={t("copy")} onClick={() => void copy()}>
            {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
          </button>
          <button type="button" className={`oc-chat-action-icon${vote === "up" ? " on" : ""}`}
            title={t("like")} aria-label={t("like")} aria-pressed={vote === "up"}
            onClick={() => setVote((v) => (v === "up" ? null : "up"))}>
            <ThumbsUp className="h-3.5 w-3.5" />
          </button>
          <button type="button" className={`oc-chat-action-icon${vote === "down" ? " on" : ""}`}
            title={t("dislike")} aria-label={t("dislike")} aria-pressed={vote === "down"}
            onClick={() => setVote((v) => (v === "down" ? null : "down"))}>
            <ThumbsDown className="h-3.5 w-3.5" />
          </button>
          <button type="button" className={`oc-chat-action-icon${speaking ? " on" : ""}`}
            title={speaking ? t("stopRead") : t("readAloud")} aria-label={t("readAloud")}
            onClick={toggleSpeak}>
            {speaking ? <VolumeX className="h-3.5 w-3.5" /> : <Volume2 className="h-3.5 w-3.5" />}
          </button>
          <button type="button" className="oc-chat-action-icon" title={t("share")}
            aria-label={t("share")} onClick={() => void share()}>
            <Share2 className="h-3.5 w-3.5" />
          </button>
        </div>
        {usage && (
          <span className="oc-chat-usage" title={`${usage.tokens.toLocaleString()} tokens · ${usage.settled
            ? (zh ? "按账单结算" : "Settled usage")
            : (zh ? "本地估算" : "Estimated usage")}`}>
            <Gem className="h-3 w-3" />
            {zh ? `已消耗 ${usage.credits.toFixed(1)} 算力` : `${usage.credits.toFixed(1)} compute used`}
          </span>
        )}
      </div>
      {showFollowups && (
        <div className="oc-chat-followups">
          {followups.map((label) => (
            <button type="button" key={label} className="oc-chat-followup" onClick={() => onPrompt(label)}>
              {label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** File extensions the gateway can serve / preview as a downloadable artifact. */
const ARTIFACT_EXT = "(?:pptx|pdf|docx|xlsx|csv|md|txt|html|json|png|jpe?g|svg|webp|zip)";
// Absolute workspace paths written by the agent, in tool output or prose.
const ARTIFACT_PATH_RE = new RegExp(
  `(\\/research\\/[A-Za-z0-9_\\-.\\/\\u4e00-\\u9fff()（） ]+?\\.${ARTIFACT_EXT})`,
  "g",
);

interface Artifact {
  path: string;
  name: string;
  kind: "pptx" | "pdf" | "sheet" | "doc" | "image" | "archive" | "file";
}

/** Extract distinct artifact paths an assistant step produced or referenced. */
function extractArtifacts(message: ChatMessage): Artifact[] {
  const found = new Map<string, Artifact>();
  const sources: string[] = [];
  for (const block of message.blocks) {
    // Tool steps carry the authoritative output path in detail/result; prose
    // repeats it. Scan both but dedupe by path.
    if (block.detail) sources.push(block.detail);
    if (block.result) sources.push(block.result);
    if (block.text) sources.push(block.text);
  }
  for (const source of sources) {
    ARTIFACT_PATH_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = ARTIFACT_PATH_RE.exec(source)) !== null) {
      const pathValue = match[1].replace(/[),.;：]+$/, "");
      if (found.has(pathValue)) continue;
      // Skip library/template files that only appear inside tool output.
      if (/\/tools\/|\/site-packages\/|\/node_modules\/|\.tmp$/.test(pathValue)) continue;
      const name = pathValue.split("/").pop() || pathValue;
      const ext = name.split(".").pop()?.toLowerCase() ?? "";
      const kind: Artifact["kind"] =
        ext === "pptx" ? "pptx"
        : ext === "pdf" ? "pdf"
        : ["xlsx", "xls", "csv"].includes(ext) ? "sheet"
        : ["docx", "md", "txt", "doc"].includes(ext) ? "doc"
        : ["png", "jpg", "jpeg", "gif", "svg", "webp", "bmp", "ico"].includes(ext) ? "image"
        : ["zip", "tar", "gz", "rar", "7z"].includes(ext) ? "archive"
        : ext === "html" ? "file"
        : "file";
      found.set(pathValue, { path: pathValue, name, kind });
    }
  }
  return [...found.values()];
}

function artifactIcon(kind: Artifact["kind"]) {
  switch (kind) {
    case "pptx": return Presentation;
    case "pdf": return FileText;
    case "sheet": return FileSpreadsheet;
    case "image": return ImageIcon;
    case "archive": return FileArchive;
    case "doc": return FileText;
    default: return FileCode2;
  }
}

function ArtifactCards({ artifacts, zh, onOpen }: { artifacts: Artifact[]; zh: boolean; onOpen: (path: string) => void }) {
  if (artifacts.length === 0) return null;
  return (
    <div className="oc-chat-artifacts">
      {artifacts.map((artifact) => {
        const Icon = artifactIcon(artifact.kind);
        const rawUrl = `/api/files/raw?path=${encodeURIComponent(artifact.path)}&download=1`;
        return (
          <div key={artifact.path} className="oc-chat-artifact">
            <button type="button" className="oc-chat-artifact-main" title={artifact.path} onClick={() => onOpen(artifact.path)}>
              <span className={`oc-chat-artifact-icon oc-chat-artifact-${artifact.kind}`}>
                <Icon className="h-4 w-4" />
              </span>
              <span className="oc-chat-artifact-name">{artifact.name}</span>
              <span className="oc-chat-artifact-open">{zh ? "打开" : "Open"}</span>
            </button>
            <a
              className="oc-chat-artifact-dl"
              href={rawUrl}
              download={artifact.name}
              title={zh ? "下载文件" : "Download file"}
              aria-label={zh ? "下载文件" : "Download file"}
              onClick={(e) => e.stopPropagation()}
            >
              <Download className="h-3.5 w-3.5" />
            </a>
          </div>
        );
      })}
    </div>
  );
}

function MessageBubble({ message, streaming, zh, onPrompt, onOpenPreview, forceSettled }: { message: ChatMessage; streaming: boolean; zh: boolean; onPrompt: (value: string) => void; onOpenPreview?: (path: string) => void; forceSettled?: boolean }) {
  const t = useTranslations("agentRuntime");
  const isUser = message.role === "user";
  const groups = useMemo(() => groupBlocks(message.blocks), [message.blocks]);
  const artifacts = useMemo(() => extractArtifacts(message), [message.blocks]);

  // Once a turn settles, auto-open the first generated document (md / ppt / pptx /
  // html) in the right-hand preview panel so the result is immediately visible.
  // Guarded so re-renders and manual navigation never re-trigger it.
  const autoOpenedRef = useRef(false);
  const sawLiveRef = useRef(streaming);
  const finishedForAutoOpen = message.finish === "stop" || !!forceSettled;
  useEffect(() => { if (streaming) sawLiveRef.current = true; }, [streaming]);
  useEffect(() => {
    // Only auto-open for a turn that was live after this view mounted, so
    // revisiting an old session doesn't keep popping the preview open.
    if (!finishedForAutoOpen || streaming || !onOpenPreview || autoOpenedRef.current || !sawLiveRef.current) return;
    const target = artifacts.find((a) => /\.(md|markdown|pptx?|html?)$/i.test(a.name));
    if (!target) return;
    autoOpenedRef.current = true;
    onOpenPreview(target.path);
  }, [finishedForAutoOpen, streaming, artifacts, onOpenPreview]);

  if (isUser) {
    return (
      <div className="oc-chat-row oc-chat-row-user">
        <div className="oc-chat-ask">
          {message.attachments && message.attachments.length > 0 && (
            <div className="oc-chat-ask-images">
              {message.attachments.map((att, i) =>
                att.mime.startsWith("image/") ? (
                  <img key={i} src={att.uri} alt={att.name} className="oc-chat-ask-image" />
                ) : (
                  <span key={i} className="oc-chat-ask-file" data-testid="oc-message-file">
                    <FileText className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span>{att.name}</span>
                  </span>
                ),
              )}
            </div>
          )}
          {message.blocks
            .filter((block) => block.type === "text" && block.text)
            .map((block) => (
              <span key={block.id}>{block.text}</span>
            ))}
        </div>
        <div className="oc-chat-ask-meta">
          {formatClock(message.time)}
        </div>
      </div>
    );
  }

  // Only a terminal `finish:"stop"` settles the turn and reveals the action
  // bar. All steps' prose is accumulated in the body (see mergeTurns), so the
  // text is present from the first step but is labelled "思考记录" until the
  // answer actually finishes — then it becomes "结论". The action bar / usage
  // key off `settled`, never off the presence of visible text.
  const hasConclusion = groups.some(
    (group) => group.kind === "text" && group.blocks.some((b) => b.text.trim()),
  );
  const hasSteps = groups.some((group) => group.kind === "reasoning" || group.kind === "tools");
  const isInterrupted = Boolean(message.interrupted || forceSettled);
  // ONLY a terminal finish (or an explicit user stop / restored history with a
  // visible conclusion while not streaming) may reveal the action bar + usage.
  // `message.completed` is NOT terminal: every intermediate tool step carries a
  // completion timestamp, and `finish:"tool-calls"` is explicitly non-terminal.
  const isNonTerminalToolStep = Boolean(message.finish && !isTerminalFinish(message.finish));
  const settled =
    isTerminalFinish(message.finish)
    || isInterrupted
    || (!streaming && !isNonTerminalToolStep && hasConclusion);
  const finished = settled && !streaming;
  // While the turn is live, show the thinking indicator throughout — even if a
  // partial answer has begun streaming. It disappears only when fully settled.
  const thinking = streaming && !finished;
  // Split the process (reasoning + tools) from the prose (text). The process is
  // folded away; every step's prose accumulates at full width. It is labelled
  // "思考记录" while the turn is live and "结论" once the answer has settled —
  // never "结论" when the user interrupted the turn mid-stream.
  const processGroups = groups.filter((g) => g.kind !== "text");
  const textGroups = groups.filter((g) => g.kind === "text");
  const bodyLabel = finished ? (zh ? "结论" : "Conclusion") : (zh ? "思考记录" : "Notes");

  return (
    <div className="oc-chat-row oc-chat-row-assistant">
      <div className="oc-chat-avatar oc-chat-avatar-bot" aria-hidden="true">
        <Sparkles className="h-3.5 w-3.5" />
      </div>
      <div className="oc-chat-answer">
        <div className="oc-chat-answer-meta">
          {finished && hasConclusion && !isInterrupted && <ThinkingDuration message={message} zh={zh} />}
          {thinking && (
            <span className="oc-chat-answer-live">
              {/* WorkBuddy-style phase feedback: reflect what the agent is
                  actually doing instead of always saying "thinking" while the
                  prose is already streaming out (which reads as contradictory).
                  prose already visible -> writing; tools running -> working;
                  otherwise -> thinking. */}
              {zh
                ? (hasConclusion ? "正在生成回答…" : hasSteps ? "正在思考并执行中…" : "正在思考中…")
                : (hasConclusion ? "writing the answer…" : hasSteps ? "thinking & working…" : "thinking…")}
            </span>
          )}
        </div>
        {hasSteps && <ProcessTimeline groups={processGroups} live={thinking} zh={zh} />}
        {hasConclusion && (
          <>
            {isInterrupted && !streaming ? (
              <div className="oc-chat-interrupted-label">{zh ? "未完成回答" : "Incomplete reply"}</div>
            ) : (
              <div className="oc-chat-conclusion-mark">{bodyLabel}</div>
            )}
            <Markdown>{textGroups.map((g) => g.blocks.map((b) => b.text).join("\n\n")).join("\n\n")}</Markdown>
          </>
        )}
        {isInterrupted && !streaming && (
          <div className="oc-chat-interrupted-mark" role="status" data-testid="oc-chat-interrupted-mark">
            <Square className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span className="oc-chat-interrupted-text">
              {zh ? "已停止生成 · 以上内容尚未完成，请谨慎参考" : "Generation stopped · This reply is incomplete; review with caution."}
            </span>
            {onPrompt && (
              <button
                type="button"
                className="oc-chat-interrupted-continue"
                onClick={() => onPrompt(zh ? "请继续完成刚才未完成的回答。" : "Please continue and complete the interrupted reply.")}
              >
                {zh ? "继续生成" : "Continue"}
              </button>
            )}
          </div>
        )}
        {!isUser && onOpenPreview && (
          <ArtifactCards artifacts={artifacts} zh={zh} onOpen={onOpenPreview} />
        )}
        {message.error && (
          <div className="oc-chat-error" role="alert">
            <AlertCircle className="h-4 w-4 shrink-0" />
            <div>
              <strong>{t("modelErrorTitle")}</strong>
              <p>{message.error}</p>
            </div>
          </div>
        )}
        {thinking && (
          <div className="oc-chat-typing" aria-label={t("thinkingLabel")}>
            <span /><span /><span />
          </div>
        )}
        {/* 没有可见正文就绝不显示用量/操作栏——WorkBuddy 不会出现
            「还没回答就先扣费」的中间态。正文到达且终态都满足才展示。 */}
        {!message.error && finished && hasConclusion && (
          <AnswerActionBar
            text={textGroups.map((g) => g.blocks.map((b) => b.text).join("\n\n")).join("\n\n")}
            usage={isInterrupted ? undefined : message.usage}
            zh={zh}
            t={t}
            onPrompt={onPrompt}
            showFollowups={!isInterrupted}
          />
        )}
      </div>
    </div>
  );
}

/** Minimal parameter collector for the slash-skill menu. Pure front end: it
 *  formats `/slug key="value"` into the composer and never calls the runtime. */
function SkillParamDialog({
  skill,
  zh,
  onCancel,
  onSubmit,
}: {
  skill: Skill;
  zh: boolean;
  onCancel: () => void;
  onSubmit: (values: Record<string, string>) => void;
}) {
  const params = skill.parameters ?? [];
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(params.map((p) => [p.name, p.defaultValue ?? ""]))
  );

  useEffect(() => {
    setValues(Object.fromEntries(params.map((p) => [p.name, p.defaultValue ?? ""])));
  }, [skill.id]);

  const canSubmit = params.filter((p) => p.required).every((p) => values[p.name]?.trim());

  return (
    <div className="oc-skill-dialog-backdrop" role="presentation" onMouseDown={onCancel}>
      <div
        className="oc-skill-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={zh ? "填写技能参数" : "Fill skill parameters"}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="oc-skill-dialog-head">
          <span>{zh ? `填写「${skill.name}」参数` : `Fill “${skill.name}” parameters`}</span>
          <button type="button" className="oc-skill-dialog-close" onClick={onCancel} aria-label={zh ? "关闭" : "Close"}>
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="oc-skill-dialog-body">
          {params.map((param) => (
            <label className="oc-skill-field" key={param.name}>
              <span>
                {param.label || param.name}
                {param.required && <b className="oc-skill-required">*</b>}
              </span>
              {param.type === "boolean" ? (
                <input
                  type="checkbox"
                  checked={values[param.name] === "true"}
                  onChange={(event) => setValues((current) => ({ ...current, [param.name]: event.target.checked ? "true" : "false" }))}
                />
              ) : param.type === "select" ? (
                <select
                  value={values[param.name] ?? ""}
                  onChange={(event) => setValues((current) => ({ ...current, [param.name]: event.target.value }))}
                >
                  <option value="">{param.placeholder || (zh ? "请选择" : "Select")}</option>
                  {(param.options ?? []).map((option) => <option key={option} value={option}>{option}</option>)}
                </select>
              ) : (
                <input
                  type={param.type === "number" ? "number" : "text"}
                  value={values[param.name] ?? ""}
                  placeholder={param.placeholder}
                  onChange={(event) => setValues((current) => ({ ...current, [param.name]: event.target.value }))}
                />
              )}
            </label>
          ))}
        </div>
        <div className="oc-skill-dialog-foot">
          <button type="button" className="oc-skill-dialog-btn ghost" onClick={onCancel}>
            {zh ? "取消" : "Cancel"}
          </button>
          <button type="button" className="oc-skill-dialog-btn primary" disabled={!canSubmit} onClick={() => onSubmit(values)}>
            {zh ? "插入到输入框" : "Insert"}
          </button>
        </div>
      </div>
    </div>
  );
}

function collectOpencodeSessionIds(messages: ChatMessage[], currentSessionId?: string): string[] {
  const ids = new Set<string>();
  for (const m of messages) {
    if (m.opencodeSessionId) ids.add(m.opencodeSessionId);
  }
  if (currentSessionId) ids.add(currentSessionId);
  return [...ids];
}

function bootedSeedFor(ocSessionId: string): ChatMessage[] {
  if (!ocSessionId) return [];
  const booted = getBootedPrompt(ocSessionId);
  if (!booted) return [];
  return [{
    id: `local-${booted.time}`,
    role: "user",
    blocks: [{ id: `local-${booted.time}-p`, type: "text", text: booted.text }],
    error: null,
    time: booted.time,
  }];
}

export function OpencodeChat({ serverUrl, sessionId, productSessionId, workspaceId, locale, onGatewaySignal, onHistoryFallback, onOpenPreview, onFirstPrompt, onExecutingChange, onBindStop, initialPrompt, historyPreview, onInitialPromptConsumed, restoredDraft, contextBridged, sessionName, storageScope }: OpencodeChatProps) {
  const hosts = useHostOverview();
  const refreshHosts = hosts.refresh;
  const scope = storageScope ?? "anonymous";
  const hostRunning = hosts.stateOf(productSessionId) === "running";
  const [contextNoticeDismissed, setContextNoticeDismissed] = useState(false);
  const t = useTranslations("agentRuntime");
  const activeLocale = useLocale();
  const chatLocale = activeLocale === "zh" || activeLocale === "en" ? activeLocale : locale;
  const zh = chatLocale === "zh";
  const [messages, setMessages] = useState<ChatMessage[]>(() => bootedSeedFor(sessionId));
  // Live answer built from the Gateway's SSE event stream. Its text grows as
  // OpenCode emits parts, so the reply is revealed line by line while the
  // message poll remains the source of truth for finished turns.
  const [live, setLive] = useState<{ messageID: string; blocks: ChatBlock[]; time: number } | null>(null);
  const [busy, setBusy] = useState(false);
  // Explicit turn lifecycle: true the instant a question is submitted, false
  // only when OpenCode reports `session.idle` (or the poll sees the terminal
  // `finish:"stop"` message). This is the single source of truth for "the
  // answer is still being produced", so the thinking indicator appears
  // immediately and never disappears during a long tool-running turn.
  const [turnActive, setTurnActive] = useState(() => Boolean(getBootedPrompt(sessionId)));
  // Non-zero when the user pressed Stop: records the interrupted turn's start
  // stamp so that turn's last assistant message is shown as an interrupted reply
  // even though OpenCode never emitted a terminal `finish:"stop"`.
  const [interruptedTurn, setInterruptedTurn] = useState(0);
  const [input, setInput] = useState(() => readSessionDraft(scope, workspaceId, productSessionId));
  const [hydratedScope, setHydratedScope] = useState<string>(scope);
  // Transactional draft guard: while POST /prompt is starting, avoid race writes
  // until the scope is hydrated so auth resolution never wipes saved drafts (U51).
  const sendingDraftRef = useRef(false);
  useEffect(() => {
    if (hydratedScope === scope) return;
    const saved = readSessionDraft(scope, workspaceId, productSessionId);
    if (saved) setInput((current) => current || saved);
    setHydratedScope(scope);
  }, [scope, hydratedScope, workspaceId, productSessionId]);
  useEffect(() => {
    if (sendingDraftRef.current || hydratedScope !== scope) return;
    if (!scope && !input) return;
    writeSessionDraft(scope, workspaceId, productSessionId, input);
  }, [scope, hydratedScope, workspaceId, productSessionId, input]);
  // Cross-tab draft sync (U51): keep two tabs on the same session in step.
  useEffect(() => {
    if (!workspaceId || !productSessionId) return;
    const targetKey = draftStorageKey(scope || "anonymous", workspaceId, productSessionId);
    const onStorage = (event: StorageEvent) => {
      if (event.key !== targetKey) return;
      setInput(event.newValue ?? "");
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [scope, workspaceId, productSessionId]);
  // Keep local draft synced if a background cold-boot prompt failed while mounted.
  const lastRestoredDraftId = useRef<number | null>(null);
  useEffect(() => {
    if (!restoredDraft || restoredDraft.id === lastRestoredDraftId.current) return;
    lastRestoredDraftId.current = restoredDraft.id;
    if (restoredDraft.message === QUEUE_UPDATE_UNCONFIRMED || restoredDraft.message === QUEUE_CANCELLED) {
      // The original turn may already be running. Recover only the follow-up.
      setInput((current) => recoverDraft(restoredDraft.text, current));
      return;
    }
    setMessages((current) => current.filter((m) => !m.id.startsWith("local-")));
    turnActiveRef.current = false;
    setTurnActive(false);
    setNotice(
      restoredDraft.message
      || (zh ? "消息发送失败，已退回输入框，请重试" : "Failed to send message; restored to the input box."),
    );
    setInput((current) => current || restoredDraft.text);
  }, [restoredDraft, zh]);
  // 访客页任务模板卡点击后暂存的 prompt：登录后自动带出一次，随后清除。
  useEffect(() => {
    try {
      const pending = window.sessionStorage.getItem("innoscale:pendingPrompt");
      if (pending) {
        setInput(pending);
        window.sessionStorage.removeItem("innoscale:pendingPrompt");
        window.setTimeout(() => textareaRef.current?.focus(), 0);
      }
    } catch {
      /* sessionStorage 不可用时忽略 */
    }
  }, []);
  const [notice, setNotice] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [historyError, setHistoryError] = useState(false);
  // Authoritative compute settled by the gateway ledger, keyed by
  // opencodeSessionId (newest turn first per session), so rebuilding a sandbox
  // never overwrites historical turns from earlier sandboxes.
  const [settledUsageBySession, setSettledUsageBySession] = useState<SettledBySession>({});
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [agentMenuOpen, setAgentMenuOpen] = useState(false);
  // Persisted per-session model & agent mode choices (U52): survive reload,
  // session switch, and sandbox recycle.
  const modelKey = `ib:${scope || "anonymous"}:agent-model:${workspaceId}:${productSessionId}`;
  const modeKey = `ib:${scope || "anonymous"}:agent-mode:${workspaceId}:${productSessionId}`;
  const queuedKey = `innoscale:queued-followups:${productSessionId}`;
  const [model, setModel] = useState(() => {
    try { return window.localStorage.getItem(modelKey) || "SciReasoner Medium"; } catch { return "SciReasoner Medium"; }
  });
  const [mode, setMode] = useState(() => {
    try { return window.localStorage.getItem(modeKey) || "智能体"; } catch { return "智能体"; }
  });
  useEffect(() => {
    try { window.localStorage.setItem(modelKey, model); } catch { /* ignore */ }
  }, [modelKey, model]);
  useEffect(() => {
    try { window.localStorage.setItem(modeKey, mode); } catch { /* ignore */ }
  }, [modeKey, mode]);
  const [attachments, setAttachments] = useState<ChatAttachment[]>([]);
  const [steerConfirm, setSteerConfirm] = useState(false);
  // Follow-ups typed while a turn runs and chosen to "排队" instead of being
  // injected now. Persisted in sessionStorage so switching sessions or refreshing
  // does not silently evaporate queued follow-ups (U69).
  const [queued, setQueued] = useState<string[]>(() => {
    try {
      const raw = window.sessionStorage.getItem(queuedKey);
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string" && v.length > 0) : [];
    } catch { return []; }
  });
  useEffect(() => {
    try {
      if (queued.length > 0) window.sessionStorage.setItem(queuedKey, JSON.stringify(queued));
      else window.sessionStorage.removeItem(queuedKey);
    } catch { /* ignore */ }
  }, [queuedKey, queued]);
  const [queueHeld, setQueueHeld] = useState(false);
  const [skillIndex, setSkillIndex] = useState(0);
  const [paramSkill, setParamSkill] = useState<Skill | null>(null);
  const { skills } = useSkills(workspaceId || null);
  const messagesRef = useRef<ChatMessage[]>([]);
  // 切换会话时立刻还原已访问会话的正文，避免先闪一帧“只有输入框”的空白页。
  // 只缓存最近 40 个会话，防止长时间使用无限增长。
  const transcriptCacheRef = useRef<Map<string, ChatMessage[]>>(new Map());
  const scrollRef = useRef<HTMLDivElement>(null);
  const pinnedToBottomRef = useRef(true);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const modelMenuRef = useRef<HTMLDivElement>(null);
  const agentMenuRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const lastSentRef = useRef(0);
  const turnStartRef = useRef(0);
  // Fire the first-question auto-title at most once per session. Guarded by a
  // ref (not state) so a fast double-send cannot rename twice.
  const autoTitleRef = useRef(false);
  const historyRead = useRef<AbortController | null>(null);
  const retryAfter = useRef(0);
  const retryDelay = useRef(POLL_MS);
  const historyMounted = useRef(false);
  const unloadingRef = useRef(false);
  useEffect(() => {
    const markUnloading = () => { unloadingRef.current = true; };
    window.addEventListener("beforeunload", markUnloading);
    window.addEventListener("pagehide", markUnloading);
    return () => {
      window.removeEventListener("beforeunload", markUnloading);
      window.removeEventListener("pagehide", markUnloading);
    };
  }, []);
  const firstPollTimer = useRef<number | null>(null);
  const baseRef = useRef("");
  const liveAbortRef = useRef<AbortController | null>(null);
  const liveRef = useRef<{ messageID: string; blocks: Map<string, ChatBlock>; time: number } | null>(null);
  const settledTurnRef = useRef(0);
  const stoppedStream = useRef(false);
  // Cold-path: seed once from COS L1 when Gateway returns an empty transcript
  // or when resuming in a fresh sandbox (new opencodeSessionId) after queueing.
  // Bumps on every open and on cleanup, so an older poll cannot declare the
  // session empty while a newer read is still fetching history.
  const loadGen = useRef(0);
  const cosSeededForRef = useRef<string | null>(null);
  const turnActiveRef = useRef(false);

  useEffect(() => {
    messagesRef.current = messages;
    const element = scrollRef.current;
    if (element && pinnedToBottomRef.current) {
      element.scrollTop = element.scrollHeight;
    }
  }, [messages, live]);

  // Grow the composer with its content, capped so the transcript keeps room.
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
  }, [input]);

  useEffect(() => {
    if (!modelMenuOpen && !agentMenuOpen) return;
    const close = (event: MouseEvent) => {
      const target = event.target as Node;
      if (modelMenuRef.current && !modelMenuRef.current.contains(target)) setModelMenuOpen(false);
      if (agentMenuRef.current && !agentMenuRef.current.contains(target)) setAgentMenuOpen(false);
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [modelMenuOpen, agentMenuOpen]);

  const seedFromCos = useCallback(async (): Promise<ChatMessage[] | null> => {
    if (!workspaceId || !productSessionId) return [];
    try {
      const detail = await fetchAgentSessionDetail(workspaceId, productSessionId);
      // L1 export is order=asc; legacy bodies are chronological. Direction is
      // normalized later by toDisplayOrder (reverse once if newest-first).
      const raw = detail.opencode?.messages?.length ? detail.opencode.messages : detail.messages;
      return finalizeStoredTranscript(asArray(raw), sessionId);
    } catch {
      return null;
    }
  }, [workspaceId, productSessionId, sessionId]);

  const refresh = useCallback(async () => {
    // Timer, SSE idle and prompt completion share one read. A late callback
    // must never start polling a chat which has already been unmounted.
    if (!historyMounted.current || historyRead.current) return;
    const controller = new AbortController();
    historyRead.current = controller;
    const timeout = window.setTimeout(() => controller.abort(), 15_000);
    const token = loadGen.current;
    const sessionKey = `${productSessionId}:${sessionId}`;
    // Prefer asc so the list is already chronological; if a pin still returns
    // newest-first, toDisplayOrder reverses once without breaking alternation.
    const url = `${baseRef.current}/session/${encodeURIComponent(sessionId)}/message?order=asc&limit=200`;
    const hasPersisted = messagesRef.current.some(
      (message) => !message.id.startsWith("local-") && !message.id.startsWith("thinking-"),
    );
    try {
      const response = await fetch(url, {
        headers: {
          Accept: "application/json",
          "x-innoscale-session": productSessionId,
          "x-innoscale-history-fallback": "l1",
        },
        credentials: "same-origin",
        signal: controller.signal,
      });
      if (controller.signal.aborted || token !== loadGen.current) return;
      if (response.status === 204 && response.headers.get("x-innoscale-history-fallback") === "l1") {
        // The host exited during the read. Preserve the rendered transcript
        // until the host overview switches this session to ColdHistoryView.
        retryAfter.current = Date.now() + 5 * POLL_MS;
        void refreshHosts();
        onHistoryFallback?.();
        return;
      }
      if (!response.ok) throw new Error(`History read failed (HTTP ${response.status})`);
      const payload: unknown = await response.json();
      let list = normalizeRawMessages(asArray(payload), sessionId);
      if (token !== loadGen.current) return;
      retryDelay.current = POLL_MS;
      retryAfter.current = 0;

      // Keep a prior COS seed when Gateway is still empty (fresh/degraded /
      // 404 on a kept-but-missing OpenCode id). Ephemeral `local-*` placeholders
      // from cold/queued boots do NOT count as persisted history.
      if (list.length === 0 && hasPersisted && cosSeededForRef.current === sessionKey) {
        if (token !== loadGen.current) return;
        setHistoryError(false);
        setLoaded(true);
        return;
      }

      // On first load for this session (including queued/cold boots with a
      // local-* seed or a brand-new opencodeSessionId that already received the
      // new prompt), merge COS L1 history so prior answers are never dropped.
      let cosFailed = false;
      if (cosSeededForRef.current !== sessionKey || (list.length === 0 && !hasPersisted)) {
        const cosMessages = await seedFromCos();
        if (token !== loadGen.current) return;
        if (cosMessages !== null) {
          cosSeededForRef.current = sessionKey;
          if (cosMessages.length > 0) {
            list = mergeApiMessages(toDisplayOrder(cosMessages), list);
          }
        } else {
          cosFailed = true;
        }
      }

      const next = orderFromApi(list, messagesRef.current);
      if (next.length > 0 || !cosFailed) {
        setHistoryError(false);
      } else if (cosFailed && !hasPersisted) {
        setHistoryError(true);
      }
      if (sessionId && next.length > 0) {
        const cache = transcriptCacheRef.current;
        cache.delete(sessionId);
        cache.set(sessionId, next);
        while (cache.size > 40) {
          const oldest = cache.keys().next().value;
          if (!oldest) break;
          cache.delete(oldest);
        }
      }
      const changed = !sameMessages(messagesRef.current, next);
      // 永不冻结正文。此前 settle 后冻结消息流，导致最终正文（finish=stop
      // 的那一步）到达时被丢弃，只剩用量和空回复——这是严重 bug。
      // 完成态现在只由真正的终态驱动，不会出现「先用量后正文」，
      // 因此不需要冻结；即使有迟到的一步，正文也应照常出现。
      if (changed) {
        messagesRef.current = next;
        setMessages(next);
      }
      // Only the tail of this turn can settle it. Never let a prior answer
      // clear a pending user message or an intermediate tool completion.
      const tail = next.at(-1);
      const started = turnStartRef.current;
      if (tail?.role === "assistant" &&
          (isTerminalFinish(tail.finish) || tail.interrupted || tail.error) &&
          (!started || (tail.completed || tail.time) >= started - 2000)) {
        if (liveRef.current?.messageID === tail.id) {
          liveRef.current = null;
          setLive(null);
        }
        if (turnActiveRef.current) {
          settledTurnRef.current = started;
          lastSentRef.current = 0;
          turnActiveRef.current = false;
          setTurnActive(false);
          acknowledgeBootedPrompt(sessionId, started);
          try { sessionStorage.removeItem(activeTurnKey(sessionId)); } catch { /* storage unavailable */ }
          void refreshHosts();
        }
      }
      if (token !== loadGen.current) return;
      setLoaded(true);
    } catch {
      if (token !== loadGen.current) return;
      // Keep visible history, slow down failed background reads, and let
      // the user retry immediately if neither source has a transcript.
      retryDelay.current = Math.min(retryDelay.current * 2, 30_000);
      retryAfter.current = Date.now() + retryDelay.current;
      if (!hasPersisted) {
        const seeded = await seedFromCos();
        if (token !== loadGen.current) return;
        setHistoryError(!seeded?.length);
        if (seeded && seeded.length > 0) {
          cosSeededForRef.current = sessionKey;
          const next = orderFromApi(seeded, messagesRef.current);
          messagesRef.current = next;
          setMessages(next);
        }
      }
      setLoaded(true);
    } finally {
      window.clearTimeout(timeout);
      if (historyRead.current === controller) historyRead.current = null;
    }
  }, [sessionId, productSessionId, seedFromCos, refreshHosts, onHistoryFallback]);

  useEffect(() => {
    // serverUrl is the Gateway's same-origin path (`/api/opencode`). Keep it
    // relative so the browser sends the auth cookie and the host stays the one
    // the user actually visited.
    baseRef.current = `${serverUrl.replace(/\/+$/, "")}/api`;
    ++loadGen.current;
    cosSeededForRef.current = null;
    // 有缓存就同步还原。没有缓存时保持未加载，欢迎页要等 Gateway / COS 确认是空会话才出现。
    const cached = sessionId ? transcriptCacheRef.current.get(sessionId) : undefined;
    const initial = cached ? [...cached] : bootedSeedFor(sessionId);
    setMessages(initial);
    messagesRef.current = initial;
    setLoaded(false);
    setHistoryError(false);
    setNotice(null);
    // 进行中的轮次跨页面切换保留：去设置页再回来时「思考中」不得消失。
    // 只认最近 30 分钟内的轮次，避免历史残留把已完成回答标成进行中。
    let activeTurn = 0;
    if (sessionId) {
      try {
        const raw = window.sessionStorage.getItem(activeTurnKey(sessionId));
        const value = Number(raw);
        if (value > 0 && Date.now() - value < 30 * 60 * 1000) activeTurn = value;
        else window.sessionStorage.removeItem(activeTurnKey(sessionId));
      } catch { /* sessionStorage 不可用时忽略 */ }
    }
    turnStartRef.current = activeTurn;
    lastSentRef.current = activeTurn;
    turnActiveRef.current = activeTurn > 0;
    setTurnActive(activeTurn > 0);
    setInterruptedTurn(0);
    settledTurnRef.current = 0;
    stoppedStream.current = false;
    pinnedToBottomRef.current = true;
    const element = scrollRef.current;
    if (element && initial.length === 0) element.scrollTop = 0;
    historyMounted.current = true;
    retryDelay.current = POLL_MS;
    retryAfter.current = 0;
    void refresh();
    const poll = window.setInterval(() => {
      if (Date.now() >= retryAfter.current) void refresh();
    }, POLL_MS);
    return () => {
      loadGen.current += 1;
      historyMounted.current = false;
      historyRead.current?.abort();
      historyRead.current = null;
      window.clearInterval(poll);
      if (firstPollTimer.current !== null) window.clearTimeout(firstPollTimer.current);
    };
  }, [serverUrl, sessionId, refresh]);

  useEffect(() => {
    setSettledUsageBySession({});
  }, [productSessionId]);

  // Replace the local token estimate with the authoritative ledger value once
  // a turn settles. Query every OpenCode session present in the transcript
  // (including earlier sandboxes restored from COS L1) and key by session id
  // so a newly rebuilt sandbox can never overwrite earlier rounds' credits.
  const billingSessionKey = useMemo(
    () => collectOpencodeSessionIds(messages, sessionId).join(","),
    [messages, sessionId],
  );
  useEffect(() => {
    let cancelled = false;
    if (!sessionId || messages.length === 0) return;
    const hasAssistant = messages.some((message) => message.role === "assistant" && !message.interrupted);
    if (!hasAssistant) return;
    const ids = billingSessionKey ? billingSessionKey.split(",").filter(Boolean) : [sessionId];
    const query = ids.length > 1
      ? `sessions=${encodeURIComponent(ids.join(","))}`
      : `session=${encodeURIComponent(ids[0] ?? sessionId)}`;

    const expected = messages.filter((message) =>
      message.role === "assistant" && !message.interrupted && !message.error &&
      message.usage && message.opencodeSessionId === sessionId && isTerminalFinish(message.finish),
    ).length;
    const load = async (): Promise<boolean> => {
      try {
        const response = await fetch(`/api/billing/session-usage?${query}`, {
          credentials: "same-origin",
          headers: { Accept: "application/json" },
        });
        if (!response.ok) return false;
        const data = await response.json();
        const parsed = parseSettledUsageBySession(data, ids[0] ?? sessionId);
        if (cancelled) return true;
        if (Object.keys(parsed).length > 0) {
          setSettledUsageBySession((prev) => ({ ...prev, ...parsed }));
        }
        return (parsed[sessionId]?.length ?? 0) >= expected;
      } catch {
        return false;
      }
    };

    // Refresh can land between finish=stop and ledger commit. An unchanged
    // transcript does not re-trigger this effect. Older sandbox rows alone
    // do not confirm that the current sandbox has settled.
    let retry: number | undefined;
    let remaining = 10;
    const reconcile = async () => {
      const complete = await load();
      if (cancelled) return;
      if (turnActive || (!complete && expected > 0 && remaining-- > 0)) {
        retry = window.setTimeout(() => void reconcile(), 1500);
      }
    };
    void reconcile();
    return () => { cancelled = true; window.clearTimeout(retry); };
  }, [sessionId, billingSessionKey, messages, turnActive]);

  // Keep the gateway-failure detection that used to live in the iframe slot.
  // Wrapping this window's fetch covers every request this component makes;
  // resource-timing observation is only needed for the iframe's separate realm.
  useEffect(() => {
    return installGatewayWatch({ gatewayUrl: serverUrl, onSignal: onGatewaySignal });
  }, [serverUrl, onGatewaySignal]);

  // Subscribe to the Gateway's forwarded OpenCode event stream. The Gateway
  // requires the product-session header on every request, so a plain
  // EventSource will not do — fetch with an AbortController is used instead.
  // Scope both v2 deltas and legacy part snapshots to this session. The
  // message poll still owns finished turns and their usage/completion.
  useEffect(() => {
    liveAbortRef.current?.abort();
    liveRef.current = null;
    setLive(null);
    const controller = new AbortController();
    liveAbortRef.current = controller;
    const url = `${baseRef.current}/event`;

    // Real OpenCode wraps event data in `properties`; the local mock uses
    // `payload`. Read either so the handler works in both environments.
    const envelopeData = (raw: unknown) => {
      const env = record(raw);
      return { ...record(env.payload), ...record(env.properties), ...record(env.data) };
    };
    const applyDelta = (type: string, data: Record<string, unknown>) => {
      const messageID = text(data.assistantMessageID);
      if (!messageID || data.sessionID !== sessionId || stoppedStream.current) return;
      const persisted = messagesRef.current.find(m => m.id === messageID);
      if (persisted && (isTerminalFinish(persisted.finish) || persisted.interrupted)) return;
      const kind = type.startsWith("session.reasoning.") ? "reasoning" : "text";
      const key = `${kind}-${number(data.ordinal) ?? 0}`;
      const prior = liveRef.current;
      const current = prior?.messageID === messageID ? prior :
        { messageID, blocks: new Map<string, ChatBlock>(), time: Date.now() };
      const value = type.endsWith(".ended") ? text(data.text)
        : (current.blocks.get(key)?.text ?? "") + text(data.delta);
      if (!value) return;
      current.blocks.set(key, { id: `live-${key}`, type: kind, text: value });
      liveRef.current = current;
      setLive({ messageID, blocks: [...current.blocks.values()], time: current.time });
    };
    const applyPart = (raw: unknown) => {
      if (stoppedStream.current) return;
      const part = record(envelopeData(raw).part);
      if (text(part.sessionID) !== sessionId) return;
      const partType = text(part.type);
      const isTool = partType === "tool" || partType === "tool_use" || partType === "tool_call";
      const isReasoning = partType === "reasoning" || partType === "thinking";
      if (partType !== "text" && !isReasoning && !isTool) return;
      const body = isReasoning ? reasoningText(part) : text(part.text);
      if (!isTool && !body) return;
      const partId = text(part.id) || `${partType}-0`;
      const messageID = text(part.messageID) || "live";
      const current = liveRef.current ?? { messageID, blocks: new Map<string, ChatBlock>(), time: Date.now() };
      current.messageID = messageID;
      if (isTool) {
        const parsed = parseToolPart(part);
        current.blocks.set(partId, {
          id: `live-${partId}`,
          type: "tool",
          text: parsed.result,
          tool: parsed.tool,
          state: parsed.state,
          detail: parsed.detail,
          result: parsed.result,
          duration: parsed.duration,
        });
      } else {
        current.blocks.set(partId, {
          id: `live-${partId}`,
          type: isReasoning ? "reasoning" : "text",
          text: body,
        });
      }
      liveRef.current = current;
      setLive({ messageID, blocks: [...current.blocks.values()], time: current.time });
    };

    let reconnect: number | undefined;
    let delay = 1_000;
    const run = async () => {
      try {
        const response = await fetch(url, {
          headers: {
            Accept: "text/event-stream",
            "x-innoscale-session": productSessionId,
          },
          credentials: "same-origin",
          signal: controller.signal,
        });
        if (!response.ok || !response.body) return;
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        while (!controller.signal.aborted) {
          const { value, done } = await reader.read();
          if (done) break;
          delay = 1_000;
          buffer += decoder.decode(value, { stream: true });
          buffer = buffer.replace(/\r\n/g, "\n");
          let split: number;
          while ((split = buffer.indexOf("\n\n")) >= 0) {
            const frame = buffer.slice(0, split);
            buffer = buffer.slice(split + 2);
            const dataLine = frame.split("\n").find((line) => line.startsWith("data:"));
            if (!dataLine) continue;
            let event: unknown;
            try {
              event = JSON.parse(dataLine.slice(5).trim());
            } catch {
              continue;
            }
            const type = text(record(event).type);
            if (controller.signal.aborted) return;
            const data = envelopeData(event);
            if (type === "message.part.updated") {
              applyPart(event);
            } else if (data.sessionID === sessionId) {
              if (/^session\.(text|reasoning)\.(delta|ended)$/.test(type)) {
                applyDelta(type, data);
              } else if (type === "session.execution.started") {
                stoppedStream.current = false;
              } else if (type === "session.idle" || /^session\.execution\.(succeeded|failed|interrupted)$/.test(type)) {
                // Keep visible prose until the final authoritative poll arrives.
                void refresh();
                void refreshHosts();
              }
            }
          }
        }
      } catch {
        // Aborted on session change/unmount, or the stream is unavailable —
        // either way the message poll keeps the UI correct.
      } finally {
        if (!controller.signal.aborted) {
          reconnect = window.setTimeout(() => void run(), delay);
          delay = Math.min(delay * 2, 15_000);
        }
      }
    };
    void run();
    return () => {
      window.clearTimeout(reconnect);
      controller.abort();
      liveAbortRef.current = null;
      liveRef.current = null;
    };
  }, [serverUrl, sessionId, productSessionId, refresh, refreshHosts]);

  // A live answer can start before the first poll returns, so keep the thread
  // visible whenever SSE has content for this turn.
  const empty = useMemo(() => messages.length === 0 && !live, [messages.length, live]);
  const lastMessage = messages[messages.length - 1];
  // An optimistic user bubble can appear seconds before OpenCode accepts
  // the prompt. Interrupting an idle runtime in that window is a no-op.
  const awaitingDispatch = !hostRunning && !live && (!lastMessage || lastMessage.id.startsWith("local-"));
  // An answer counts as in-flight while its POST is pending OR while the latest
  // assistant turn has not reported a completion timestamp. This keeps the live
  // duration ticking through polling, not just during the short POST window.
  // `time===0` means "unknown" (COS/Gateway omitted it) — never treat that as
  // an in-flight turn, or restored history stays stuck on Stop / 「思考记录」.
  const assistantInFlight =
    !!lastMessage &&
    lastMessage.role === "assistant" &&
    (!lastMessage.completed || lastMessage.finish === "tool-calls") &&
    !isTerminalFinish(lastMessage.finish) &&
    !lastMessage.error &&
    !lastMessage.interrupted &&
    lastMessage.time > 0 &&
    Date.now() - lastMessage.time < 5 * 60 * 1000;
  const turnAlreadySettled =
    settledTurnRef.current > 0 && settledTurnRef.current >= turnStartRef.current;
  const lastAssistantTerminal =
    !!lastMessage &&
    lastMessage.role === "assistant" &&
    (isTerminalFinish(lastMessage.finish) || Boolean(lastMessage.interrupted || lastMessage.error));
  // A recent send only counts as a steer window while the turn has not settled.
  // Once the assistant finishes (e.g. a fast 2–5s reply), immediately allow the
  // next turn without falsely showing the "当前任务还在进行中" Steer banner.
  const recentSend =
    !turnAlreadySettled &&
    !lastAssistantTerminal &&
    Date.now() - lastSentRef.current < 12 * 1000;
  // 用户已点停止的这一轮不再算进行中：否则 assistantInFlight / recentSend 会
  // 让停止按钮和「思考中」在停止后继续残留，看起来「停不下来」。
  const stoppedThisTurn = interruptedTurn > 0 && interruptedTurn >= turnStartRef.current;
  // `streaming` drives both the steer confirmation and the "正在思考" indicator.
  // turnActive is set the instant the question is submitted and cleared only on
  // a terminal poll, so the whole tool-running wait is visible —
  // no 12-second blank window. A finished answer never looks live.
  const effectiveHostRunning =
    hostRunning &&
    !stoppedThisTurn &&
    (!lastMessage ||
      lastMessage.role === "user" ||
      (!lastMessage.interrupted && (!lastMessage.completed || !isTerminalFinish(lastMessage.finish))));
  const streaming = !stoppedThisTurn && (Boolean(live) || (!lastAssistantTerminal &&
    ((turnActive && (loaded || hostRunning || !!lastMessage)) || busy || assistantInFlight ||
      (recentSend && loaded) || effectiveHostRunning)));

  useEffect(() => {
    if (!streaming) setSteerConfirm(false);
  }, [streaming]);

  useEffect(() => {
    onExecutingChange?.(streaming);
    return () => onExecutingChange?.(false);
  }, [streaming, onExecutingChange]);

  // Merge the SSE-fed live answer into the timeline. While OpenCode is still
  // writing, the poll either shows no assistant turn yet or one with sparse
  // blocks; in that window the live text is rendered in place so the answer
  // unfolds line by line. Once the poll reports a completed turn, it wins and
  // the authoritative poll retires the matching live overlay.
  const viewMessages = useMemo(() => {
    if (!live) {
      // Turn is open but nothing has streamed back yet (the model is thinking
      // before its first token / first tool call). Insert an empty assistant
      // row so the reply slot — avatar + "正在思考" + pulse dots — is on screen
      // from the instant the question is sent, never a dead blank gap.
      const last = messages[messages.length - 1];
      if ((turnActive || effectiveHostRunning) && (!last || last.role === "user")) {
        return [...messages, {
          id: `thinking-${turnStartRef.current}`,
          role: "assistant",
          blocks: [],
          error: null,
          time: turnStartRef.current || Date.now(),
        } satisfies ChatMessage];
      }
      return messages;
    }
    const last = messages[messages.length - 1];
    const liveMsg: ChatMessage = {
      id: live.messageID,
      role: "assistant",
      blocks: live.blocks,
      error: null,
      time: live.time,
    };
    if (last?.id === live.messageID && (last.interrupted || isTerminalFinish(last.finish))) return messages;
    if (last && last.role === "assistant" && !last.interrupted && !last.error && !isTerminalFinish(last.finish)) {
      // Multi-step OpenCode turns emit intermediate `finish:"tool-calls"` rows
      // that already carry `completed > 0`, followed by a new live messageID.
      // Always fold the live stream into that same open assistant turn instead
      // of splitting into two bot bubbles or prematurely settling the first one.
      if (last.id !== live.messageID) {
        const mergedBlocks = [...last.blocks];
        const byId = new Map<string, number>();
        mergedBlocks.forEach((b, idx) => byId.set(b.id, idx));
        for (const block of live.blocks) {
          const existingIdx = byId.get(block.id);
          if (existingIdx !== undefined) mergedBlocks[existingIdx] = block;
          else {
            byId.set(block.id, mergedBlocks.length);
            mergedBlocks.push(block);
          }
        }
        return [
          ...messages.slice(0, -1),
          { ...last, blocks: mergedBlocks, completed: undefined, finish: undefined },
        ];
      }
      // Same messageID: reconnecting midway through a stream only yields the
      // suffix. Never replace a longer polled answer or hide an earlier tool.
      const priorText = last.blocks.filter(b => b.type === "text").map(b => b.text).join("");
      const incoming = live.blocks.filter(b => b.type === "text").map(b => b.text).join("");
      if (priorText && !incoming.startsWith(priorText)) return messages;
      const tools = last.blocks.filter(b => b.type === "tool");
      if (tools.length && !live.blocks.some(b => b.type === "tool")) liveMsg.blocks = [...tools, ...live.blocks];
      return [...messages.slice(0, -1), { ...liveMsg, id: last.id, time: last.time || live.time }];
    }
    return [...messages, liveMsg];
  }, [messages, live, turnActive, effectiveHostRunning]);
  const finalMessages = useMemo(
    () => applySettledCreditsBySession(viewMessages, settledUsageBySession, sessionId),
    [viewMessages, settledUsageBySession, sessionId],
  );
  const viewLast = finalMessages[finalMessages.length - 1];

  const send = useCallback(async (opts?: { confirmedSteer?: boolean; overrideText?: string }) => {
    const fromComposer = opts?.overrideText === undefined;
    const value = (opts?.overrideText ?? input).trim();
    const sentAttachments = fromComposer ? attachments : [];
    const hasImages = sentAttachments.length > 0;
    if (!value && !hasImages) return;
    // If an answer is still streaming, ask for a second confirmation (WorkBuddy
    // style) before injecting a follow-up. OpenCode delivers it as `steer`.
    if (streaming && !opts?.confirmedSteer) {
      setSteerConfirm(true);
      return;
    }
    setSteerConfirm(false);
    setQueueHeld(false);
    if (fromComposer) {
      sendingDraftRef.current = true;
      setInput("");
      setAttachments([]);
      // Clear persisted draft immediately on submit so refreshing mid-generation
      // (while OpenCode's streaming /prompt request is still open) never puts the
      // just-sent prompt back into the composer and hides the Stop button (U31).
      // Any refusal or network error restores the draft via restoreComposer().
      clearSessionDraft(scope, workspaceId, productSessionId);
    }
    setHistoryError(false);
    setNotice(null);
    // A refused post gives the text back instead of losing it.
    const restoreComposer = () => {
      if (value) {
        setInput((current) => current || value);
        writeSessionDraft(scope, workspaceId, productSessionId, value);
      }
      if (hasImages) setAttachments((current) => (current.length > 0 ? current : sentAttachments));
    };
    const posting = !busy;
    if (posting) setBusy(true);
    const stamp = Date.now();
    lastSentRef.current = stamp;
    const placeholder: ChatMessage = {
      id: `local-${stamp}`,
      role: "user",
      blocks: value ? [{ id: `local-${stamp}-p`, type: "text", text: value }] : [],
      error: null,
      time: stamp,
      attachments: hasImages ? sentAttachments : undefined,
    };
    setMessages((current) => appendLocal(current, placeholder));
    pinnedToBottomRef.current = true;
    // Open the thinking state NOW, before the POST round-trip, so the reply
    // slot appears immediately and stays visible through the whole turn.
    turnStartRef.current = stamp;
    lastSentRef.current = stamp;
    try { sessionStorage.setItem(activeTurnKey(sessionId), String(stamp)); } catch { /* ignore */ }
    settledTurnRef.current = 0;
    stoppedStream.current = false;
    liveRef.current = null;
    setLive(null);
    setInterruptedTurn(0);
    turnActiveRef.current = true;
    setTurnActive(true);

    const hasTextAttachment = sentAttachments.some((a) => !a.mime.startsWith("image/"));
    const body: Record<string, unknown> = {
      text: value || (hasTextAttachment
        ? (zh ? "请查看并分析附件中的文本内容" : "Please review and analyze the attached text file")
        : (zh ? "请分析这张图片" : "Please analyze this image")),
    };
    if (hasImages) {
      // Verified against opencode v2.1.4: files[].uri accepts a data URL and the
      // relay decodes it. Raw base64 is also accepted; data URL renders inline.
      body.files = sentAttachments.map((a) => ({ uri: a.uri, mime: a.mime, name: a.name }));
    }
    try {
      const response = await fetch(`${baseRef.current}/session/${encodeURIComponent(sessionId)}/prompt`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "x-innoscale-session": productSessionId,
        },
        credentials: "same-origin",
        body: JSON.stringify(body),
      });
      if (!response.ok) {
        sendingDraftRef.current = false;
        const errText = await response.text().catch(() => "");
        setNotice(promptRefusalText(response.status, errText, zh));
        setMessages((current) => current.filter((m) => m.id !== placeholder.id));
        lastSentRef.current = 0;
        turnActiveRef.current = false;
        setTurnActive(false);
        restoreComposer();
        try { sessionStorage.removeItem(activeTurnKey(sessionId)); } catch { /* ignore */ }
        // Mid-session balance exhaustion (402): trigger runtime re-check so
        // OpenCodeRuntime transitions to BillingCard with read-only history (U47).
        if (response.status === 402) {
          onHistoryFallback?.();
        }
      } else {
        sendingDraftRef.current = false;
        if (fromComposer) clearSessionDraft(scope, workspaceId, productSessionId);
        // Keep the optimistic user bubble on screen until the poll's real
        // message arrives — orderFromApi retires it by matching text. This
        // removes the ~1s gap where the just-sent question vanished.
        if (historyMounted.current) {
          if (firstPollTimer.current !== null) window.clearTimeout(firstPollTimer.current);
          firstPollTimer.current = window.setTimeout(() => void refresh(), FIRST_POLL_MS);
        }
        // Auto-title on the first successful question. The parent owns the
        // default-name check; we only guarantee one fire per session.
        if (value && !autoTitleRef.current) {
          autoTitleRef.current = true;
          onFirstPrompt?.(value);
        }
      }
    } catch (error) {
      sendingDraftRef.current = false;
      // Page refresh / navigation aborts the open streaming /prompt fetch;
      // never restore the already-submitted prompt into localStorage during
      // unload or it will reappear after reload and hide the Stop button (U31).
      if (unloadingRef.current || !historyMounted.current) return;
      setNotice(error instanceof Error ? error.message : String(error));
      setMessages((current) => current.filter((m) => m.id !== placeholder.id));
      lastSentRef.current = 0;
      turnActiveRef.current = false;
      setTurnActive(false);
      restoreComposer();
      try { sessionStorage.removeItem(activeTurnKey(sessionId)); } catch { /* ignore */ }
    } finally {
      if (posting) setBusy(false);
    }
  }, [input, attachments, streaming, busy, zh, scope, workspaceId, sessionId, productSessionId, refresh, onFirstPrompt, onHistoryFallback]);

  // A message carried over from the cold view (typed while the host was
  // asleep or off) goes out once, as soon as the transcript is loaded.
  const initialSentRef = useRef(false);
  useEffect(() => {
    const text = initialPrompt?.trim();
    if (!text || initialSentRef.current || !loaded) return;
    initialSentRef.current = true;
    onInitialPromptConsumed?.();
    void send({ overrideText: text, confirmedSteer: true });
  }, [initialPrompt, loaded, send, onInitialPromptConsumed]);

  // Queued follow-ups: send the next one when the current turn has settled.
  useEffect(() => {
    if (streaming || busy || queueHeld || queued.length === 0 || !loaded) return;
    const [next, ...rest] = queued;
    setQueued(rest);
    void send({ overrideText: next, confirmedSteer: true });
  }, [streaming, busy, queueHeld, queued, loaded, send]);

  const queueCurrentInput = useCallback(() => {
    const value = input.trim();
    if (!value) return;
    setQueued((current) => [...current, value]);
    setInput("");
    setSteerConfirm(false);
  }, [input]);

  // OpenCode returns HTTP 200 even when the turn completed before the click.
  // Only a confirmed interrupt can turn an ordinary answer into a stopped one.
  const stoppingRef = useRef(false);
  const stopGeneration = useCallback(async () => {
    if (stoppingRef.current) return;
    stoppingRef.current = true;
    const generation = loadGen.current;
    const started = turnStartRef.current;
    const turn = turnStartRef.current || Date.now();
    setSteerConfirm(false);
    setQueueHeld(true);
    setNotice(zh ? "正在停止生成…" : "Stopping generation…");
    const stillCurrent = () => generation === loadGen.current && started === turnStartRef.current;
    try {
      const response = await fetch(`${baseRef.current}/session/${encodeURIComponent(sessionId)}/interrupt`, {
        method: "POST",
        keepalive: true,
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "x-innoscale-session": productSessionId,
        },
        credentials: "same-origin",
        body: "{}",
      });
      const result = response.ok ? record(await response.json()) : {};
      if (!stillCurrent()) return;
      if (result.interrupted === true) {
        stoppedStream.current = true;
        acknowledgeBootedPrompt(sessionId, turn);
        liveRef.current = null;
        setLive(null);
        settledTurnRef.current = turn;
        lastSentRef.current = 0;
        turnActiveRef.current = false;
        setTurnActive(false);
        setBusy(false);
        setInterruptedTurn(turn);
        try { sessionStorage.removeItem(activeTurnKey(sessionId)); } catch { /* ignore */ }
        setNotice(zh ? "已停止生成" : "Generation stopped");
      } else if (result.interrupted === false) {
        setNotice(null);
      } else {
        setNotice(zh ? "未能确认停止，请重试" : "Could not confirm stop. Please retry.");
      }
    } catch {
      if (stillCurrent()) setNotice(zh ? "未能确认停止，请重试" : "Could not confirm stop. Please retry.");
    } finally {
      stoppingRef.current = false;
    }
    if (stillCurrent()) await refresh();
  }, [sessionId, productSessionId, refresh, zh]);

  useEffect(() => {
    onBindStop?.(stopGeneration);
    return () => onBindStop?.(null);
  }, [onBindStop, stopGeneration]);

  // Slash skill autocomplete. Mirrors the production agent panel: only the
  // leading `/query` token is interpreted; once a space is typed the menu
  // closes and the text becomes an ordinary prompt (possibly `/slug args`).
  const slashActive = input.startsWith("/") && !/\s/.test(input);
  const slashQuery = slashActive ? input.slice(1).toLowerCase() : "";
  const matchingSkills = useMemo(
    () => skills.filter((skill) =>
      skill.isEnabled &&
      (!slashQuery || skill.slug.toLowerCase().includes(slashQuery) || skill.name.toLowerCase().includes(slashQuery))
    ),
    [skills, slashQuery]
  );
  const showSkillMenu = slashActive && !paramSkill;

  useEffect(() => { setSkillIndex(0); }, [slashQuery]);

  const insertSkill = useCallback((skill: Skill, values: Record<string, string> = {}) => {
    const args = Object.entries(values)
      .filter(([, value]) => value !== "")
      .map(([key, value]) => `${key}="${value}"`)
      .join(" ");
    setInput(`/${skill.slug}${args ? ` ${args}` : " "}`);
    setParamSkill(null);
    setSkillIndex(0);
    window.setTimeout(() => textareaRef.current?.focus(), 0);
  }, []);

  const handleSkillSelect = useCallback((skill: Skill) => {
    if (skill.parameters && skill.parameters.length > 0) {
      setParamSkill(skill);
      return;
    }
    insertSkill(skill);
  }, [insertSkill]);

  // 空态任务模板卡：标题 + 一句说明 + 点击填入输入框的完整 prompt。
  const suggestions = useMemo(
    () =>
      zh
        ? [
            { icon: FileText, title: "读一篇论文", desc: "上传文献，提炼要点与创新处",
              prompt: "帮我读一篇论文，请按研究问题、方法、主要结论、局限与可复现性五个方面总结，并指出值得跟进的问题。" },
            { icon: Sparkles, title: "分析实验数据", desc: "上传表格，完成统计与可视化",
              prompt: "帮我分析上传的实验数据：先做数据清洗与描述性统计，再做显著性检验，给出关键发现与可视化建议。" },
            { icon: Search, title: "检索研究进展", desc: "围绕课题，梳理最新研究脉络",
              prompt: "帮我检索并梳理某研究方向的最新进展：按时间线归纳代表性工作，比较方法异同，给出值得借鉴的思路。" },
          ]
        : [
            { icon: FileText, title: "Read a paper", desc: "Summarize methods and findings",
              prompt: "Read this paper and summarize it across research question, methods, key findings, limitations and reproducibility." },
            { icon: Sparkles, title: "Analyze experimental data", desc: "Statistics and visualization",
              prompt: "Analyze the uploaded experimental data: clean it, run descriptive statistics and significance tests, then suggest visualizations." },
            { icon: Search, title: "Search research progress", desc: "Map the latest work in a field",
              prompt: "Survey recent progress in a research area: timeline the representative work, compare approaches and highlight ideas worth adopting." },
          ],
    [zh],
  );


  // 历史还没回来时不要先画主入口。等这一轮加载结束：有消息就直接出对话，
  // 拉取失败展示错误重试态，确认是全新空会话才出欢迎页。
  const awaitingHistory = !loaded && empty;
  const isHistoryError = loaded && empty && historyError;
  const isTitledEmpty = Boolean(sessionName && !isDefaultSessionName(sessionName));
  const isEmptyHero = loaded && empty && !historyError && !isTitledEmpty;

  return (
    <div className={`oc-chat${isEmptyHero ? " oc-chat--empty" : ""}`} data-testid="opencode-chat">
      <div
        className="oc-chat-scroll"
        ref={scrollRef}
        onScroll={(event) => {
          const el = event.currentTarget;
          pinnedToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        }}
      >
        <div className="oc-chat-inner">
          {awaitingHistory && historyPreview && (
            <div className="oc-chat-row oc-chat-row-user" data-testid="attaching-prompt">
              <div className="oc-chat-ask"><span>{historyPreview}</span></div>
            </div>
          )}
          {awaitingHistory ? (
            <div className="oc-chat-history-wait" role="status" aria-live="polite" data-testid="chat-loading-ellipsis">
              <span className="oc-chat-typing" aria-label="…"><span /><span /><span /></span>
            </div>
          ) : isHistoryError ? (
            <div className="oc-chat-history-error" role="alert" data-testid="chat-history-error">
              <AlertCircle className="h-5 w-5 shrink-0" aria-hidden="true" />
              <p>{zh ? "历史记录加载失败，请重试" : "Failed to load conversation history."}</p>
              <button
                type="button"
                className="oc-chat-history-retry"
                data-testid="chat-history-retry"
                onClick={() => {
                  setHistoryError(false);
                  setLoaded(false);
                  void refresh();
                }}
              >
                <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{zh ? "重试" : "Retry"}</span>
              </button>
            </div>
          ) : isEmptyHero ? (
            <div className="oc-chat-empty">
              <div className="oc-chat-empty-heading">
                <span className="oc-chat-empty-icon"><Sparkles className="h-6 w-6" /></span>
                <h2>{zh ? "今天想推进哪项研究？" : "What research would you like to advance today?"}</h2>
              </div>
              <p>{zh ? "从第一个问题开始，推进你的科研工作。" : "Start with your first question and advance your research."}</p>
            </div>
          ) : empty ? (
            <div className="oc-chat-titled-empty" data-testid="chat-titled-empty">
              <p>{zh ? "暂无历史消息，输入内容即可继续对话。" : "No messages yet. Type below to continue this conversation."}</p>
            </div>
          ) : (
            <div className="oc-chat-thread">
              {finalMessages.map((message) => (
                <MessageBubble key={message.id} message={message}
                  streaming={message.id === viewLast?.id && streaming} zh={zh}
                  forceSettled={interruptedTurn > 0 && message.id === viewLast?.id && message.role === "assistant"}
                  onOpenPreview={onOpenPreview}
                  onPrompt={(value) => { setInput(value); setSteerConfirm(false); textareaRef.current?.focus(); }} />
              ))}
            </div>
          )}
        </div>
      </div>

      <div className="oc-chat-composer">
        {queued.length > 0 && (
          <div className="oc-chat-queue" data-testid="oc-queue">
            {queued.map((text, index) => (
              <div className="oc-chat-queue-item" key={`${index}-${text}`} data-testid="oc-queue-item">
                <span className="tag">{zh ? `排队 ${index + 1}` : `Queued ${index + 1}`}</span>
                <span className="txt" title={text}>{text}</span>
                <button type="button" onClick={() => { setInput(text); setQueued((current) => current.filter((_, i) => i !== index)); textareaRef.current?.focus(); }}>
                  {zh ? "编辑" : "Edit"}
                </button>
                <button type="button" onClick={() => setQueued((current) => current.filter((_, i) => i !== index))} aria-label={zh ? "撤回" : "Remove"}>
                  {zh ? "撤回" : "Remove"}
                </button>
              </div>
            ))}
            {queueHeld && !streaming && (
              <div className="oc-chat-queue-item">
                <span className="txt">{zh ? "已停止生成，排队的消息暂不发送" : "Stopped; queued messages are on hold"}</span>
                <button type="button" data-testid="oc-queue-resume" onClick={() => setQueueHeld(false)}>{zh ? "发送下一条" : "Send next"}</button>
              </div>
            )}
          </div>
        )}
        {steerConfirm && (
          <div className="oc-chat-steer-confirm" role="dialog" aria-label={zh ? "补充提问" : "Follow-up"} data-testid="oc-steer-confirm">
            <span className="oc-chat-steer-icon"><Sparkles className="h-3.5 w-3.5" /></span>
            <span className="oc-chat-steer-text">
              {zh
                ? "当前任务还在进行中：「修正」会立即插入并调整方向，「排队」会在本轮结束后自动发送"
                : "A task is still running: Steer inserts this now; Queue sends it when this turn ends"}
            </span>
            <button type="button" className="oc-chat-steer-btn ghost" onClick={() => setSteerConfirm(false)}>
              {zh ? "取消" : "Cancel"}
            </button>
            {attachments.length === 0 && (
              <button type="button" className="oc-chat-steer-btn ghost" data-testid="oc-steer-queue" onClick={queueCurrentInput}>
                {zh ? "排队" : "Queue"}
              </button>
            )}
            <button
              type="button"
              className="oc-chat-steer-btn primary"
              data-testid="oc-steer-submit"
              onClick={() => void send({ confirmedSteer: true })}
            >
              {zh ? "修正" : "Steer"}
            </button>
          </div>
        )}
        {contextBridged && !contextNoticeDismissed && (
          <div className="oc-chat-context-bridged" role="status" data-testid="context-bridged-notice">
            <Sparkles className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>
              {zh
                ? "已从云端历史恢复对话上下文（原沙箱内未保存的临时文件不会保留）"
                : "Conversation context restored from cloud history (unsaved sandbox temp files were not kept)"}
            </span>
            <button
              type="button"
              onClick={() => setContextNoticeDismissed(true)}
              aria-label={zh ? "关闭" : "Dismiss"}
            >
              ×
            </button>
          </div>
        )}
        {notice && (
          <div className="oc-chat-notice" role="alert">
            <AlertCircle className="h-4 w-4" />
            <span>{notice}</span>
            <button type="button" onClick={() => setNotice(null)} aria-label={zh ? "关闭" : "Dismiss"}>×</button>
          </div>
        )}
        <form
          className="oc-chat-form"
          onSubmit={(event) => {
            event.preventDefault();
            void send();
          }}
        >
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            multiple
            className="oc-chat-file-input"
            onChange={(event) => {
              const files = Array.from(event.target.files ?? []);
              void Promise.all(files.map(fileToAttachment)).then((loaded) => {
                const valid = loaded.filter((a): a is ChatAttachment => a !== null);
                if (valid.length) setAttachments((current) => [...current, ...valid].slice(0, 5));
              });
              event.target.value = "";
            }}
          />
          {showSkillMenu && (
            <div className="oc-skill-menu" role="listbox" aria-label={zh ? "技能列表" : "Skills"}>
              <div className="oc-skill-menu-head">
                <Zap className="h-3 w-3" />
                <span>{zh ? "选择技能" : "Choose a skill"}</span>
                <span className="oc-skill-menu-count">{matchingSkills.length}</span>
              </div>
              {matchingSkills.length === 0 ? (
                <div className="oc-skill-menu-empty">{zh ? "没有匹配的技能" : "No matching skills"}</div>
              ) : (
                <div className="oc-skill-menu-list">
                  {matchingSkills.map((skill, index) => (
                    <button
                      type="button"
                      role="option"
                      aria-selected={index === skillIndex}
                      key={skill.id}
                      className={`oc-skill-menu-item ${index === skillIndex ? "on" : ""}`}
                      onMouseEnter={() => setSkillIndex(index)}
                      onClick={() => handleSkillSelect(skill)}
                    >
                      <Zap className="oc-skill-menu-icon h-3 w-3" />
                      <span className="oc-skill-menu-slug">/{skill.slug}</span>
                      <span className="oc-skill-menu-name">{skill.name}</span>
                      {skill.description && <span className="oc-skill-menu-desc">{skill.description}</span>}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
          {input.length >= 20_000 && (
            <div
              className="oc-chat-notice"
              data-testid="oc-length-hint"
              data-over-limit={input.length > 100_000 ? "true" : "false"}
              role="status"
            >
              <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>
                {input.length > 100_000
                  ? (zh
                      ? `当前输入约 ${Math.round(input.length / 1000)}k 字，已超出单次发送上限，建议转为文本附件发送`
                      : `Input is ~${Math.round(input.length / 1000)}k chars (over limit); convert to a text attachment`)
                  : (zh
                      ? `当前输入约 ${Math.round(input.length / 1000)}k 字，内容较长，可一键转为文本附件发送`
                      : `Input is ~${Math.round(input.length / 1000)}k chars; you can convert it to a text attachment`)}
              </span>
              <button
                type="button"
                className="oc-chat-steer-btn ghost"
                data-testid="oc-convert-attachment-btn"
                onClick={() => {
                  const encoded = btoa(unescape(encodeURIComponent(input)));
                  const fileName = `pasted-${Math.max(1, Math.round(input.length / 1000))}k.txt`;
                  const textAttachment: ChatAttachment = {
                    name: fileName,
                    mime: "text/plain",
                    uri: `data:text/plain;base64,${encoded}`,
                  };
                  setAttachments((current) => [...current, textAttachment].slice(0, 5));
                  setInput("");
                }}
              >
                {zh ? "转为文本附件" : "Convert to attachment"}
              </button>
            </div>
          )}
          {attachments.length > 0 && (
            <div className="oc-chat-previews">
              {attachments.map((att, i) => (
                <div
                  className={att.mime.startsWith("image/") ? "oc-chat-preview" : "oc-chat-preview oc-chat-preview-text"}
                  data-testid={att.mime.startsWith("image/") ? undefined : "oc-text-attachment"}
                  key={i}
                >
                  {att.mime.startsWith("image/") ? (
                    <img src={att.uri} alt={att.name} />
                  ) : (
                    <span className="inline-flex items-center gap-1 px-2 text-xs">
                      <FileText className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      <span className="max-w-[140px] truncate">{att.name}</span>
                    </span>
                  )}
                  <button
                    type="button"
                    className="oc-chat-preview-remove"
                    aria-label={zh ? "移除附件" : "Remove attachment"}
                    onClick={() => setAttachments((current) => current.filter((_, j) => j !== i))}
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
          )}
          <textarea
            ref={textareaRef}
            value={input}
            onChange={(event) => setInput(event.target.value)}
            onKeyDown={(event) => {
              if (showSkillMenu && matchingSkills.length > 0) {
                if (event.key === "ArrowDown") {
                  event.preventDefault();
                  setSkillIndex((current) => (current + 1) % matchingSkills.length);
                  return;
                }
                if (event.key === "ArrowUp") {
                  event.preventDefault();
                  setSkillIndex((current) => (current - 1 + matchingSkills.length) % matchingSkills.length);
                  return;
                }
                if ((event.key === "Enter" || event.key === "Tab") && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  handleSkillSelect(matchingSkills[skillIndex] ?? matchingSkills[0]);
                  return;
                }
              }
              if (showSkillMenu && event.key === "Escape") {
                event.preventDefault();
                setInput("");
                return;
              }
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                void send();
              }
            }}
            onPaste={(event) => {
              const files = Array.from(event.clipboardData.items)
                .filter((item) => item.kind === "file" && item.type.startsWith("image/"))
                .map((item) => item.getAsFile())
                .filter((f): f is File => f !== null);
              if (files.length) {
                event.preventDefault();
                void Promise.all(files.map(fileToAttachment)).then((loaded) => {
                  const valid = loaded.filter((a): a is ChatAttachment => a !== null);
                  if (valid.length) setAttachments((current) => [...current, ...valid].slice(0, 5));
                });
              }
              // Let plain-text paste use the browser's native insertion so Ctrl+Z
              // undo history and caret position stay intact (U50).
            }}
            placeholder={zh ? "输入问题或任务，/ 选择技能" : "Ask a question or task, / to pick a skill"}
            rows={1}
            aria-label={zh ? "输入消息" : "Message"}
          />
          <div className="oc-chat-tools">
            <button
              type="button"
              className="oc-chat-tool"
              title={zh ? "上传文件或图片" : "Upload file or image"}
              aria-label={zh ? "上传文件或图片" : "Upload file or image"}
              onClick={() => fileInputRef.current?.click()}
            >
              <Plus className="h-4 w-4" />
            </button>
            <CsvUpload workspaceId={workspaceId} zh={zh} />
            <button
              type="button"
              className="oc-chat-tool"
              title={zh ? "选择技能" : "Choose a skill"}
              aria-label={zh ? "选择技能" : "Choose a skill"}
              onClick={() => { if (!input.startsWith("/")) setInput("/"); textareaRef.current?.focus(); }}
            >
              <Zap className="h-4 w-4" />
            </button>

            <div className="oc-chat-menu-anchor" ref={modelMenuRef}>
              <button
                type="button"
                className="oc-chat-model"
                onClick={() => { setModelMenuOpen((v) => !v); setAgentMenuOpen(false); }}
                aria-expanded={modelMenuOpen}
              >
                <SlidersHorizontal className="h-3.5 w-3.5" />
                <span className="truncate">{model}</span>
                <ChevronDown className="h-3 w-3" />
              </button>
              {modelMenuOpen && (
                <div className="oc-chat-menu oc-chat-menu-up">
                  <div className="oc-chat-menu-title">{zh ? "选择模型" : "Select model"}</div>
                  {MODEL_OPTIONS.map((opt) => (
                    <button
                      type="button"
                      key={opt.label}
                      className={`oc-chat-option ${model === opt.label ? "active" : ""}`}
                      onClick={() => { setModel(opt.label); setModelMenuOpen(false); }}
                    >
                      <span className="oc-chat-option-text">
                        <span className="oc-chat-option-label">{opt.label}</span>
                        <span className="oc-chat-option-desc">{opt.desc}</span>
                      </span>
                      {model === opt.label && <Check className="h-3.5 w-3.5" />}
                    </button>
                  ))}
                </div>
              )}
            </div>

            <div className="oc-chat-menu-anchor" ref={agentMenuRef}>
              <button
                type="button"
                className="oc-chat-agent"
                onClick={() => { setAgentMenuOpen((v) => !v); setModelMenuOpen(false); }}
                aria-expanded={agentMenuOpen}
              >
                <span>{mode}</span>
                <ChevronDown className="h-3 w-3" />
              </button>
              {agentMenuOpen && (
                <div className="oc-chat-menu oc-chat-menu-up">
                  <div className="oc-chat-menu-title">{zh ? "选择模式" : "Select mode"}</div>
                  {MODE_OPTIONS.map((opt) => (
                    <button
                      type="button"
                      key={opt.label}
                      className={`oc-chat-option ${mode === opt.label ? "active" : ""}`}
                      onClick={() => { setMode(opt.label); setAgentMenuOpen(false); }}
                    >
                      <span className="oc-chat-option-text">
                        <span className="oc-chat-option-label">{opt.label}</span>
                        <span className="oc-chat-option-desc">{opt.desc}</span>
                      </span>
                      {mode === opt.label && <Check className="h-3.5 w-3.5" />}
                    </button>
                  ))}
                </div>
              )}
            </div>

            <div className="oc-chat-tools-right">
              <button
                type="button"
                className="oc-chat-tool oc-chat-tool-quiet"
                title={zh ? "清空输入" : "Clear input"}
                aria-label={zh ? "清空输入" : "Clear input"}
                onClick={() => { setInput(""); setAttachments([]); }}
              >
                <Eraser className="h-4 w-4" />
              </button>
              {(!input.trim() && attachments.length === 0) && streaming ? (
                <button
                  type="button"
                  className="oc-chat-send oc-chat-stop"
                  disabled={awaitingDispatch}
                  title={awaitingDispatch ? (zh ? "正在提交消息…" : "Sending…") : (zh ? "终止" : "Stop")}
                  aria-label={awaitingDispatch ? (zh ? "正在提交消息…" : "Sending…") : (zh ? "终止" : "Stop")}
                  onClick={() => void stopGeneration()}
                >
                  {awaitingDispatch
                    ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    : <Square className="h-3.5 w-3.5" fill="currentColor" />}
                </button>
              ) : (
                <button
                  type="submit"
                  className="oc-chat-send"
                  disabled={(!input.trim() && attachments.length === 0) || busy}
                  title={zh ? "发送" : "Send"}
                  aria-label={zh ? "发送" : "Send"}
                >
                  {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <ArrowUp className="h-4 w-4" />}
                </button>
              )}
            </div>
          </div>
        </form>
        {isEmptyHero && (
          <div className="oc-chat-suggestions">
            {suggestions.map(({ icon: Icon, title, desc, prompt }) => (
              <button key={title} type="button" onClick={() => { setInput(prompt); textareaRef.current?.focus(); }}>
                <span className="tmpl-top"><Icon className="tmpl-icon" /><span className="tmpl-title">{title}</span></span>
                <span className="tmpl-desc">{desc}</span>
              </button>
            ))}
          </div>
        )}
        {paramSkill && (
          <SkillParamDialog
            skill={paramSkill}
            zh={zh}
            onCancel={() => setParamSkill(null)}
            onSubmit={(values) => insertSkill(paramSkill, values)}
          />
        )}
      </div>
    </div>
  );
}

function recoverDraft(returned: string | null | undefined, editing: string): string {
  if (!returned || editing === returned || editing.startsWith(returned + "\n")) return editing;
  return editing ? `${returned}\n${editing}` : returned;
}

interface ColdHistoryViewProps {
  workspaceId: string;
  sessionId: string;
  locale: "zh" | "en";
  /** What the host of this conversation is doing (sleeping / none / queued). */
  hostState: DisplayHostState;
  /** A message the user typed and that is waiting for the host (shown in the queued thread). */
  queuedPrompt?: string | null;
  /** Whether this queued conversation is actively waiting for the next free host. */
  queuedWaiting?: boolean;
  attaching?: boolean;
  /** When true (e.g. 402/503/504 refusal), keep L1 history readable and render only `footer` below it (U66). */
  readOnly?: boolean;
  /** A message the user typed and that is waiting for the host (restored into the box). */
  draft?: string | null;
  /** Start or wake the host and send `text` (and optional image attachments) once it is ready. */
  onSend: (text: string, attachments?: ChatAttachment[]) => void;
  /** Start or wake the host without sending anything. */
  onWake: () => void;
  onOpenPreview?: (path: string) => void;
  /** Optional compact status strip rendered beneath the composer (e.g. quota queue note or 402/503/504 card). */
  footer?: ReactNode;
  /** Product conversation title, used to avoid showing first-time onboarding on titled empty sessions. */
  sessionName?: string;
  /** Per-user storage scope for persisting unsent composer drafts. */
  storageScope?: string | null;
}

/**
 * A conversation whose host is asleep, queued, or off. The COS history is shown
 * right away and the composer stays usable: sending a message wakes, queues, or
 * starts the host, and goes out automatically once ready. Opening a cold
 * conversation never steals a slot from running ones.
 */
export function ColdHistoryView({
  workspaceId,
  sessionId,
  locale,
  hostState,
  queuedPrompt,
  queuedWaiting = true,
  attaching = false,
  readOnly = false,
  draft,
  onSend,
  onWake,
  onOpenPreview,
  footer,
  sessionName,
  storageScope,
}: ColdHistoryViewProps) {
  const activeLocale = useLocale();
  const scope = storageScope ?? "anonymous";
  const zh = (activeLocale === "zh" || activeLocale === "en" ? activeLocale : locale) === "zh";
  const loadKey = `${workspaceId}:${sessionId}`;
  // The slot is available before the broker finishes exporting L2 to COS.
  // A refresh during release may read an earlier, incomplete L1 snapshot.
  const syncingHistory = hostState === "releasing" || hostState === "pausing";
  const [loaded, setLoaded] = useState<{ key: string; messages: ChatMessage[]; error?: boolean } | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  const [settledUsageBySession, setSettledUsageBySession] = useState<SettledBySession>({});
  const [text, setText] = useState(() => recoverDraft(draft, readSessionDraft(scope, workspaceId, sessionId)));
  const [attachments, setAttachments] = useState<ChatAttachment[]>([]);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [agentMenuOpen, setAgentMenuOpen] = useState(false);
  const modelKey = `ib:${scope || "anonymous"}:agent-model:${workspaceId}:${sessionId}`;
  const modeKey = `ib:${scope || "anonymous"}:agent-mode:${workspaceId}:${sessionId}`;
  const [model, setModel] = useState(() => {
    try { return window.localStorage.getItem(modelKey) || "SciReasoner Medium"; } catch { return "SciReasoner Medium"; }
  });
  const [mode, setMode] = useState(() => {
    try { return window.localStorage.getItem(modeKey) || "智能体"; } catch { return "智能体"; }
  });
  useEffect(() => {
    try { window.localStorage.setItem(modelKey, model); } catch { /* ignore */ }
  }, [modelKey, model]);
  useEffect(() => {
    try { window.localStorage.setItem(modeKey, mode); } catch { /* ignore */ }
  }, [modeKey, mode]);
  const [skillIndex, setSkillIndex] = useState(0);
  const [paramSkill, setParamSkill] = useState<Skill | null>(null);
  const { skills } = useSkills(workspaceId || null);
  const [hydratedScope, setHydratedScope] = useState<string>(scope);
  useEffect(() => {
    if (hydratedScope === scope) return;
    const saved = readSessionDraft(scope, workspaceId, sessionId);
    if (saved) setText((current) => current || saved);
    setHydratedScope(scope);
  }, [scope, hydratedScope, workspaceId, sessionId]);
  useEffect(() => {
    if (hydratedScope !== scope) return;
    if (!scope && !text) return;
    writeSessionDraft(scope, workspaceId, sessionId, text);
  }, [scope, hydratedScope, workspaceId, sessionId, text]);
  useEffect(() => {
    if (!workspaceId || !sessionId) return;
    const targetKey = draftStorageKey(scope || "anonymous", workspaceId, sessionId);
    const onStorage = (event: StorageEvent) => {
      if (event.key !== targetKey) return;
      setText(event.newValue ?? "");
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [scope, workspaceId, sessionId]);
  // A message that could not be sent comes back into the box (adjusting state
  // while rendering, the React-recommended alternative to an effect).
  const [seenDraft, setSeenDraft] = useState(draft ?? null);
  if ((draft ?? null) !== seenDraft) {
    setSeenDraft(draft ?? null);
    if (draft) setText(recoverDraft(draft, text));
  }
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const pinnedToBottomRef = useRef(true);
  const modelMenuRef = useRef<HTMLDivElement>(null);
  const agentMenuRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!modelMenuOpen && !agentMenuOpen) return;
    const onDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (modelMenuRef.current && !modelMenuRef.current.contains(target)) setModelMenuOpen(false);
      if (agentMenuRef.current && !agentMenuRef.current.contains(target)) setAgentMenuOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [modelMenuOpen, agentMenuOpen]);

  const slashActive = text.startsWith("/") && !/\s/.test(text);
  const slashQuery = slashActive ? text.slice(1).toLowerCase() : "";
  const matchingSkills = useMemo(
    () => skills.filter((skill) =>
      skill.isEnabled &&
      (!slashQuery || skill.slug.toLowerCase().includes(slashQuery) || skill.name.toLowerCase().includes(slashQuery))
    ),
    [skills, slashQuery],
  );
  const showSkillMenu = slashActive && !paramSkill;
  useEffect(() => { setSkillIndex(0); }, [slashQuery]);

  const insertSkill = useCallback((skill: Skill, values: Record<string, string> = {}) => {
    const args = Object.entries(values)
      .filter(([, value]) => value !== "")
      .map(([key, value]) => `${key}="${value}"`)
      .join(" ");
    setText(`/${skill.slug}${args ? ` ${args}` : " "}`);
    setParamSkill(null);
    setSkillIndex(0);
    window.setTimeout(() => textareaRef.current?.focus(), 0);
  }, []);

  const handleSkillSelect = useCallback((skill: Skill) => {
    if (skill.parameters && skill.parameters.length > 0) {
      setParamSkill(skill);
      return;
    }
    insertSkill(skill);
  }, [insertSkill]);

  useEffect(() => {
    let cancelled = false;
    void fetchAgentSessionDetail(workspaceId, sessionId)
      .then((detail) => {
        if (cancelled) return;
        const raw = detail.opencode?.messages?.length ? detail.opencode.messages : detail.messages;
        setLoaded({ key: loadKey, messages: finalizeStoredTranscript(asArray(raw)) });
      })
      .catch(() => {
        if (!cancelled) setLoaded({ key: loadKey, messages: [], error: true });
      });
    return () => {
      cancelled = true;
    };
  }, [workspaceId, sessionId, loadKey, retryNonce, syncingHistory]);

  const rawMessages = useMemo(
    () => (loaded?.key === loadKey ? loaded.messages : []),
    [loaded, loadKey],
  );
  const coldBillingKey = useMemo(
    () => collectOpencodeSessionIds(rawMessages).join(","),
    [rawMessages],
  );
  useEffect(() => {
    setSettledUsageBySession({});
  }, [loadKey]);
  useEffect(() => {
    let cancelled = false;
    if (!coldBillingKey) return;
    const ids = coldBillingKey.split(",").filter(Boolean);
    const query = ids.length > 1
      ? `sessions=${encodeURIComponent(ids.join(","))}`
      : `session=${encodeURIComponent(ids[0])}`;
    void fetch(`/api/billing/session-usage?${query}`, {
      credentials: "same-origin",
      headers: { Accept: "application/json" },
    })
      .then(async (response) => {
        if (!response.ok) return;
        const data = await response.json();
        const parsed = parseSettledUsageBySession(data, ids[0]);
        if (!cancelled && Object.keys(parsed).length > 0) {
          setSettledUsageBySession(parsed);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [coldBillingKey]);

  const messages = useMemo(
    () => applySettledCreditsBySession(rawMessages, settledUsageBySession),
    [rawMessages, settledUsageBySession],
  );

  useEffect(() => {
    const element = scrollRef.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [loaded, queuedPrompt]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
  }, [text]);

  const resolved = loaded?.key === loadKey;
  const historyError = resolved && Boolean(loaded?.error);
  const starting = hostState === "starting";
  const queued = hostState === "queued";
  const hasVisibleThread = messages.length > 0 || Boolean(queuedPrompt);
  const waitingInitialLoad = !resolved && !queuedPrompt;
  const isTitledEmpty = Boolean(sessionName && !isDefaultSessionName(sessionName));
  const showEmptyHero = !waitingInitialLoad && !hasVisibleThread && !historyError && !isTitledEmpty;
  const hideComposer = attaching;
  const submit = () => {
    const value = text.trim();
    const sentAttachments = attachments;
    if (!value && sentAttachments.length === 0) return;
    setText("");
    setAttachments([]);
    clearSessionDraft(scope, workspaceId, sessionId);
    if (sentAttachments.length > 0) onSend(value, sentAttachments);
    else onSend(value);
  };

  return (
    <div className={`oc-chat${showEmptyHero ? " oc-chat--empty" : ""}`} data-testid="cold-history" data-host-state={hostState}>
      <div
        className="oc-chat-scroll"
        ref={scrollRef}
        onScroll={(event) => {
          const el = event.currentTarget;
          pinnedToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        }}
      >
        <div className="oc-chat-inner">
          {waitingInitialLoad ? (
            <div className="oc-chat-history-wait" role="status" aria-live="polite" data-testid="chat-loading-ellipsis">
              <span className="oc-chat-typing" aria-label="…"><span /><span /><span /></span>
            </div>
          ) : historyError && !hasVisibleThread ? (
            <div className="oc-chat-history-error" role="alert" data-testid="chat-history-error">
              <AlertCircle className="h-5 w-5 shrink-0" aria-hidden="true" />
              <p>{zh ? "历史记录加载失败，请重试" : "Failed to load conversation history."}</p>
              <button
                type="button"
                className="oc-chat-history-retry"
                data-testid="chat-history-retry"
                onClick={() => {
                  setLoaded(null);
                  setRetryNonce((n) => n + 1);
                }}
              >
                <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{zh ? "重试" : "Retry"}</span>
              </button>
            </div>
          ) : !hasVisibleThread ? (
            isTitledEmpty ? (
              <div className="oc-chat-titled-empty" data-testid="chat-titled-empty">
                <p>{zh ? "暂无历史消息，发送消息即可启动主机并继续对话。" : "No messages yet. Send a message to start a host and continue."}</p>
              </div>
            ) : (
              <div className="oc-chat-empty">
                <div className="oc-chat-empty-heading">
                  <span className="oc-chat-empty-icon"><Sparkles className="h-6 w-6" /></span>
                  <h2>{zh ? "今天想推进哪项研究？" : "What research would you like to advance today?"}</h2>
                </div>
                <p>{zh ? "发送第一个问题时会自动为这段对话启动主机。" : "A host starts for this conversation when you send the first question."}</p>
              </div>
            )
          ) : (
            <div className="oc-chat-thread">
              {messages.map((message) => (
                <MessageBubble
                  key={message.id}
                  message={message}
                  streaming={false}
                  zh={zh}
                  onOpenPreview={onOpenPreview}
                  onPrompt={(value) => { setText(value); textareaRef.current?.focus(); }}
                />
              ))}
              {queuedPrompt && (
                <>
                  <div className="oc-chat-row oc-chat-row-user" data-testid="cold-queued-prompt">
                    <div className="oc-chat-ask">
                      <span>{queuedPrompt}</span>
                    </div>
                  </div>
                  <div
                    className="oc-chat-row oc-chat-row-assistant"
                    data-testid={starting ? "cold-starting-status" : "cold-queued-status"}
                  >
                    <div className="oc-chat-avatar oc-chat-avatar-bot" aria-hidden="true">
                      <Sparkles className="h-3.5 w-3.5" />
                    </div>
                    <div className="oc-chat-answer">
                      {starting ? (
                        <span className="oc-chat-starting-status">
                          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden="true" />
                          <span>{zh ? "正在准备环境，马上开始回复…" : "Preparing workspace, reply starting shortly…"}</span>
                        </span>
                      ) : (
                        <span className="oc-chat-queued-status">
                          <Clock className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                          <span>
                            {queuedWaiting
                              ? (zh ? "已进入排队，空闲后将自动开始回复…" : "Queued; will reply automatically when a host frees up…")
                              : (zh ? "已暂停自动排队，可在下方恢复排队或重试" : "Queue paused; resume below or retry")}
                          </span>
                        </span>
                      )}
                    </div>
                  </div>
                </>
              )}
            </div>
          )}
        </div>
      </div>
      {!hideComposer && (
        <div className="oc-chat-composer">
          {!readOnly && !starting && !queued && !footer && (
            <div className="oc-chat-steer-confirm" data-testid="cold-host-banner">
              <span className="oc-chat-steer-icon"><Sparkles className="h-3.5 w-3.5" /></span>
              <span className="oc-chat-steer-text">
                {zh ? "对话与文件都已保存。发送消息时会自动启动主机。" : "History and files are saved. A host starts when you send a message."}
              </span>
              {messages.length > 0 && (
                <button type="button" className="oc-chat-steer-btn ghost" data-testid="cold-wake-btn" onClick={onWake}>
                  {zh ? "仅启动" : "Start only"}
                </button>
              )}
            </div>
          )}
          {!readOnly && (
            <form
              className="oc-chat-form"
              onSubmit={(event) => {
                event.preventDefault();
                submit();
              }}
            >
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                multiple
                className="oc-chat-file-input"
                onChange={(event) => {
                  const files = Array.from(event.target.files ?? []);
                  void Promise.all(files.map(fileToAttachment)).then((loadedFiles) => {
                    const valid = loadedFiles.filter((a): a is ChatAttachment => a !== null);
                    if (valid.length) setAttachments((current) => [...current, ...valid].slice(0, 5));
                  });
                  event.target.value = "";
                }}
              />
              {showSkillMenu && (
                <div className="oc-skill-menu" role="listbox" aria-label={zh ? "技能列表" : "Skills"}>
                  <div className="oc-skill-menu-head">
                    <Zap className="h-3 w-3" />
                    <span>{zh ? "选择技能" : "Choose a skill"}</span>
                    <span className="oc-skill-menu-count">{matchingSkills.length}</span>
                  </div>
                  {matchingSkills.length === 0 ? (
                    <div className="oc-skill-menu-empty">{zh ? "没有匹配的技能" : "No matching skills"}</div>
                  ) : (
                    <div className="oc-skill-menu-list">
                      {matchingSkills.map((skill, index) => (
                        <button
                          type="button"
                          role="option"
                          aria-selected={index === skillIndex}
                          key={skill.id}
                          className={`oc-skill-menu-item ${index === skillIndex ? "on" : ""}`}
                          onMouseEnter={() => setSkillIndex(index)}
                          onClick={() => handleSkillSelect(skill)}
                        >
                          <Zap className="oc-skill-menu-icon h-3 w-3" />
                          <span className="oc-skill-menu-slug">/{skill.slug}</span>
                          <span className="oc-skill-menu-name">{skill.name}</span>
                          {skill.description && <span className="oc-skill-menu-desc">{skill.description}</span>}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}
              {attachments.length > 0 && (
                <div className="oc-chat-previews">
                  {attachments.map((att, i) => (
                    <div className="oc-chat-preview" key={i}>
                      <img src={att.uri} alt={att.name} />
                      <button
                        type="button"
                        className="oc-chat-preview-remove"
                        aria-label={zh ? "移除图片" : "Remove image"}
                        onClick={() => setAttachments((current) => current.filter((_, j) => j !== i))}
                      >
                        ×
                      </button>
                    </div>
                  ))}
                </div>
              )}
              <textarea
                ref={textareaRef}
                data-testid="cold-composer-input"
                value={text}
                onChange={(event) => setText(event.target.value)}
                onKeyDown={(event) => {
                  if (showSkillMenu && matchingSkills.length > 0) {
                    if (event.key === "ArrowDown") {
                      event.preventDefault();
                      setSkillIndex((current) => (current + 1) % matchingSkills.length);
                      return;
                    }
                    if (event.key === "ArrowUp") {
                      event.preventDefault();
                      setSkillIndex((current) => (current - 1 + matchingSkills.length) % matchingSkills.length);
                      return;
                    }
                    if ((event.key === "Enter" || event.key === "Tab") && !event.nativeEvent.isComposing) {
                      event.preventDefault();
                      handleSkillSelect(matchingSkills[skillIndex] ?? matchingSkills[0]);
                      return;
                    }
                  }
                  if (showSkillMenu && event.key === "Escape") {
                    event.preventDefault();
                    setText("");
                    return;
                  }
                  if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    submit();
                  }
                }}
                onPaste={(event) => {
                  const files = Array.from(event.clipboardData.items)
                    .filter((item) => item.kind === "file" && item.type.startsWith("image/"))
                    .map((item) => item.getAsFile())
                    .filter((f): f is File => f !== null);
                  if (files.length) {
                    event.preventDefault();
                    void Promise.all(files.map(fileToAttachment)).then((loadedFiles) => {
                      const valid = loadedFiles.filter((a): a is ChatAttachment => a !== null);
                      if (valid.length) setAttachments((current) => [...current, ...valid].slice(0, 5));
                    });
                  }
                }}
                placeholder={
                  starting
                    ? queuedPrompt
                      ? (zh ? "正在准备对话，可补充内容或稍候片刻…" : "Preparing conversation; add more context or wait a moment…")
                      : (zh ? "正在准备对话，输入问题后将在就绪时自动发送" : "Preparing conversation; type a message to send automatically once ready")
                    : queued
                      ? queuedPrompt
                        ? (zh ? "当前任务排队中，可补充内容或等待自动开始…" : "Queued; add more context or wait for auto-start…")
                        : (zh ? "当前排队中，输入问题后将在空闲时自动发送" : "Queued; type a message to send automatically when a host frees up")
                      : (zh ? "输入问题或任务，/ 选择技能" : "Ask a question or task, / to pick a skill")
                }
                rows={1}
                aria-label={zh ? "输入消息" : "Message"}
              />
              <div className="oc-chat-tools">
                <button
                  type="button"
                  className="oc-chat-tool"
                  title={zh ? "上传文件或图片" : "Upload file or image"}
                  aria-label={zh ? "上传文件或图片" : "Upload file or image"}
                  onClick={() => fileInputRef.current?.click()}
                >
                  <Plus className="h-4 w-4" />
                </button>
                <CsvUpload workspaceId={workspaceId} zh={zh} />
                <button
                  type="button"
                  className="oc-chat-tool"
                  title={zh ? "选择技能" : "Choose a skill"}
                  aria-label={zh ? "选择技能" : "Choose a skill"}
                  onClick={() => { if (!text.startsWith("/")) setText("/"); textareaRef.current?.focus(); }}
                >
                  <Zap className="h-4 w-4" />
                </button>

                <div className="oc-chat-menu-anchor" ref={modelMenuRef}>
                  <button
                    type="button"
                    className="oc-chat-model"
                    onClick={() => { setModelMenuOpen((v) => !v); setAgentMenuOpen(false); }}
                    aria-expanded={modelMenuOpen}
                  >
                    <SlidersHorizontal className="h-3.5 w-3.5" />
                    <span className="truncate">{model}</span>
                    <ChevronDown className="h-3 w-3" />
                  </button>
                  {modelMenuOpen && (
                    <div className="oc-chat-menu oc-chat-menu-up">
                      <div className="oc-chat-menu-title">{zh ? "选择模型" : "Select model"}</div>
                      {MODEL_OPTIONS.map((opt) => (
                        <button
                          type="button"
                          key={opt.label}
                          className={`oc-chat-option ${model === opt.label ? "active" : ""}`}
                          onClick={() => { setModel(opt.label); setModelMenuOpen(false); }}
                        >
                          <span className="oc-chat-option-text">
                            <span className="oc-chat-option-label">{opt.label}</span>
                            <span className="oc-chat-option-desc">{opt.desc}</span>
                          </span>
                          {model === opt.label && <Check className="h-3.5 w-3.5" />}
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                <div className="oc-chat-menu-anchor" ref={agentMenuRef}>
                  <button
                    type="button"
                    className="oc-chat-agent"
                    onClick={() => { setAgentMenuOpen((v) => !v); setModelMenuOpen(false); }}
                    aria-expanded={agentMenuOpen}
                  >
                    <span>{mode}</span>
                    <ChevronDown className="h-3 w-3" />
                  </button>
                  {agentMenuOpen && (
                    <div className="oc-chat-menu oc-chat-menu-up">
                      <div className="oc-chat-menu-title">{zh ? "选择模式" : "Select mode"}</div>
                      {MODE_OPTIONS.map((opt) => (
                        <button
                          type="button"
                          key={opt.label}
                          className={`oc-chat-option ${mode === opt.label ? "active" : ""}`}
                          onClick={() => { setMode(opt.label); setAgentMenuOpen(false); }}
                        >
                          <span className="oc-chat-option-text">
                            <span className="oc-chat-option-label">{opt.label}</span>
                            <span className="oc-chat-option-desc">{opt.desc}</span>
                          </span>
                          {mode === opt.label && <Check className="h-3.5 w-3.5" />}
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                <div className="oc-chat-tools-right">
                  <button
                    type="button"
                    className="oc-chat-tool oc-chat-tool-quiet"
                    title={zh ? "清空输入" : "Clear input"}
                    aria-label={zh ? "清空输入" : "Clear input"}
                    onClick={() => { setText(""); setAttachments([]); }}
                  >
                    <Eraser className="h-4 w-4" />
                  </button>
                  <button
                    type="submit"
                    className="oc-chat-send"
                    data-testid="cold-send-btn"
                    disabled={!text.trim() && attachments.length === 0}
                    title={zh ? "发送" : "Send"}
                    aria-label={zh ? "发送" : "Send"}
                  >
                    <ArrowUp className="h-4 w-4" />
                  </button>
                </div>
              </div>
            </form>
          )}
          {footer}
          {!readOnly && paramSkill && (
            <SkillParamDialog
              skill={paramSkill}
              zh={zh}
              onCancel={() => setParamSkill(null)}
              onSubmit={(values) => insertSkill(paramSkill, values)}
            />
          )}
        </div>
      )}
    </div>
  );
}
