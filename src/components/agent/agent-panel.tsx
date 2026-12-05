"use client";

import { CreditLimitNotice } from "@/components/shell/credit-limit-notice";
import { CREDIT_LIMIT_MESSAGE, isCreditLimitMessage, readCreditLimitDetails } from "@/lib/billing/client-notice";
import React, { useRef, useEffect, useLayoutEffect, useState, useMemo, useCallback } from "react";
import { useTranslations, useLocale } from "next-intl";
import { useChat } from "@ai-sdk/react";
import { DefaultChatTransport } from "ai";
import type { FileUIPart, UIMessage } from "ai";
import { agentStreamManager } from "@/lib/agent/agent-stream-manager";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  AlertCircle,
  ArrowUp,
  Bot,
  Check,
  ChevronDown,
  FileSearch,
  FileText,
  FlaskConical,
  LineChart,
  Loader2,
  Mic,
  Plus,
  SlidersHorizontal,
  Sparkles,
  Square,
  Eraser,
  SendHorizontal,
} from "lucide-react";
import useSWR from "swr";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Badge } from "@/components/ui/badge";
import { useSkills } from "@/lib/hooks/use-skills";
import { getOverflowThresholdChars, getMessageTextLength, getContextWindowChars, modelSupportsVision, PROVIDERS, DEFAULT_PROVIDER, DEFAULT_MODEL, DEFAULT_CONTEXT_MODE } from "@/lib/ai/models";
import type { ProviderId } from "@/lib/ai/models";
import { SkillAutocomplete } from "@/components/skills/skill-autocomplete";
import { SkillParameterDialog } from "@/components/skills/skill-parameter-dialog";
import { ParticleEffect, FloatingOrbs } from "@/components/ui/particle-effect";
import type { Skill } from "@/types";
import { swrFetcher as fetcher } from "@/lib/fetcher";
import type { ClientAppSettings } from "@/lib/settings-client";
import { useModelSelection } from "@/lib/hooks/use-model-selection";
import { useStorageScope, scopeKey } from "@/lib/hooks/use-storage-scope";
import {
  readStyle,
  styleStorageKey,
  STYLE_CHANGE_EVENT,
} from "@/lib/conversation-style-store";
import { WorkspaceAttachmentList } from "./workspace-attachment-list";
import { readWorkspaceAttachments } from "@/lib/agent/workspace-attachments";
import { AgentMessage } from "./agent-message";
import { detectToolFailure, getToolNameFromPart } from "./tool-call-block";
import type { ToolInvocationPart } from "./tool-call-block";
import { MemoryPanel } from "./memory-panel";
import { BuddyAvatar } from "./buddy-avatar";
import { BuddyHatchDialog } from "./buddy-hatch-dialog";
import { WorkspaceImagePickerDialog } from "./workspace-image-picker-dialog";
import { toast } from "sonner";
import {
  createImageFileParts,
  extractImageFilesFromClipboard,
  stripFilePartsForStorage,
} from "@/lib/ai/message-attachments";
import {
  fetchAgentSession,
  hydrateMessages,
  persistAgentMessages,
} from "@/lib/agent/agent-history-client";
import { getAgentTurnTotals, isAgentContinuation } from "@/lib/billing/reply-usage-types";
import { isEmptyAssistantMessage, sanitizeStoredMessages } from "@/lib/agent/sanitize-agent-messages";
import { ImageAttachmentGrid } from "@/components/ui/image-attachment-grid";
import {
  BUILTIN_COMMANDS,
  getMatchingBuiltinCommands,
  getMatchingSkillsForSlashQuery,
  shouldAutocompleteCaptureEnter,
  type BuiltinCommand,
} from "./slash-command";
import { extractMemoryTags } from "@/lib/agent/kairos-memory";
import {
  buildOverflowCompactionPlan,
  excludeKeptMessages,
  getRenderableMessages,
  requestConversationSummaryPreview,
  saveConversationMemoryNote,
} from "@/lib/agent/conversation-compaction";
import { getMessageText } from "./message-utils";
import { MAX_STORED_AGENT_SESSION_NAME, deriveAgentSessionTitle, deriveSessionTitle, isDefaultSessionName } from "@/lib/agent/session-title";
import { useDraggableDialog, ResizeHandles } from "./use-draggable-dialog";
import { getWorkspaceImageMimeType } from "./workspace-image-picker-utils";
import { focusAgentInputAfterDialogClose } from "./workspace-image-picker-utils";
import {
  ConversationMemoryPreviewDialog,
  ConversationMessageSelectionDialog,
} from "@/components/conversation/conversation-compaction-dialogs";

type AgentMode = "long-agent" | "agent" | "plan" | "ask";
type ModelSelection = { provider: string; model: string };

/** Pixel threshold for considering the user "at the bottom" of the scroll area */
const BOTTOM_THRESHOLD_PX = 80;
/** Default / minimum height (px) of the resizable input area: text row + toolbar row. */
/* Two text lines by default: a single 40px strip read as a form field rather
   than the place a research question is composed. Drag still resizes. */
const DEFAULT_INPUT_HEIGHT = 64;
const MIN_INPUT_HEIGHT = 120;

/** XML tag used to wrap compacted context summaries in messages. */
const CONTEXT_SUMMARY_OPEN = "<context_summary>";
const CONTEXT_SUMMARY_CLOSE = "</context_summary>";

/** Build a UIMessage containing a compacted context summary. */
function makeContextSummaryMessage(content: string, notice: string): UIMessage {
  return {
    id: `memory-${Date.now()}`,
    role: "user",
    parts: [{
      type: "text",
      text: `${CONTEXT_SUMMARY_OPEN}\n${content}\n${CONTEXT_SUMMARY_CLOSE}\n${notice}`,
    }],
  } as UIMessage;
}

const MODE_LABEL_KEYS: Record<AgentMode, "modeLongAgent" | "modeAgent" | "modePlan" | "modeAsk"> = {
  "long-agent": "modeLongAgent",
  agent: "modeAgent",
  plan: "modePlan",
  ask: "modeAsk",
};

const MODE_PLACEHOLDER_KEYS: Record<AgentMode, "placeholder" | "placeholderLongAgent" | "placeholderPlan" | "placeholderAsk"> = {
  "long-agent": "placeholderLongAgent",
  agent: "placeholder",
  plan: "placeholderPlan",
  ask: "placeholderAsk",
};

// --- Main Panel ---

interface AgentPanelProps {
  workspaceId: string;
  workspaceName: string;
  folderPath: string;
  sessionId: string;
  sessionName?: string;
  sessionCreatedAt?: string;
  onLoadingChange?: (loading: boolean) => void;
  presentation?: "default" | "shell";
  seedInput?: string | null;
  onSeedInputConsumed?: () => void;
  onOpenFile?: (path: string) => void;
  onNewSession?: () => void;
  /** 首条提问发送成功后回调，用于把默认的「任务N」改成有意义的任务名。 */
  onFirstUserMessage?: (text: string) => void;
  onRestoreHeaderTitle?: (title: { id: string; savedName: string; fullName: string }) => void;
}

export function AgentPanel({
  workspaceId,
  folderPath,
  sessionId,
  sessionName,
  sessionCreatedAt,
  onLoadingChange,
  presentation = "default",
  seedInput,
  onSeedInputConsumed,
  onOpenFile,
  onNewSession,
  onFirstUserMessage,
  onRestoreHeaderTitle,
}: AgentPanelProps) {
  const t = useTranslations("agent");
  const tShell = useTranslations("shell");
  const tCommon = useTranslations("common");
  const { scope: storageScope } = useStorageScope();
  const scopePrefix = storageScope ?? "anonymous";
  const shell = presentation === "shell";
  const locale = useLocale();
  const scrollRef = useRef<HTMLDivElement>(null);
  const userScrolledUp = useRef(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [input, setInput] = useState("");
  const [pendingImages, setPendingImages] = useState<FileUIPart[]>([]);
  const [pendingAttachments, setPendingAttachments] = useState<string[]>([]);
  const [uploadingAttachments, setUploadingAttachments] = useState(false);
  const [mode, setMode] = useState<AgentMode>("agent");

  // Draggable input area height
  const [inputHeight, setInputHeight] = useState(DEFAULT_INPUT_HEIGHT);
  const dragRef = useRef<{ startY: number; startH: number } | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  const handleDragStart = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    dragRef.current = { startY: e.clientY, startH: inputHeight };
    const onMove = (ev: MouseEvent) => {
      if (!dragRef.current || !containerRef.current) return;
      const containerH = containerRef.current.getBoundingClientRect().height;
      const maxH = containerH * 0.7;
      const delta = dragRef.current.startY - ev.clientY;
      const newH = Math.max(MIN_INPUT_HEIGHT, Math.min(maxH, dragRef.current.startH + delta));
      setInputHeight(newH);
    };
    const onUp = () => {
      dragRef.current = null;
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
    };
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
  }, [inputHeight]);

  // Skills state
  const { skills: availableSkills } = useSkills(workspaceId);
  const [showAutocomplete, setShowAutocomplete] = useState(false);
  const [activeSkill, setActiveSkill] = useState<Skill | null>(null);
  const [showParamDialog, setShowParamDialog] = useState(false);
  const [showWorkspaceImagePicker, setShowWorkspaceImagePicker] = useState(false);

  // Auto-memory state
  const [isSummarizing, setIsSummarizing] = useState(false);
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const summarizingRef = useRef(false);
  const failedAtCountRef = useRef(-1);

  // Memory panel state
  const [showMemoryPanel, setShowMemoryPanel] = useState(false);

  // Buddy companion state
  const [showBuddyHatch, setShowBuddyHatch] = useState(false);
  const [buddyKey, setBuddyKey] = useState(0);

  // Memory preview dialog state
  const [showMessageSelect, setShowMessageSelect] = useState(false);
  const [messageSelectReason, setMessageSelectReason] = useState<"manual" | "overflow">("manual");
  const [selectedMessageIds, setSelectedMessageIds] = useState<Set<string>>(new Set());
  const toggleMessage = useCallback((id: string) => {
    setSelectedMessageIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);
  const [showMemoryPreview, setShowMemoryPreview] = useState(false);
  const [memoryPreviewTitle, setMemoryPreviewTitle] = useState("");
  const [memoryPreviewContent, setMemoryPreviewContent] = useState("");
  // Track overflow-triggered dialog: stores messages to keep after memory save
  const overflowKeepRef = useRef<UIMessage[] | null>(null);

  // Shared draggable + resizable dialog (message-select and memory-preview are mutually exclusive)
  const { dialogStyle, onDragStart, onEdgeResizeStart } = useDraggableDialog({
    open: showMessageSelect || showMemoryPreview,
  });

  const { data: settings } = useSWR<ClientAppSettings>("/api/settings", fetcher);
  // 本地通过 /api/agent 远程代理调用线上模型时，本机无需配置 API Key。
  // 代理已就绪即视为 AI 可用；settings 尚未返回时乐观启用，避免闪出「AI 不可用」误导文案。
  // 只有服务端明确返回「无本地 key 且未配置代理」才判定不可用。
  const aiEnabled = !settings
    ? true
    : Boolean(settings.hasAIKey || settings.remoteModelProxy);

  const configuredProviderIds = useMemo(() => {
    const configured = settings?.configuredProviders;
    const ids = (configured ?? []).filter(
      (id): id is ProviderId => Boolean(PROVIDERS[id as ProviderId]),
    );
    // SciReasoner is the research-facing default in the composer. It is an
    // alias of the configured endpoint, so add it to the visible catalog.
    if (!(ids as string[]).includes("scireasoner")) (ids as string[]).unshift("scireasoner");
    // 通用模型固定展示在「SciReasoner 科研模型」之后，便于在同一处比较两类模型。
    if (!(ids as string[]).includes("deepseek")) (ids as string[]).push("deepseek");
    return ids;
  }, [settings?.configuredProviders]);

  // Default composer model: SciReasoner, with DeepSeek V4.1 available as an
  // explicit alternative. A persisted user choice still wins in the hook.
  const settingsFallback = useMemo<ModelSelection | null>(
    () => ({ provider: DEFAULT_PROVIDER, model: DEFAULT_MODEL }),
    [],
  );

  const {
    selectedProvider,
    selectedModel,
    modelDisplayName,
    resolvedSelection,
    handleModelChange,
    refreshDiscoveredModels,
  } = useModelSelection({
    storageKey: scopeKey(scopePrefix, "innoscale-agent-model-selection-v2"),
    configuredProviderIds,
    settingsFallback,
    fallbackDisplayName: t("modelLabel"),
  });

  // 对话风格：账号绑定的长期记忆（Settings → 对话风格）。key 随账号切换而变。
  const styleKey = styleStorageKey(storageScope);
  const [conversationStyle, setConversationStyle] = useState<string>(() =>
    readStyle(styleKey)
  );

  useEffect(() => {
    setConversationStyle(readStyle(styleKey));
    const onStyleChange = (event: Event) => {
      const detail = (event as CustomEvent<{ key?: string; value?: string }>).detail;
      if (detail?.key && detail.key !== styleKey) return;
      setConversationStyle(detail?.value ?? "");
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === styleKey) setConversationStyle(event.newValue || "");
    };
    window.addEventListener(STYLE_CHANGE_EVENT, onStyleChange);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(STYLE_CHANGE_EVENT, onStyleChange);
      window.removeEventListener("storage", onStorage);
    };
  }, [styleKey]);

  // Mutable body object — allows injecting skillId/paramValues before each send
  const agentBody = useMemo(
    () =>
      ({ workspaceId, cwd: folderPath, mode: "agent", sessionCreatedAt }) as Record<string, unknown>,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  );

  // Keep body in sync with props
  useEffect(() => {
    agentBody.workspaceId = workspaceId;
    agentBody.sessionId = sessionId;
    agentBody.sessionName = sessionName;
    agentBody.cwd = folderPath;
    agentBody.sessionCreatedAt = sessionCreatedAt;
    agentBody.uiLocale = locale;
    agentBody.conversationStyle = conversationStyle.trim();
  }, [workspaceId, sessionId, sessionName, folderPath, sessionCreatedAt, locale, conversationStyle, agentBody]);

  // Stream key for the background stream manager (use refs so the memoized
  // transport always reads the latest values).
  // Note: do not include `mode` here so that changing modes mid-stream does
  // not change the key under which the active stream is registered.
  const streamKey = `${workspaceId}:${sessionId}`;
  const streamKeyRef = useRef(streamKey);
  // The background reader can finish one tick after the UI reader. Re-render
  // so the thinking indicator always clears even if useChat is already ready.
  const [streamCompletionVersion, refreshStreamStatus] = useState(0);
  const storageKeyForManagerRef = useRef(scopeKey(scopePrefix, `agent-messages:${workspaceId}:${sessionId}`));
  useEffect(() => {
    streamKeyRef.current = streamKey;
    storageKeyForManagerRef.current = scopeKey(scopePrefix, `agent-messages:${workspaceId}:${sessionId}`);
  }, [workspaceId, sessionId, streamKey, scopePrefix]);

  // Create transport once with the mutable body reference.
  // Uses a custom fetch that tees the response body so the background manager
  // can keep reading even after this component unmounts.
  const transport = useMemo(
    () =>
      new DefaultChatTransport({
        api: "/api/agent",
        body: agentBody,
        fetch: async (
          input: string | URL | Request,
          init?: RequestInit,
        ): Promise<Response> => {
          // Use the component's abort signal for the network request itself
          const { signal, ...restInit } = init ?? {};
          const requestStreamKey = streamKeyRef.current;
          const requestStorageKey = storageKeyForManagerRef.current;

          const response = await globalThis.fetch(input, {
            ...restInit,
            signal,
          });

          // If the response is not OK or has no body, do not register with the manager
          if (response.status === 402) {
            const message = await response.text().catch(() => "");
            return new Response(isCreditLimitMessage(message) ? message : CREDIT_LIMIT_MESSAGE, { status: 402 });
          }
          if (!response.ok || !response.body) {
            return response;
          }

          // Only register with the agent stream manager once we know we have a streaming body
          agentStreamManager.register(
            requestStreamKey,
            requestStorageKey,
          );
          // Tee the response body — component gets one branch, manager gets the other
          const [managerBranch, componentBranch] = response.body.tee();

          // Manager reads its branch in the background (fire-and-forget)
          void agentStreamManager.consumeInBackground(requestStreamKey, managerBranch).finally(() => {
            if (streamKeyRef.current === requestStreamKey) refreshStreamStatus(value => value + 1);
          });

          // Return a Response with the component branch for DefaultChatTransport
          return new Response(componentBranch, {
            status: response.status,
            statusText: response.statusText,
            headers: response.headers,
          });
        },
      }),
    [agentBody]
  );

  // Scrub any in-progress tool invocations to a terminal state.
  // Used after stop(), on restore from localStorage, and after overflow eviction.
  function scrubStuckToolParts(msgs: UIMessage[]): UIMessage[] {
    const isToolPart = (type?: string) =>
      type !== undefined && (type.startsWith("tool-") || type === "dynamic-tool");
    const isStuck = (p: { type?: string; state?: string; input?: unknown }) =>
      isToolPart(p.type) && (
        (p.state && p.state !== "output-available" && p.state !== "output-error") ||
        p.input === undefined
      );

    const needsScrub = msgs.some((msg) =>
      msg.parts?.some((part) => isStuck(part as { type?: string; state?: string; input?: unknown }))
    );
    if (!needsScrub) return msgs;
    return msgs.map((msg) => ({
      ...msg,
      parts: msg.parts?.map((part) => {
        if (isStuck(part as { type?: string; state?: string; input?: unknown })) {
          return { ...part, state: "output-error", input: (part as Record<string, unknown>).input ?? {}, errorText: "Stopped" };
        }
        return part;
      }),
    })) as UIMessage[];
  }

  // `id` scopes the chat instance to this workspace+session. Combined with the
  // key on <AgentPanel> in workspace-screen, two sessions can never share a
  // message list or a loading flag.
  const { messages, sendMessage, regenerate, setMessages, stop, status, error: chatError } = useChat({
    id: streamKey,
    transport,
    // 远程 Agent 的 token/tool 增量非常密集；不节流时每个 chunk 都会触发
    // 全量 React 更新，长任务期间主线程被占满，页面会假死、点不动其他面板。
    experimental_throttle: 50,
  });

  // --- Message persistence: COS is source of truth, localStorage is stream cache ---
  const storageKey = scopeKey(scopePrefix, `agent-messages:${workspaceId}:${sessionId}`);
  // Counter-based gate: incremented on restore, decremented in the save effect
  // that sees the restored messages. Avoids save-during-restore race.
  const restoreGenRef = useRef(0);
  const hydratingRef = useRef(true);

  function readLocalMessages(): UIMessage[] {
    try {
      const saved = localStorage.getItem(storageKey);
      if (!saved) return [];
      const parsed = JSON.parse(saved) as UIMessage[];
      return Array.isArray(parsed) ? sanitizeStoredMessages(parsed) : [];
    } catch {
      return [];
    }
  }

  function writeLocalMessages(next: UIMessage[]) {
    try {
      if (next.length === 0) {
        localStorage.removeItem(storageKey);
      } else {
        localStorage.setItem(
          storageKey,
          JSON.stringify(stripFilePartsForStorage(sanitizeStoredMessages(next))),
        );
      }
      window.dispatchEvent(new CustomEvent("agent-messages-updated", { detail: { key: storageKey } }));
    } catch {
      // storage full or unavailable
    }
  }

  // Restore from local cache immediately, then reconcile with COS for this user.
  useEffect(() => {
    if (!sessionId) return;
    let cancelled = false;
    hydratingRef.current = true;
    restoreGenRef.current++;
    const local = readLocalMessages();
    setMessages(local.length > 0 ? scrubStuckToolParts(local) : []);

    void (async () => {
      try {
        if (agentStreamManager.isActive(`${workspaceId}:${sessionId}`)) {
          hydratingRef.current = false;
          return;
        }
        const remote = await fetchAgentSession(workspaceId, sessionId);
        if (cancelled) return;
        const { messages: merged, shouldPersist } = hydrateMessages(remote.messages, local);
        restoreGenRef.current++;
        setMessages(merged.length > 0 ? scrubStuckToolParts(merged) : []);
        writeLocalMessages(merged);
        if (shouldPersist) {
          void persistAgentMessages(workspaceId, sessionId, merged);
        }
      } catch {
        // COS unreachable: keep the local cache so this browser still works.
      } finally {
        if (!cancelled) hydratingRef.current = false;
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [storageKey, workspaceId, sessionId, setMessages]);

  // Save to local cache always; flush to COS when idle so other browsers can echo.
  useEffect(() => {
    if (hydratingRef.current) return;
    if (restoreGenRef.current > 0) {
      restoreGenRef.current--;
      return;
    }
    if (status === "streaming" || status === "submitted" || agentStreamManager.isActive(streamKey)) return;
    const toSave = stripFilePartsForStorage(sanitizeStoredMessages(messages));
    writeLocalMessages(toSave);
    void persistAgentMessages(workspaceId, sessionId, toSave, {
      replace: toSave.length === 0,
    });
  }, [messages, storageKey, status, streamKey, streamCompletionVersion, workspaceId, sessionId]);

  // Force-save messages to localStorage on unmount, even during streaming.
  // This ensures the latest state is persisted when navigating away.
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  useEffect(() => {
    return () => {
      const msgs = messagesRef.current;
      if (msgs.length > 0) {
        try {
          const bgActive = agentStreamManager.isActive(streamKeyRef.current);
          const toSave = bgActive ? msgs : scrubStuckToolParts(msgs);
          localStorage.setItem(
            storageKey,
            JSON.stringify(stripFilePartsForStorage(toSave)),
          );
          if (!bgActive) {
            void persistAgentMessages(workspaceId, sessionId, toSave);
          }
        } catch { /* ignore */ }
      }
    };
  }, [storageKey, workspaceId, sessionId]);

  // On mount: if the background stream manager is still active, subscribe
  // to its updates so messages appear in real-time.  When the stream
  // finishes, do a final read and scrub any stuck tool parts.
  useEffect(() => {
    if (!agentStreamManager.isActive(streamKey)) return;

    const mergeStreamMessages = () => {
      const latest = agentStreamManager.getMessages(streamKey);
      if (latest.length === 0) return;
      restoreGenRef.current++;
      setMessages(current => {
        const updates = new Map(latest.map(message => [message.id, message]));
        const merged = current.map(message => {
          const update = updates.get(message.id);
          updates.delete(message.id);
          return update ?? message;
        });
        return [...merged, ...updates.values()];
      });
    };

    mergeStreamMessages();

    const unsub = agentStreamManager.subscribe(
      streamKey,
      mergeStreamMessages,
      () => {
        try {
          const saved = localStorage.getItem(storageKey);
          if (saved) {
            const parsed = JSON.parse(saved) as UIMessage[];
            if (Array.isArray(parsed) && parsed.length > 0) {
              const cleaned = scrubStuckToolParts(sanitizeStoredMessages(parsed));
              restoreGenRef.current++;
              setMessages(cleaned);
              void persistAgentMessages(workspaceId, sessionId, cleaned);
            }
          }
        } catch { /* ignore */ }
        agentStreamManager.cleanup(streamKey);
        refreshStreamStatus(value => value + 1);
      },
    );

    return unsub;
  }, [streamKey, storageKey, setMessages, workspaceId, sessionId]);

  // --- Auto-continue: automatically continue when task is incomplete ---
  const prevStatusRef = useRef(status);
  const autoContinueCountRef = useRef(0);
  const autoContinueTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [continuationQueued, setContinuationQueued] = useState(false);
  const userTurnRef = useRef<string | undefined>(undefined);
  const cancelQueuedContinuation = useCallback(() => {
    if (autoContinueTimerRef.current) clearTimeout(autoContinueTimerRef.current);
    autoContinueTimerRef.current = null;
    setContinuationQueued(false);
  }, []);
  useEffect(() => () => {
    if (autoContinueTimerRef.current) clearTimeout(autoContinueTimerRef.current);
    autoContinueTimerRef.current = null;
  }, [streamKey]);
  const maxAutoContinues = mode === "long-agent" ? 100 : 20; // long-agent supports extended interactions

  // --- Auto-retry on stream errors ---
  const errorRetryCountRef = useRef(0);
  const MAX_ERROR_RETRIES = 3;

  useLayoutEffect(() => {
    const wasActive = prevStatusRef.current === "streaming" || prevStatusRef.current === "submitted";
    const isNowReady = status === "ready";
    const isNowError = status === "error";
    prevStatusRef.current = status;

    const userTurn = messages.findLast(message => message.role === "user" && !isAgentContinuation(message))?.id;
    if (userTurnRef.current !== userTurn) {
      userTurnRef.current = userTurn;
      autoContinueCountRef.current = 0;
      errorRetryCountRef.current = 0;
      if (autoContinueTimerRef.current) cancelQueuedContinuation();
    }
    if (status === "submitted") return;

    const queueContinuation = (delay: number) => {
      const timer = setTimeout(() => {
        if (!summarizingRef.current) {
          void sendMessage({ text: t("autoContinue"), metadata: { autoContinuation: true } });
        }
        cancelQueuedContinuation();
      }, delay);
      autoContinueTimerRef.current = timer;
      setContinuationQueued(true);
    };

    // Reset error retries on successful completion
    if (wasActive && isNowReady) {
      errorRetryCountRef.current = 0;
    }

    // --- Auto-retry on error (exponential backoff: 2s, 4s, 8s) ---
    if (wasActive && isNowError && errorRetryCountRef.current < MAX_ERROR_RETRIES) {
      // Don't retry context-length errors — retrying with the same context won't help
      const errMsg = chatError?.message?.toLowerCase() ?? "";
      if (isCreditLimitMessage(chatError?.message) || errMsg.includes("context") || errMsg.includes("token") || errMsg.includes("too long")
        || errMsg.includes("max_tokens") || errMsg.includes("context_length") || errMsg.includes("rate_limit")) {
        return;
      }
      errorRetryCountRef.current++;
      const delay = Math.pow(2, errorRetryCountRef.current) * 1000;
      return queueContinuation(delay);
    }

    // Only trigger auto-continue on transition from streaming to ready
    if (!wasActive || !isNowReady) {
      return;
    }

    // Check if we've hit the auto-continue limit
    if (autoContinueCountRef.current >= maxAutoContinues) {
      return;
    }

    // Check if the last assistant message ends with a tool call (task incomplete)
    const lastMessage = messages[messages.length - 1];
    if (!lastMessage || lastMessage.role !== "assistant") return;

    const parts = lastMessage.parts || [];
    const lastPart = parts.length > 0 ? parts[parts.length - 1] : undefined;
    const endsWithToolCall = lastPart != null && (
      lastPart.type?.startsWith("tool-") || lastPart.type === "dynamic-tool"
    );

    // Only auto-continue when the last assistant message ends with a tool call,
    // indicating the task is incomplete. Pure-text endings are treated as
    // completed — the model is done talking.
    if (!endsWithToolCall) {
      return;
    }
    // 失败的步骤不该被当成"任务未完成"自动继续，否则远程 Agent 反复跑同一条
    // 失败命令，会一直占用主线程和网络，看起来就是页面卡死。
    const failedTool = detectToolFailure(
      getToolNameFromPart(lastPart as ToolInvocationPart),
      String((lastPart as { state?: string }).state ?? ""),
      (lastPart as { output?: unknown }).output
    );
    if (failedTool.failed) {
      return;
    }

    autoContinueCountRef.current++;
    return queueContinuation(500);
  }, [status, messages, sendMessage, t, maxAutoContinues, chatError, cancelQueuedContinuation]);

  // Resolved provider/model (avoids repeating fallback chain)
  const resolvedProvider = selectedProvider ?? settings?.llmProvider ?? DEFAULT_PROVIDER;
  const resolvedModel = selectedModel ?? settings?.llmModel ?? DEFAULT_MODEL;
  const resolvedProviderName = useMemo(
    () => PROVIDERS[resolvedProvider as ProviderId]?.name ?? resolvedProvider,
    [resolvedProvider]
  );
  const resolvedModelDisplayName = useMemo(() => {
    const provider = PROVIDERS[resolvedProvider as ProviderId];
    const model = provider?.models.find((m) => m.id === resolvedModel);
    return model?.name ?? resolvedModel;
  }, [resolvedProvider, resolvedModel]);
  const supportsVision = useMemo(
    () => modelSupportsVision(resolvedProvider, resolvedModel),
    [resolvedProvider, resolvedModel],
  );

  const overflowThreshold = getOverflowThresholdChars(
    resolvedProvider,
    resolvedModel,
    settings?.contextMode ?? DEFAULT_CONTEXT_MODE
  );

  // Compute context usage percentage for display
  const contextWindowChars = useMemo(
    () => getContextWindowChars(resolvedProvider, resolvedModel),
    [resolvedProvider, resolvedModel]
  );
  const totalMessageChars = useMemo(
    () => messages.reduce((sum, m) => sum + getMessageTextLength(m), 0),
    [messages]
  );
  const contextPercent = useMemo(
    () => Math.min(Math.round((totalMessageChars / contextWindowChars) * 100), 100),
    [totalMessageChars, contextWindowChars]
  );

  // Extract <memory> tags from assistant messages and save to daily log
  const lastMemoryExtractRef = useRef(0);
  useEffect(() => {
    if (status !== "ready") return;
    if (messages.length <= lastMemoryExtractRef.current) {
      lastMemoryExtractRef.current = messages.length;
      return;
    }
    const newMessages = messages.slice(lastMemoryExtractRef.current);
    lastMemoryExtractRef.current = messages.length;

    for (const msg of newMessages) {
      if (msg.role !== "assistant") continue;
      const text = getMessageText(msg);
      const memories = extractMemoryTags(text);
      for (const mem of memories) {
        fetch("/api/agent/memory", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ workspaceId, action: "remember", text: mem }),
        }).catch(() => { /* best-effort */ });
      }
    }
  }, [messages, status, workspaceId]);

  // Last assistant message text for buddy reactions
  const lastAssistantMessage = useMemo(() => {
    if (status === "streaming" || status === "submitted") return undefined;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === "assistant") {
        return getMessageText(messages[i]) || undefined;
      }
    }
    return undefined;
  }, [messages, status]);

  const summarizeAndEvict = async (
    messagesToSummarize: UIMessage[],
    messagesToKeep: UIMessage[],
    trigger: "overflow" | "clear"
  ) => {
    if (summarizingRef.current) return;
    // Cancel any pending auto-continue to prevent race with summarization
    cancelQueuedContinuation();
    summarizingRef.current = true;
    failedAtCountRef.current = -1;
    setIsSummarizing(true);
    setSummaryError(null);

    try {
      // Step 1: Generate compact summary (preview mode — don't save yet)
      const res = await fetch("/api/agent/summarize", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workspaceId,
          messages: messagesToSummarize,
          trigger,
          preview: true,
          compact: true,
          locale,
          sessionName,
        }),
      });

      if (!res.ok) {
        const errData = await res.json().catch(() => ({ error: "Summarization failed" }));
        throw new Error(errData.error || "Summarization failed");
      }

      const { title, content } = await res.json();

      // Step 2: Save to DB as memory note (best-effort — don't block context compaction on save failure)
      const saveRes = await fetch("/api/notes", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workspaceId,
          title,
          content,
          type: "memory",
        }),
      });
      if (!saveRes.ok) {
        console.warn("Failed to save memory note to DB:", await saveRes.text().catch(() => ""));
      }

      // Step 3: Inject compact summary or clear
      if (trigger === "clear") {
        setMessages([]);
      } else {
        // Inject the compact summary as a user-role context message
        const contextSummary = makeContextSummaryMessage(content, t("contextCompactedNotice"));
        setMessages([contextSummary, ...messagesToKeep]);
      }
    } catch (err) {
      setSummaryError(err instanceof Error ? err.message : "Summarization failed");
      // On failure: do NOT evict messages; record count to prevent infinite retry
      if (trigger === "overflow") {
        failedAtCountRef.current = messagesToSummarize.length + messagesToKeep.length;
      }
    } finally {
      setIsSummarizing(false);
      summarizingRef.current = false;
    }
  };

  // Detect context overflow after messages stabilize (not during streaming)
  useEffect(() => {
    if (settings?.maxMode === false && mode !== "long-agent") return;
    if (restoreGenRef.current > 0 || isSummarizing) return;
    if (showMessageSelect || showMemoryPreview) return; // Don't trigger while dialog is open
    if (status !== "ready" && status !== "error") return;
    const plan = buildOverflowCompactionPlan({
      messages,
      overflowThreshold,
      failedAtCount: failedAtCountRef.current,
    });
    if (!plan) return;
    const { toSummarize, toKeep } = plan;

    // In long-agent mode, auto-summarize without user interaction to keep the pipeline flowing
    if (mode === "long-agent") {
      summarizeAndEvict(toSummarize, toKeep, "overflow");
      return;
    }

    // Show message selection dialog instead of auto-summarizing
    overflowKeepRef.current = toKeep;
    setMessageSelectReason("overflow");
    // Only pre-select messages with renderable text content
    setSelectedMessageIds(new Set(getRenderableMessages(toSummarize).map((message) => message.id)));
    setShowMessageSelect(true);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages, status, isSummarizing, showMessageSelect, showMemoryPreview]);

  const turnUsage = useMemo(() => getAgentTurnTotals(messages), [messages]);
  const lastVisibleMessage = messages.findLast(message => !isEmptyAssistantMessage(message));
  const retryMessageId = lastVisibleMessage?.role === "user" ? lastVisibleMessage.id : undefined;
  const isLoading = continuationQueued || status === "submitted" || status === "streaming" || agentStreamManager.isActive(streamKey);
  const finalAssistantIds = useMemo(() => {
    const ids = new Set<string>();
    let seenAssistant = false;
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i];
      if (message.role === "user" && !isAgentContinuation(message)) {
        seenAssistant = false;
      } else if (message.role === "assistant" && !seenAssistant && !isEmptyAssistantMessage(message)) {
        ids.add(message.id);
        seenAssistant = true;
      }
    }
    return ids;
  }, [messages]);
  const lastUserTurnIndex = messages.findLastIndex(message => message.role === "user" && !isAgentContinuation(message));

  const feedbackScope = useMemo(() => ({ source: "agent" as const, workspaceId, sessionId }), [workspaceId, sessionId]);
  const persistReplyForFeedback = useCallback(() => persistAgentMessages(workspaceId, sessionId, messagesRef.current), [workspaceId, sessionId]);

  // Notify parent of loading state changes (use ref to avoid effect re-triggering)
  const onLoadingChangeRef = useRef(onLoadingChange);
  onLoadingChangeRef.current = onLoadingChange;
  useEffect(() => {
    onLoadingChangeRef.current?.(isLoading);
  }, [isLoading]);

  // Cached viewport element to avoid repeated DOM queries
  const viewportRef = useRef<Element | null>(null);
  const getViewport = useCallback(() => {
    if (!viewportRef.current) {
      viewportRef.current = scrollRef.current?.querySelector(
        '[data-slot="scroll-area-viewport"]'
      ) ?? null;
    }
    return viewportRef.current;
  }, []);

  // Track whether user has scrolled away from the bottom
  useEffect(() => {
    const viewport = getViewport();
    if (!viewport) return;
    let rafId = 0;
    const handleScroll = () => {
      if (rafId) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        const atBottom = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < BOTTOM_THRESHOLD_PX;
        userScrolledUp.current = !atBottom;
      });
    };
    viewport.addEventListener("scroll", handleScroll, { passive: true });
    return () => {
      viewport.removeEventListener("scroll", handleScroll);
      cancelAnimationFrame(rafId);
    };
  }, [getViewport]);

  // Auto-scroll to bottom when messages update (skip if user scrolled up)
  useEffect(() => {
    if (userScrolledUp.current) return;
    const viewport = getViewport();
    if (viewport) {
      viewport.scrollTop = viewport.scrollHeight;
    }
  }, [messages, status, continuationQueued, getViewport]);

  // Slash command detection
  const handleInputChange = (value: string) => {
    setInput(value);
    if (value.startsWith("/") && value.length >= 1 && !isLoading) {
      setShowAutocomplete(true);
    } else {
      setShowAutocomplete(false);
    }
  };

  useEffect(() => {
    if (!sessionName || !onRestoreHeaderTitle) return;
    const firstUserMessage = messages.find((message) => message.role === "user" && !isAgentContinuation(message));
    const text = firstUserMessage?.parts.flatMap((part) => part.type === "text" ? [part.text] : []).join(" ");
    if (!text) return;
    const fullName = deriveAgentSessionTitle(text);
    if (fullName !== sessionName && (
      deriveSessionTitle(text) === sessionName || fullName.slice(0, MAX_STORED_AGENT_SESSION_NAME) === sessionName
    )) {
      onRestoreHeaderTitle({ id: sessionId, savedName: sessionName, fullName });
    }
  }, [messages, onRestoreHeaderTitle, sessionId, sessionName]);

  // Skill selected from autocomplete
  const autoNameFromFirstMessage = useCallback((text: string) => {
    if (!onFirstUserMessage || messages.length > 0 || !isDefaultSessionName(sessionName)) return;
    onFirstUserMessage(deriveAgentSessionTitle(text));
  }, [messages.length, onFirstUserMessage, sessionName]);

  const handleSkillSelect = (skill: Skill) => {
    setShowAutocomplete(false);
    setActiveSkill(skill);

    if (skill.parameters && skill.parameters.length > 0) {
      // Has parameters — show dialog to collect them
      setShowParamDialog(true);
    } else {
      // No parameters — execute immediately
      executeSkill(skill, {});
    }
  };

  const handleBuiltinCommand = (command: BuiltinCommand, args?: string) => {
    setShowAutocomplete(false);
    setInput("");
    switch (command.slug) {
      case "compact":
        if (messages.length >= 4) {
          const keepCount = Math.max(2, Math.floor(messages.length * 0.3));
          const toSummarize = messages.slice(0, messages.length - keepCount);
          const toKeep = messages.slice(messages.length - keepCount);
          summarizeAndEvict(toSummarize, toKeep, "overflow");
        } else {
          toast.info("Not enough messages to compact");
        }
        break;
      case "memory":
        setShowMemoryPanel(true);
        break;
      case "remember":
        if (args) {
          fetch("/api/agent/memory", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ workspaceId, action: "remember", text: args }),
          }).then((res) => {
            if (res.ok) toast.success("Memory saved");
            else toast.error("Failed to save memory");
          }).catch(() => toast.error("Failed to save memory"));
        } else {
          setInput("/remember ");
        }
        break;
      case "dream":
        toast.info("Starting dream consolidation...");
        fetch("/api/agent/memory", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ workspaceId, action: "dream" }),
        }).then((res) => {
          if (res.ok) toast.success("Dream consolidation complete");
          else toast.error("Dream consolidation failed");
        }).catch(() => toast.error("Dream consolidation failed"));
        break;
    }
  };

  // Execute skill after params are collected
  const executeSkill = async (
    skill: Skill,
    paramValues: Record<string, string>
  ) => {
    if (pendingImages.length > 0 && !supportsVision) {
      setActiveSkill(null);
      toast.error(t("imageInputUnsupported"));
      return;
    }

    const files = pendingImages;
    const workspaceAttachments = pendingAttachments;
    const skillText = `/${skill.slug}${Object.keys(paramValues).length > 0 ? " " + Object.entries(paramValues).map(([k, v]) => `${k}="${v}"`).join(" ") : ""}`;
    setInput("");
    setPendingImages([]);
    setPendingAttachments([]);
    setActiveSkill(null);

    // Inject skill context into the mutable body before sending
    agentBody.skillId = skill.id;
    agentBody.paramValues = paramValues;
    agentBody.mode = mode;
    agentBody.llmProvider = selectedProvider;
    agentBody.llmModel = selectedModel;

    if (skillText.trim()) autoNameFromFirstMessage(skillText);
    let sent = false;
    try {
      if (files.length > 0) {
        await sendMessage({ text: skillText, files, metadata: { workspaceAttachments } });
      } else {
        await sendMessage({ text: skillText, metadata: { workspaceAttachments } });
      }
      sent = true;
    } catch {
      setInput(skillText);
      setPendingImages(files);
      setPendingAttachments(workspaceAttachments);
    } finally {
      if (sent) autoNameFromFirstMessage(skillText);
      // Clear skill context after sending, even if sendMessage throws
      delete agentBody.skillId;
      delete agentBody.paramValues;
    }
  };

  const handleGenericUpload = async (files: FileList | null) => {
    if (!files?.length || uploadingAttachments) return;
    if (!folderPath) {
      toast.error("当前工作区未设置上传目录");
      return;
    }

    setUploadingAttachments(true);
    try {
      for (const file of Array.from(files)) {
        try {
          const body = new FormData();
          body.append("file", file);
          body.append("targetDir", folderPath);
          body.append("purpose", "agent-attachment");
          const response = await fetch("/api/files/upload", { method: "POST", body });
          if (!response.ok) throw new Error("Attachment upload failed");
          const result = await response.json();
          const paths = readWorkspaceAttachments({ workspaceAttachments: [result.attachmentPath] });
          if (paths.length !== 1) throw new Error("Missing attachment path");
          setPendingAttachments(current => [...current, ...paths]);
        } catch {
          toast.error(`上传失败：${file.name}`);
        }
      }
    } finally {
      setUploadingAttachments(false);
    }
  };

  const handleSend = async () => {
    const text = input.trim();
    if ((!text && !pendingImages.length && !pendingAttachments.length) || isLoading || !aiEnabled || isSummarizing || uploadingAttachments) return;
    if (pendingImages.length > 0 && !supportsVision) {
      toast.error(t("imageInputUnsupported"));
      return;
    }
    userScrolledUp.current = false;

    // Handle built-in slash commands before skill matching
    if (text.startsWith("/")) {
      const parts = text.slice(1).split(/\s+/);
      const cmd = parts[0].toLowerCase();
      const args = parts.slice(1).join(" ");
      const builtinMatch = BUILTIN_COMMANDS.find((c) => c.slug === cmd);
      if (builtinMatch) {
        handleBuiltinCommand(builtinMatch, args);
        return;
      }
    }

    // Check if input matches a skill slug
    if (text.startsWith("/")) {
      const query = text.slice(1).toLowerCase();
      const enabledMatches = availableSkills.filter(
        (s) => s.isEnabled && s.slug === query
      );
      if (enabledMatches.length === 1) {
        setShowAutocomplete(false);
        handleSkillSelect(enabledMatches[0]);
        return;
      } else if (enabledMatches.length > 1) {
        // Prefer workspace-specific skill over global when slugs collide
        const workspaceMatch = enabledMatches.find((s) => s.workspaceId);
        const matchedSkill = workspaceMatch || enabledMatches[0];
        setShowAutocomplete(false);
        handleSkillSelect(matchedSkill);
        return;
      }
    }

    const files = pendingImages;
    const workspaceAttachments = pendingAttachments;
    setInput("");
    setPendingImages([]);
    setPendingAttachments([]);
    setShowAutocomplete(false);
    // 首条提问发出即重命名，不等待整段回答结束。
    const title = text || workspaceAttachments[0]?.split("/").at(-1);
    if (title) autoNameFromFirstMessage(title);
    agentBody.mode = mode; // ensure mode is current before every request
    agentBody.llmProvider = selectedProvider;
    agentBody.llmModel = selectedModel;
    // 把本次使用的模型写进用户消息 metadata，历史回答据此固定显示生成时的模型，
    // 不随顶部当前选择的模型变化。
    const modelMeta = {
      llmProvider: selectedProvider,
      llmModel: selectedModel,
      modelDisplayName: resolvedModelDisplayName,
      workspaceAttachments,
    };
    try {
      if (text && files.length > 0) {
        await sendMessage({ text, files, metadata: modelMeta });
      } else if (text) {
        await sendMessage({ text, metadata: modelMeta });
      } else if (files.length > 0) {
        await sendMessage({ files, metadata: modelMeta });
      } else {
        await sendMessage({ role: "user", parts: [], metadata: modelMeta });
      }
    } catch {
      setInput(text);
      setPendingImages(files);
      setPendingAttachments(workspaceAttachments);
    }
  };

  const handleInputPaste = async (
    event: React.ClipboardEvent<HTMLTextAreaElement>,
  ) => {
    const imageFiles = extractImageFilesFromClipboard(event.clipboardData);
    if (imageFiles.length === 0) return;

    event.preventDefault();

    if (!supportsVision) {
      toast.error(t("imageInputUnsupported"));
      return;
    }

    try {
      const nextImages = await createImageFileParts(imageFiles);
      setPendingImages((current) => [...current, ...nextImages]);
    } catch {
      toast.error(t("imagePasteFailed"));
    }
  };

  const removePendingImage = (index: number) => {
    setPendingImages((current) =>
      current.filter((_, currentIndex) => currentIndex !== index),
    );
  };

  const handleWorkspaceImageSelect = async (filePath: string) => {
    if (!supportsVision) {
      toast.error(t("imageInputUnsupported"));
      return;
    }

    try {
      const response = await fetch(`/api/files/raw?path=${encodeURIComponent(filePath)}`);
      if (!response.ok) {
        throw new Error("Failed to read workspace image");
      }

      const blob = await response.blob();
      const filename = filePath.split("/").pop() || "workspace-image";
      const file = new File([blob], filename, {
        type: getWorkspaceImageMimeType(filePath, blob.type),
      });
      const nextImages = await createImageFileParts([file]);

      if (nextImages.length === 0) {
        throw new Error("No image attachment created");
      }

      setPendingImages((current) => [...current, ...nextImages]);
      setShowWorkspaceImagePicker(false);
    } catch {
      toast.error(t("workspaceImageAttachFailed"));
    }
  };

  const handleStop = () => {
    prevStatusRef.current = "ready";
    cancelQueuedContinuation();
    stop();
    // Also stop the background stream manager
    agentStreamManager.stop(streamKey);
    // Scrub incomplete tool parts so the next sendMessage works cleanly
    // Use setTimeout to let useChat process the abort first
    setTimeout(() => {
      setMessages((prev) => scrubStuckToolParts(prev));
    }, 100);
  };

  // Messages that have renderable text content (used for selection UI)
  const selectableMessages = useMemo(
    () => getRenderableMessages(messages),
    [messages]
  );

  const handleClear = () => {
    prevStatusRef.current = "ready";
    cancelQueuedContinuation();
    if (status === "streaming" || status === "submitted") stop();
    agentStreamManager.stop(streamKey);
    // 直接清空上下文，不再走"整理为记忆笔记"流程。
    overflowKeepRef.current = null;
    setMessages([]);
    setInput("");
    setPendingImages([]);
    setPendingAttachments([]);
  };

  // Step 2: generate preview from selected messages
  const handleSelectNext = async () => {
    setShowMessageSelect(false);
    const selected = messages.filter((m) => selectedMessageIds.has(m.id));
    if (selected.length === 0) return;

    setIsSummarizing(true);
    setSummaryError(null);
    try {
      const data = await requestConversationSummaryPreview({
        workspaceId,
        messages: selected,
        trigger: overflowKeepRef.current ? "overflow" : "clear",
        compact: true,
        locale,
        sessionName,
      });
      setMemoryPreviewTitle(data.title);
      setMemoryPreviewContent(data.content);
      setShowMemoryPreview(true);
    } catch (err) {
      setSummaryError(err instanceof Error ? err.message : "Summarization failed");
    } finally {
      setIsSummarizing(false);
    }
  };

  const handleSelectCancel = () => {
    setShowMessageSelect(false);
    setSelectedMessageIds(new Set());
    if (overflowKeepRef.current) {
      // User cancelled during overflow — fall back to silent auto-summarize
      const toKeep = overflowKeepRef.current;
      const toSummarize = excludeKeptMessages(messages, toKeep);
      overflowKeepRef.current = null;
      summarizeAndEvict(toSummarize, toKeep, "overflow");
    }
  };

  const handleMemoryConfirm = async () => {
    setShowMemoryPreview(false);
    setIsSummarizing(true);
    try {
      await saveConversationMemoryNote({
        workspaceId,
        title: memoryPreviewTitle,
        content: memoryPreviewContent,
      });
      if (overflowKeepRef.current) {
        // Overflow: keep recent messages, inject compact summary as context
        const contextSummary = makeContextSummaryMessage(memoryPreviewContent, t("contextCompactedNotice"));
        setMessages([contextSummary, ...scrubStuckToolParts(overflowKeepRef.current)]);
        overflowKeepRef.current = null;
      } else {
        // Manual clear: empty all messages
        setMessages([]);
      }
    } catch (err) {
      setSummaryError(err instanceof Error && err.message ? err.message : t("memoryError"));
    } finally {
      setIsSummarizing(false);
    }
  };

  const handleMemoryCancel = () => {
    setShowMemoryPreview(false);
    setMemoryPreviewTitle("");
    setMemoryPreviewContent("");
    if (overflowKeepRef.current) {
      // User cancelled memory preview during overflow — fall back to silent auto-summarize
      const toKeep = overflowKeepRef.current;
      const toSummarize = excludeKeptMessages(messages, toKeep);
      overflowKeepRef.current = null;
      summarizeAndEvict(toSummarize, toKeep, "overflow");
    }
  };

  // Switch mode: update body synchronously, keep conversation context
  const handleModeChange = (newMode: AgentMode) => {
    setMode(newMode);
    agentBody.mode = newMode; // synchronous — guarantees next request uses correct mode
    setInput("");
  };

  const canSend =
    aiEnabled &&
    !isSummarizing &&
    !isLoading &&
    !uploadingAttachments &&
    (input.trim().length > 0 || pendingImages.length > 0 || pendingAttachments.length > 0);

  // 空态与有对话是两种布局：空态把输入框一起居中；有对话则消息从顶部往下排。
  const shellEmpty = shell && aiEnabled && messages.length === 0;

  useEffect(() => {
    if (!seedInput) return;
    setInput(seedInput);
    onSeedInputConsumed?.();
  }, [seedInput, onSeedInputConsumed]);

  const slashQuery = input.startsWith("/") ? input.slice(1) : "";
  const matchingSlashSkills = useMemo(
    () => getMatchingSkillsForSlashQuery(availableSkills, slashQuery),
    [availableSkills, slashQuery]
  );
  const matchingSlashBuiltins = useMemo(
    () => getMatchingBuiltinCommands(slashQuery),
    [slashQuery]
  );
  const autocompleteCapturesEnter = shouldAutocompleteCaptureEnter(
    showAutocomplete,
    matchingSlashSkills,
    matchingSlashBuiltins
  );

  return (
    <div ref={containerRef} className={shell
      ? `agent-panel-root relative flex h-full min-w-0 flex-col bg-white font-sans text-sm text-[#1e1e1c] overflow-hidden${shellEmpty ? " ib-shell-empty" : ""}`
      : "relative flex h-full min-w-0 flex-col bg-agent-bg text-agent-foreground font-mono text-sm overflow-hidden"}>
      {!shell && (
      <div className="relative z-10 flex items-center justify-between gap-3 border-b border-agent-border/70 bg-agent-bg/90 px-3 py-2 backdrop-blur-sm shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <Bot className="h-4 w-4 shrink-0 text-agent-accent" />
          <span className="text-xs text-agent-muted shrink-0">Current model</span>
          <Badge variant="outline" className="max-w-[220px] truncate text-[10px]">
            {resolvedModelDisplayName}
          </Badge>
        </div>
        <Badge variant="secondary" className="max-w-[160px] truncate text-[10px] shrink-0">
          {resolvedProviderName}
        </Badge>
      </div>
      )}

      {/* Messages */}
      <ScrollArea className="ib-transcript-scroll relative z-10 flex-1 [&_[data-slot=scroll-area-viewport]]:!overflow-x-hidden [&_[data-slot=scroll-area-viewport]>div]:!block [&_[data-slot=scroll-area-viewport]>div]:!min-w-0 [&_[data-slot=scroll-area-scrollbar][data-orientation=horizontal]]:hidden" ref={scrollRef}>
        <div className="ib-msgs p-3 space-y-5 overflow-hidden" style={{ wordBreak: 'break-word', overflowWrap: 'anywhere' }}>
          {!aiEnabled ? (
            <div className="flex flex-col items-center justify-center gap-3 py-8 text-center">
              <AlertCircle className="h-8 w-8 text-agent-muted" />
              <p className="text-xs text-agent-muted max-w-xs">
                {settings?.remoteModelProxy ? "正在连接线上 InnoScale 模型…" : t("disabledState")}
              </p>
            </div>
          ) : messages.length === 0 ? (
            shell ? (
              <div className="ib-agent-empty mx-auto max-w-xl">
                <div className="ibe-headline">
                  <span className="ibe-mark" aria-hidden="true"><Sparkles /></span>
                  <span className="ibe-title">今天想研究什么？</span>
                </div>
                <div className="ibe-sub">从第一个问题开始，推进你的科研工作。</div>
              </div>
            ) : (
            <div className="flex flex-col items-center justify-center gap-3 py-8 text-center">
              <Bot className="h-8 w-8 text-agent-muted" />
              <p className="text-xs text-agent-muted max-w-xs">
                {t("emptyState")}
              </p>
            </div>
            )
          ) : (
            messages.map((message) => {
              // Filter out auto-continue messages (user messages with only "Continue" / "继续")
              if (message.role === "user") {
                const text = getMessageText(message).trim();
                if (text === "Continue" || text === "继续") return null;
              }
              // 历史回答固定显示其所属用户消息记录的模型（生成时的模型），
              // 没有 metadata 的旧消息回退到当前模型名。
              let messageModel: string | undefined = resolvedModelDisplayName;
              if (message.role === "assistant") {
                for (let i = messages.indexOf(message) - 1; i >= 0; i--) {
                  if (messages[i].role === "user") {
                    const meta = messages[i].metadata as { modelDisplayName?: string } | undefined;
                    if (meta?.modelDisplayName) messageModel = meta.modelDisplayName;
                    break;
                  }
                }
              }
              const inLatestTurn = messages.indexOf(message) > lastUserTurnIndex;
              const hideActions = !finalAssistantIds.has(message.id) || (inLatestTurn && (isLoading || status === "error"));
              if (isAgentContinuation(message)) return null;
              return <AgentMessage key={message.id} message={message} onOpenFile={onOpenFile} workspacePath={folderPath}
                modelName={message.role === "assistant" ? messageModel : undefined}
                hideActions={hideActions} billingUsage={hideActions ? undefined : turnUsage.get(message.id)}
                feedbackScope={feedbackScope} persistReply={persistReplyForFeedback} />;
            })
          )}

          {isLoading && (
            <div className="ib-thinking" role="status">
              <span className="ib-thinking-orb" aria-hidden="true" />
              <span>InnoScale 正在思考</span>
              <span className="ib-thinking-dots" aria-hidden="true"><i /><i /><i /></span>
            </div>
          )}

          {/* Chat error indicator */}
          {chatError && !isLoading && (
            isCreditLimitMessage(chatError.message) ? (
              <CreditLimitNotice
                details={readCreditLimitDetails(chatError.message)}
                onRetry={retryMessageId ? () => void regenerate({ messageId: retryMessageId }) : undefined}
              />
            ) : (
              <div role="alert" className="flex items-start gap-2 rounded border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive">
                <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
                <span>本次任务未完成，请重试或换一种描述再试。</span>
              </div>
            )
          )}

          {/* 追问建议：一条回答结束后给下一步，避免对话区只剩一大片空白 */}
          {shell &&
            !isLoading &&
            !chatError &&
            messages.length > 0 &&
            messages[messages.length - 1].role === "assistant" && (
              <div className="ib-followups">
                {["展开讲讲关键细节", "给出可执行的下一步", "整理成表格"].map((text) => (
                  <button
                    key={text}
                    type="button"
                    className="ib-followup"
                    onClick={() => {
                      setInput(text);
                      requestAnimationFrame(() => inputRef.current?.focus());
                    }}
                  >
                    {text}
                  </button>
                ))}
              </div>
            )}
        </div>
      </ScrollArea>

      {/* Memory summarization indicators */}
      {isSummarizing && (
        <div className="flex items-center gap-2 px-3 py-1.5 border-t border-[#30363d] bg-[#161b22] text-xs text-[#7aa2f7]">
          <Loader2 className="h-3 w-3 animate-spin" />
          <span>{t("memorySaving")}</span>
        </div>
      )}
      {summaryError && (
        <div className="flex items-center gap-2 px-3 py-1.5 border-t border-[#30363d] bg-[#161b22] text-xs text-[#f7768e]">
          <AlertCircle className="h-3 w-3" />
          <span>{t("memoryError")}: {summaryError}</span>
          <button
            onClick={() => setSummaryError(null)}
            className="ml-auto text-[#565f89] hover:text-[#c9d1d9] text-xs"
          >
            {t("dismiss")}
          </button>
        </div>
      )}

      {/* Draggable divider */}
      <div
        className="ib-dragdivider relative z-20 h-1.5 cursor-row-resize group shrink-0 flex items-center justify-center"
        onMouseDown={handleDragStart}
      >
        <div className="absolute inset-x-0 top-0 h-px bg-agent-border" />
        <div className="h-0.5 w-8 rounded-full bg-muted-foreground/30 group-hover:bg-primary/50 transition-colors" />
      </div>

      {/* Input area with autocomplete.
          The autocomplete popover lives in an un-clipped wrapper: the input
          container below uses overflow-hidden for its resizable height, which
          would otherwise clip a popover anchored with bottom-full. */}
      <div className="ib-composer-area relative z-30 shrink-0">
        {/* Slash command autocomplete */}
        {showAutocomplete && (
          <SkillAutocomplete
            query={slashQuery}
            skills={availableSkills}
            onSelect={handleSkillSelect}
            onBuiltinSelect={handleBuiltinCommand}
            onClose={() => setShowAutocomplete(false)}
          />
        )}
      <div className="ib-agent-composer relative z-10 flex shrink-0 flex-col overflow-visible bg-agent-bg/80 backdrop-blur-sm" style={{ "--ib-input-height": `${inputHeight}px` } as React.CSSProperties}>

        {folderPath && (pendingAttachments.length > 0 || uploadingAttachments) && (
          <div className="max-h-32 overflow-y-auto px-3 pt-2">
            <WorkspaceAttachmentList
              paths={pendingAttachments}
              workspacePath={folderPath}
              onOpenFile={onOpenFile}
              onRemove={path => setPendingAttachments(current => current.filter(value => value !== path))}
            />
            {uploadingAttachments && <p className="text-xs text-muted-foreground" role="status">正在上传附件…</p>}
          </div>
        )}
        <ImageAttachmentGrid
          attachments={pendingImages}
          onRemove={removePendingImage}
          className="px-3 pt-2"
          imageClassName="h-16 w-16"
          removeLabel={t("removeImage")}
        />

        <div className="ib-agent-composer-inner flex min-h-0 flex-1 flex-col gap-1 px-3 py-2">
          {/* Row 1: full-width message input */}
          <div className="flex min-h-0 flex-1 items-start gap-2">
            <textarea
              ref={inputRef}
              value={input}
              onChange={(e) => {
                handleInputChange(e.target.value);
              }}
              onPaste={handleInputPaste}
              onKeyDown={(e) => {
                // Enter without Shift sends message, Shift+Enter creates new line
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && !autocompleteCapturesEnter) {
                  e.preventDefault();
                  handleSend();
                }
              }}
              disabled={!aiEnabled || isSummarizing}
              placeholder={aiEnabled ? (shell ? "输入问题或任务，/ 选择技能" : t(MODE_PLACEHOLDER_KEYS[mode])) : t("disabledState")}
              className="min-w-0 flex-1 bg-transparent text-agent-foreground placeholder:text-agent-muted outline-none text-sm font-mono resize-none h-full leading-6"
              rows={1}
              autoFocus
            />
          </div>

          {/* Row 2: toolbar */}
          <div className="ib-agent-tools flex shrink-0 items-center gap-2">
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                aria-label="上传文件或图片"
                onClick={() => fileInputRef.current?.click()}
                className="ib-agent-tool rounded p-1 text-[#57574f] hover:bg-[#f4f4f5]"
              >
                <Plus className="h-4 w-4" />
              </button>
            </TooltipTrigger>
            <TooltipContent side="top">上传文件或图片</TooltipContent>
          </Tooltip>
          <input
            ref={fileInputRef}
            type="file"
            className="hidden"
            multiple
            accept="image/*,.pdf,.doc,.docx,.txt,.md,.csv,.xlsx,.xls,.json,.yaml,.yml,.tex,.py"
            onChange={(e) => { void handleGenericUpload(e.target.files); e.target.value = ""; }}
          />
          {/* Model selector */}
          <DropdownMenu
            onOpenChange={(open) => {
              if (open) {
                void refreshDiscoveredModels();
              }
            }}
          >
            <DropdownMenuTrigger asChild>
              <button className="flex items-center gap-1.5 shrink-0 rounded px-1.5 py-0.5 text-xs text-agent-accent hover:bg-agent-card-hover transition-colors max-w-[220px]">
                <>
                <SlidersHorizontal className="h-3.5 w-3.5" />
                <span className="truncate">{modelDisplayName}</span>
                {resolvedSelection?.unmatchedKind && (
                  <Badge
                    variant="outline"
                    className="shrink-0 px-1 py-0 text-[10px] leading-4 border-slate-500/40 text-slate-300"
                  >
                    {resolvedSelection.unmatchedKind === "not-found"
                      ? tCommon("modelNotFound")
                      : tCommon("customModel")}
                  </Badge>
                )}
                <ChevronDown className="h-3 w-3 shrink-0" />
                </>
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent side="top" align="start" className="ib-select-menu ib-model-menu w-56">
              <DropdownMenuLabel className="ib-menu-title">选择模型</DropdownMenuLabel>
              <DropdownMenuSeparator />
              <DropdownMenuRadioGroup
                value={selectedProvider === "scireasoner" ? (selectedModel ?? "") : ""}
                onValueChange={(modelId) => handleModelChange("scireasoner", modelId)}
              >
                {PROVIDERS.scireasoner.models.map((model) => {
                  const active = selectedProvider === "scireasoner" && selectedModel === model.id;
                  return (
                    <DropdownMenuRadioItem key={model.id} value={model.id}>
                      <span className={`ib-opt-row${active ? " active" : ""}`}>
                        <span className="ib-opt-main">
                          <span className="ib-opt-name">{model.name}</span>
                          <span className="ib-opt-desc">科研专用</span>
                        </span>
                        {active ? <Check className="ib-opt-check" /> : null}
                      </span>
                    </DropdownMenuRadioItem>
                  );
                })}
              </DropdownMenuRadioGroup>
              <DropdownMenuRadioGroup
                value={selectedProvider === "deepseek" ? (selectedModel ?? "") : ""}
                onValueChange={(modelId) => handleModelChange("deepseek", modelId)}
              >
                {PROVIDERS.deepseek.models.map((model) => {
                  const active = selectedProvider === "deepseek" && selectedModel === model.id;
                  return (
                    <DropdownMenuRadioItem key={model.id} value={model.id}>
                      <span className={`ib-opt-row${active ? " active" : ""}`}>
                        <span className="ib-opt-name">{model.name}</span>
                        {active ? <Check className="ib-opt-check" /> : null}
                      </span>
                    </DropdownMenuRadioItem>
                  );
                })}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>

          {/* Mode selector */}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button className="flex items-center gap-1 shrink-0 rounded px-1.5 py-0.5 text-xs text-agent-accent hover:bg-agent-card-hover transition-colors">
                {t(MODE_LABEL_KEYS[mode])}
                <ChevronDown className="h-3 w-3" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent side="top" align="start" className="ib-select-menu ib-mode-menu w-52">
              <DropdownMenuLabel className="ib-menu-title">{t("modeLabel")}</DropdownMenuLabel>
              <DropdownMenuSeparator />
              <DropdownMenuRadioGroup value={mode} onValueChange={(v) => handleModeChange(v as AgentMode)}>
                {(["long-agent", "agent", "plan", "ask"] as AgentMode[]).map((item) => {
                  const desc: Record<AgentMode, string> = {
                    "long-agent": "长时间多步骤交互",
                    agent: "读写文件、执行代码",
                    plan: "分析代码、制定方案",
                    ask: "回答代码相关问题",
                  };
                  return (
                    <DropdownMenuRadioItem key={item} value={item}>
                      <span className={`ib-opt-row${mode === item ? " active" : ""}`}>
                        <span className="ib-opt-main">
                          <span className="ib-opt-name">{t(MODE_LABEL_KEYS[item])}</span>
                          <span className="ib-opt-desc">{desc[item]}</span>
                        </span>
                        {mode === item ? <Check className="ib-opt-check" /> : null}
                      </span>
                    </DropdownMenuRadioItem>
                  );
                })}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
          <div className="ml-auto flex items-center gap-1 shrink-0">
            {shell && (
            <button
              type="button"
              onClick={() => toast.info("语音输入即将上线")}
              title="语音"
              className="ib-agent-tool shrink-0 rounded p-1 text-[#8a8a90] hover:bg-[#f4f4f5]"
            >
              <Mic className="h-4 w-4" />
            </button>
            )}
            {!shell && (
            <>
            <BuddyAvatar
              key={buddyKey}
              workspaceId={workspaceId}
              lastAssistantMessage={lastAssistantMessage}
              onHatchRequest={() => setShowBuddyHatch(true)}
            />
            </>
            )}
            {isLoading && (
            <button
              onClick={handleStop}
              title={t("stop")}
              className="shrink-0 p-1 rounded hover:bg-agent-card-hover text-agent-error transition-colors"
            >
              <Square className="h-4 w-4" />
            </button>
          )}
          {!isLoading && !isSummarizing && messages.length > 0 && (
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  onClick={handleClear}
                  aria-label={t("clearContext")}
                  className="flex shrink-0 items-center gap-1 rounded px-1.5 py-1 text-xs text-agent-muted transition-colors hover:bg-agent-card-hover hover:text-agent-foreground"
                >
                  <Eraser className="h-4 w-4" />
                  <span className="ib-agent-clear-label">{t("clearContext")}</span>
                </button>
              </TooltipTrigger>
              <TooltipContent side="top" className="max-w-64 text-xs leading-5">
                {t("clearContextHint")}
              </TooltipContent>
            </Tooltip>
          )}
          {!isLoading && (
            <button
              type="button"
              onClick={() => void handleSend()}
              disabled={!canSend}
              title={t("sendHint")}
              aria-label={t("send")}
              className="ib-agent-send shrink-0 rounded-md bg-primary p-1.5 text-primary-foreground transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {shell ? <ArrowUp className="h-4 w-4" /> : <SendHorizontal className="h-4 w-4" />}
            </button>
          )}
          </div>
          </div>
        </div>
      </div>

      {shellEmpty && (
        <>
          <div className="ib-empty-chips">
            {[
              { icon: FileSearch, label: "读一篇论文", text: "帮我读一篇论文，提炼研究问题和结论" },
              { icon: FlaskConical, label: "分析实验数据", text: "帮我分析实验数据，给出关键发现" },
              { icon: LineChart, label: "检索研究进展", text: "帮我检索这个方向最近的研究进展" },
            ].map(({ icon: Icon, label, text }) => (
              <button
                key={label}
                type="button"
                className="ib-empty-chip"
                onClick={() => {
                  setInput(text);
                  requestAnimationFrame(() => inputRef.current?.focus());
                }}
              >
                <Icon />
                {label}
              </button>
            ))}
          </div>
        </>
      )}
      </div>

      <WorkspaceImagePickerDialog
        open={showWorkspaceImagePicker}
        workspaceRoot={folderPath}
        onClose={() => setShowWorkspaceImagePicker(false)}
        onSelect={(filePath) => void handleWorkspaceImageSelect(filePath)}
        onCloseAutoFocus={(event) =>
          focusAgentInputAfterDialogClose(event, inputRef.current)
        }
      />

      {/* KAIROS Memory panel */}
      <MemoryPanel
        open={showMemoryPanel}
        onOpenChange={setShowMemoryPanel}
        workspaceId={workspaceId}
      />

      {/* Buddy hatch dialog */}
      <BuddyHatchDialog
        open={showBuddyHatch}
        onOpenChange={setShowBuddyHatch}
        onHatched={() => setBuddyKey((k) => k + 1)}
      />

      {/* Skill parameter dialog */}
      {activeSkill && (
        <SkillParameterDialog
          open={showParamDialog}
          onOpenChange={(open) => {
            setShowParamDialog(open);
            if (!open) setActiveSkill(null);
          }}
          skill={activeSkill}
          onSubmit={(paramValues) => executeSkill(activeSkill, paramValues)}
        />
      )}

      <ConversationMessageSelectionDialog
        open={showMessageSelect}
        onCancel={handleSelectCancel}
        messages={messages}
        selectedMessageIds={selectedMessageIds}
        getMessageText={getMessageText}
        onToggleMessage={toggleMessage}
        onSelectAll={() => setSelectedMessageIds(new Set(selectableMessages.map((m) => m.id)))}
        onSelectNone={() => setSelectedMessageIds(new Set())}
        onConfirm={handleSelectNext}
        onClearAll={() => {
          setShowMessageSelect(false);
          setSelectedMessageIds(new Set());
          setMessages([]);
        }}
        labels={{
          title: t(messageSelectReason === "overflow" ? "overflowDialogTitle" : "clearDialogTitle"),
          description: t(messageSelectReason === "overflow" ? "overflowDialogDesc" : "clearDialogDesc"),
          roleUser: t("roleUser"),
          roleAssistant: t("roleAssistant"),
          selectAll: t("selectAll"),
          selectNone: t("selectNone"),
          cancel: tCommon("cancel"),
          clearAll: t("clearWithoutSaving"),
          confirm: t("summarizeToMemory"),
        }}
        selectedCount={selectedMessageIds.size}
        totalCount={selectableMessages.length}
        showCount
        variant="terminal"
        className="flex flex-col !p-0 overflow-hidden"
        style={dialogStyle}
        headerClassName="cursor-move select-none px-6 pt-6 pb-2"
        footerClassName="px-6 pb-6 pt-2"
        scrollAreaClassName="flex-1 min-h-0 px-6"
        onHeaderPointerDown={onDragStart}
        footerExtra={<ResizeHandles onEdgeResizeStart={onEdgeResizeStart} />}
      />

      <ConversationMemoryPreviewDialog
        open={showMemoryPreview}
        onCancel={handleMemoryCancel}
        titleValue={memoryPreviewTitle}
        contentValue={memoryPreviewContent}
        onTitleChange={setMemoryPreviewTitle}
        onContentChange={setMemoryPreviewContent}
        onConfirm={handleMemoryConfirm}
        confirmDisabled={!memoryPreviewTitle.trim()}
        labels={{
          title: t("memoryPreviewTitle"),
          description: t(messageSelectReason === "overflow" ? "overflowMemoryPreviewDesc" : "clearMemoryPreviewDesc"),
          cancel: tCommon("cancel"),
          confirm: tCommon("confirm"),
          memoryTitle: t("memoryNoteTitle"),
          memoryContent: t("memoryNoteContent"),
        }}
        variant="terminal"
        className="flex flex-col !p-0 overflow-hidden"
        style={dialogStyle}
        headerClassName="cursor-move select-none px-6 pt-6 pb-2"
        footerClassName="px-6 pb-6 pt-2"
        onHeaderPointerDown={onDragStart}
        footerExtra={<ResizeHandles onEdgeResizeStart={onEdgeResizeStart} />}
      />

      {/* Particle effects overlay - renders on top of content but allows click-through */}
      {!shell && (
      <div className="pointer-events-none absolute inset-0 z-20 overflow-hidden">
        <FloatingOrbs isActive={isLoading} />
        <ParticleEffect isActive={isLoading} particleCount={25} density={0.0001} colors={["#8b5cf6", "#6366f1", "#3b82f6", "#06b6d4", "#a855f7", "#ec4899"]} />
      </div>
      )}
    </div>
  );
}
