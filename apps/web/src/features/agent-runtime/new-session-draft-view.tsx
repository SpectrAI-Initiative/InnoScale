import { useCallback, useEffect, useRef, useState } from "react";
import { AlertCircle, ArrowUp, Loader2, Sparkles } from "lucide-react";
import {
  runtimePath,
  toRuntimeError,
  type AgentRuntimeError,
  type AgentRuntimeErrorCode,
} from "@/api/opencode-runtime";
import { Button } from "@/components/ui/button";
import { useLocale, useTranslations } from "@/i18n";
import { createAgentSession, deleteAgentSession, type AgentSession } from "@/lib/agent/agent-history-client";
import { useAgentRuntimeContext } from "./agent-runtime-context";
import { BillingCard } from "./billing-card";
import { QuotaCard } from "./quota-card";
import "./opencode-chat/opencode-chat.css";

export interface NewSessionDraftResult {
  sessions: AgentSession[];
  session: AgentSession;
  firstPrompt: string;
}

interface NewSessionDraftViewProps {
  workspaceId: string;
  onSessionReady: (result: NewSessionDraftResult) => void;
  onSelectSession?: (sessionId: string) => void;
}

function errorSummaryKey(code: AgentRuntimeErrorCode): string {
  switch (code) {
    case "sandbox_capacity":
      return "platformCapacityTitle";
    case "sandbox_circuit_open":
      return "platformCircuitOpenTitle";
    case "sandbox_disabled":
      return "platformDisabledTitle";
    case "timeout":
      return "timeoutTitle";
    case "not_found":
      return "unavailableTitle";
    default:
      return "failedTitle";
  }
}

/**
 * Draft welcome composer shown when clicking `+` to start a new session.
 * The server session is only created once the user submits a first prompt, and
 * rolled back automatically if sandbox startup fails (Bug 4 Option A).
 */
export function NewSessionDraftView({ workspaceId, onSessionReady, onSelectSession }: NewSessionDraftViewProps) {
  const tShell = useTranslations("shell");
  const tRuntime = useTranslations("agentRuntime");
  const activeLocale = useLocale();
  const zh = activeLocale === "zh";
  const { runtimeApi } = useAgentRuntimeContext();

  const [prompt, setPrompt] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<AgentRuntimeError | null>(null);

  const submittingRef = useRef(false);
  const mountedRef = useRef(true);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
    };
  }, []);

  const submit = useCallback(async () => {
    const trimmed = prompt.trim();
    if (!trimmed || submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    setError(null);

    const controller = new AbortController();
    abortRef.current = controller;
    let created: { sessions: AgentSession[]; session: AgentSession } | null = null;

    try {
      created = await createAgentSession(workspaceId);
      if (controller.signal.aborted) {
        await deleteAgentSession(workspaceId, created.session.id).catch(() => undefined);
        return;
      }
      await runtimeApi.continue(workspaceId, created.session.id, { signal: controller.signal });
      if (controller.signal.aborted) {
        await deleteAgentSession(workspaceId, created.session.id).catch(() => undefined);
        return;
      }
      if (mountedRef.current) {
        submittingRef.current = false;
        setSubmitting(false);
        onSessionReady({
          sessions: created.sessions,
          session: created.session,
          firstPrompt: trimmed,
        });
      }
    } catch (cause) {
      if (created) {
        await deleteAgentSession(workspaceId, created.session.id).catch(() => undefined);
      }
      if (controller.signal.aborted || !mountedRef.current) return;
      const runtimeError = toRuntimeError(cause, runtimePath(workspaceId, created?.session.id ?? "draft"));
      submittingRef.current = false;
      setSubmitting(false);
      setError(runtimeError);
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
    }
  }, [onSessionReady, prompt, runtimeApi, workspaceId]);

  if (error?.code === "quota_exceeded") {
    return (
      <div className="flex h-full min-h-0 flex-col overflow-hidden" data-testid="new-session-draft-quota">
        <QuotaCard
          quota={error.quota}
          interrupted={false}
          onSelectSession={onSelectSession}
          onRetry={() => void submit()}
        />
        <div className="flex justify-center pb-6">
          <Button type="button" variant="ghost" size="sm" onClick={() => setError(null)}>
            {zh ? "返回修改问题" : "Back to draft"}
          </Button>
        </div>
      </div>
    );
  }

  if (error?.code === "billing_rejected") {
    return (
      <div className="flex h-full min-h-0 flex-col overflow-hidden" data-testid="new-session-draft-billing">
        <BillingCard
          billing={error.billing}
          interrupted={false}
          workspaceId={workspaceId}
          onRetry={() => void submit()}
        />
        <div className="flex justify-center pb-6">
          <Button type="button" variant="ghost" size="sm" onClick={() => setError(null)}>
            {zh ? "返回修改问题" : "Back to draft"}
          </Button>
        </div>
      </div>
    );
  }

  const examples = [tShell("example1"), tShell("example2"), tShell("example3")];

  return (
    <div className="oc-chat oc-chat--empty" data-testid="new-session-draft">
      <div className="oc-chat-scroll">
        <div className="oc-chat-inner">
          <div className="oc-chat-empty">
            <div className="oc-chat-empty-heading">
              <div className="oc-chat-empty-icon" aria-hidden="true">
                <Sparkles />
              </div>
              <h2>{tShell("newSession")}</h2>
            </div>
            <p>{tShell("emptyHint")}</p>
          </div>
        </div>
      </div>

      <div className="oc-chat-composer">
        <form
          className="oc-chat-form"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          {error && (
            <div
              className="mb-2 flex items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
              data-testid="new-session-draft-error"
              role="alert"
            >
              <div className="flex min-w-0 items-center gap-2">
                <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span className="truncate font-medium">{tRuntime(errorSummaryKey(error.code))}</span>
              </div>
              <button
                type="button"
                className="shrink-0 rounded border border-current/30 px-2 py-0.5 font-medium hover:bg-destructive/10"
                disabled={submitting}
                onClick={() => void submit()}
              >
                {tRuntime("retry")}
              </button>
            </div>
          )}
          <textarea
            data-testid="new-session-draft-input"
            value={prompt}
            disabled={submitting}
            onChange={(event) => setPrompt(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                void submit();
              }
            }}
            placeholder={zh ? "输入问题或任务，按 Enter 发送" : "Ask a question or task, press Enter to send"}
            rows={2}
            aria-label={zh ? "输入问题或任务" : "Message"}
          />
          <div className="oc-chat-tools">
            <div className="ml-auto flex items-center gap-2">
              {submitting && (
                <span className="text-xs text-muted-foreground" data-testid="new-session-draft-starting">
                  {tRuntime("startingTitle")}
                </span>
              )}
              <button
                type="submit"
                className="inline-flex h-7 w-7 items-center justify-center rounded-full bg-primary text-primary-foreground disabled:opacity-40"
                disabled={submitting || !prompt.trim()}
                data-testid="new-session-draft-send"
                aria-label={zh ? "发送" : "Send"}
              >
                {submitting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ArrowUp className="h-3.5 w-3.5" />}
              </button>
            </div>
          </div>
        </form>

        <div className="oc-chat-suggestions">
          {examples.map((example) => (
            <button
              key={example}
              type="button"
              disabled={submitting}
              onClick={() => {
                setPrompt(example);
                setError(null);
              }}
            >
              {example}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
