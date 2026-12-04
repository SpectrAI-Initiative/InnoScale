/**
 * Stand-in for the official OpenCode App while the Runtime owner has not
 * published a build. It is built into a per-pin directory (see ../build.mjs)
 * and loaded through the real contract: manifest → iframe page or module →
 * mount(slot, props).
 *
 * It imitates what matters for embedding, not the product:
 *   - it talks to the Gateway with OpenCode's own HTTP + SSE surface;
 *   - it is a whole-page app by nature: tokens on `:root`, theme keyed on the
 *     document root, dialogs portalled to <body>, a global shortcut;
 *   - it fails the way the upstream App fails: an "unreachable, retrying"
 *     gate, a server-password prompt on 401, and errors it cannot explain.
 *
 * It is not a chat implementation.
 */
import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount, type Component } from "solid-js";
import { Portal } from "solid-js/web";
import { createStore } from "solid-js/store";
import type { PermissionResponse } from "./bridge";
import { SESSION_HEADER } from "./contract";
import { GatewayError, createOpencodeClient, type GatewayEvent, type Message, type Part, type PermissionAsk } from "./client";
import { applyTheme, inline, text, type Locale, type TextKey, type Theme } from "./runtime";

export const PIN_ID: string = __MOCK_APP_PIN__;
export const VERSION = "mock";

export interface StandInProps {
  /** Same-origin Agent Gateway. */
  serverUrl: string;
  sessionId: string;
  /** Names the product session at the Gateway, through the `x-innoscale-session` request header. */
  productSessionId: string;
  theme: Theme;
  locale: Locale;
}

type Phase = "checking" | "ok" | "unreachable" | "password" | "refused";
type StreamState = "connecting" | "open" | "reconnecting";

interface State {
  phase: Phase;
  /** Status the Gateway answered the health check with, when it refused. */
  refusalStatus: number | null;
  messages: Message[];
  permission: PermissionAsk | null;
  busy: boolean;
  stream: StreamState;
  toast: string | null;
  expanded: Record<string, boolean>;
}

/** Upstream retries its connection gate once a second. */
const HEALTH_RETRY_MS = 1_000;
const TOAST_MS = 4_000;

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

function isAbort(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

export const StandInApp: Component<StandInProps> = (props) => {
  const [palette, setPalette] = createSignal(false);

  // The official App keys its theme on the document root, so the shell has to cope with exactly that.
  createEffect(() => {
    const stop = applyTheme(props.theme);
    onCleanup(stop);
  });

  // A global shortcut, like the ones the upstream App registers on the window.
  onMount(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setPalette((open) => !open);
      } else if (event.key === "Escape") {
        setPalette(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    onCleanup(() => window.removeEventListener("keydown", onKeyDown));
  });

  return (
    <>
      <Show when={props.sessionId} keyed>
        {(sessionId) => (
          <SessionView
            serverUrl={props.serverUrl}
            sessionId={sessionId}
            productSessionId={props.productSessionId}
            locale={props.locale}
          />
        )}
      </Show>
      <Show when={palette()}>
        <Portal>
          <div class="fixed inset-0 z-[70] flex items-start justify-center bg-black/40 p-6 pt-[12vh]" data-mock-dialog="palette">
            <div class="w-full max-w-xl rounded-xl border border-[var(--v2-border)] bg-[var(--v2-background-bg-base)] p-4 text-sm shadow-2xl">
              {text(props.locale, "palette")}
              <span class="mt-1 block text-xs text-[var(--v2-text-weak)]">⌘K / Ctrl+K</span>
            </div>
          </div>
        </Portal>
      </Show>
    </>
  );
};

const SessionView: Component<{ serverUrl: string; sessionId: string; productSessionId: string; locale: Locale }> = (props) => {
  const client = createMemo(() =>
    createOpencodeClient(props.serverUrl, fetch, { [SESSION_HEADER]: props.productSessionId }),
  );
  const [store, setStore] = createStore<State>({
    phase: "checking",
    refusalStatus: null,
    messages: [],
    permission: null,
    busy: false,
    stream: "connecting",
    toast: null,
    expanded: {},
  });
  const [draft, setDraft] = createSignal("");
  const [stick, setStick] = createSignal(true);
  let timeline: HTMLDivElement | undefined;
  let alive = true;
  let checking = false;
  let unsubscribe: (() => void) | null = null;
  let toastTimer: number | undefined;
  const controller = new AbortController();

  const say = (key: TextKey, values: Record<string, string | number> = {}) => text(props.locale, key, values);

  function toast(message: string): void {
    setStore("toast", message);
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => setStore("toast", null), TOAST_MS);
  }

  const describe = (error: unknown): string =>
    error instanceof GatewayError ? `${error.message}${error.code ? ` (${error.code})` : ""}` : error instanceof Error ? error.message : String(error);

  /** The connection gate: reads the health status and maps it to what the upstream App would show. */
  async function checkHealth(): Promise<boolean> {
    try {
      const response = await client().health(controller.signal);
      if (response.ok) {
        setStore("phase", "ok");
        return true;
      }
      if (response.status === 401) {
        // Upstream takes 401 for "server password required".
        setStore("phase", "password");
        return false;
      }
      setStore("phase", "refused");
      setStore("refusalStatus", response.status);
      return false;
    } catch (error) {
      if (!alive || isAbort(error)) return false;
      setStore("phase", "unreachable");
      return false;
    }
  }

  async function reloadMessages(): Promise<void> {
    try {
      const messages = await client().messages(props.sessionId, controller.signal);
      if (alive) setStore("messages", messages);
    } catch (error) {
      if (alive && !isAbort(error)) toast(describe(error));
    }
  }

  function upsertMessage(message: Message): void {
    setStore("messages", (list) => {
      const index = list.findIndex((item) => item.id === message.id);
      return index === -1 ? [...list, message] : list.map((item) => (item.id === message.id ? message : item));
    });
  }

  function upsertPart(part: Part): void {
    const index = store.messages.findIndex((item) => item.id === part.messageID);
    if (index === -1) return;
    const position = store.messages[index].parts.findIndex((item) => item.id === part.id);
    if (position === -1) setStore("messages", index, "parts", (parts) => [...parts, part]);
    else setStore("messages", index, "parts", position, part);
  }

  function applyEvent(event: GatewayEvent): void {
    const payload = record(event.payload);
    switch (event.type) {
      case "message.updated":
        upsertMessage(record(payload.info) as unknown as Message);
        break;
      case "message.part.updated":
        upsertPart(record(payload.part) as unknown as Part);
        break;
      case "session.status":
        setStore("busy", record(payload.status).type === "busy");
        break;
      case "session.idle":
        setStore("busy", false);
        break;
      case "permission.asked":
        setStore("permission", payload as unknown as PermissionAsk);
        break;
      case "permission.updated":
        setStore("permission", (current) => (current?.id === payload.id ? null : current));
        break;
    }
  }

  function connectStream(): void {
    unsubscribe?.();
    setStore("stream", "connecting");
    unsubscribe = client().subscribe(applyEvent, (state, attempts) => {
      if (!alive) return;
      setStore("stream", state);
      if (state === "open") {
        // The stream is the source of truth again: catch up on whatever was missed.
        setStore("phase", "ok");
        void reloadMessages();
      } else if (attempts === 1) {
        // A dropped stream is the first sign of a sandbox going away.
        void ensureConnected();
      }
    });
  }

  async function ensureConnected(): Promise<void> {
    if (checking) return;
    checking = true;
    try {
      while (alive) {
        const ok = await checkHealth();
        if (!alive) return;
        if (ok) {
          if (!unsubscribe) {
            connectStream();
            void reloadMessages();
          }
          return;
        }
        // Upstream waits for the user while it asks for the server password.
        if (store.phase === "password") return;
        await new Promise<void>((resolve) => window.setTimeout(resolve, HEALTH_RETRY_MS));
      }
    } finally {
      checking = false;
    }
  }

  async function send(value: string): Promise<void> {
    const body = value.trim();
    if (!body || store.busy) return;
    const now = Date.now();
    const messageId = `local_msg_${now}`;
    setStore("busy", true);
    setStore("messages", (list) => [
      ...list,
      {
        id: messageId,
        sessionID: props.sessionId,
        role: "user",
        time: { created: now, completed: now },
        parts: [{ id: `local_prt_${now}`, sessionID: props.sessionId, messageID: messageId, type: "text", text: body }],
      },
    ]);
    try {
      await client().prompt(props.sessionId, body);
    } catch (error) {
      if (alive) {
        setStore("busy", false);
        // The Gateway did not take the message: back out of the timeline and into the input.
        setStore("messages", (list) => list.filter((item) => item.id !== messageId));
        setDraft(body);
        toast(say("requestFailed", { message: describe(error) }));
      }
    }
  }

  async function abort(): Promise<void> {
    try {
      await client().abort(props.sessionId);
    } catch (error) {
      if (alive) toast(say("requestFailed", { message: describe(error) }));
    }
  }

  async function reply(response: PermissionResponse): Promise<void> {
    const permission = store.permission;
    if (!permission) return;
    setStore("permission", null);
    try {
      await client().replyPermission(permission.id, response);
    } catch (error) {
      if (alive) toast(say("requestFailed", { message: describe(error) }));
    }
  }

  const toggle = (messageId: string) => setStore("expanded", messageId, (open) => !open);

  onMount(() => {
    void ensureConnected();
  });
  onCleanup(() => {
    alive = false;
    controller.abort();
    unsubscribe?.();
    window.clearTimeout(toastTimer);
  });

  // Keeps the view pinned to the bottom while a reply streams, unless the user scrolled up.
  createEffect(() => {
    for (const message of store.messages) for (const part of message.parts) void part.text;
    if (!stick() || !timeline) return;
    queueMicrotask(() => {
      if (timeline) timeline.scrollTop = timeline.scrollHeight;
    });
  });

  return (
    <div
      class="mock-oc flex h-full min-h-0 flex-col overflow-hidden bg-[var(--v2-background-bg-base)] text-[var(--v2-text-primary)]"
      data-mock-opencode={PIN_ID}
      data-phase={store.phase}
      data-stream={store.stream}
      data-session={props.sessionId}
    >
      <header class="flex h-11 shrink-0 items-center gap-2 border-b border-[var(--v2-border)] px-3">
        <span class="logo-mark" data-mock-asset="logo" aria-hidden="true" />
        <span class="truncate text-sm font-medium">{props.sessionId}</span>
        <span class="chip">{say("session")}</span>
        <span class="chip">innoscale / mock-model</span>
        <span class="chip">build</span>
        <span class="ml-auto flex items-center gap-2 text-xs text-[var(--v2-text-weak)]">
          <Show when={store.stream === "reconnecting"}>
            <span>{say("reconnecting")}</span>
          </Show>
          <span
            class="h-2 w-2 rounded-full"
            classList={{
              "bg-emerald-500": store.stream === "open",
              "bg-amber-500": store.stream === "reconnecting",
              "bg-neutral-400": store.stream === "connecting",
            }}
          />
          <span class="font-mono">MOCK · {PIN_ID}</span>
        </span>
      </header>

      <Show when={store.phase === "ok"} fallback={<ConnectionGate phase={store.phase} status={store.refusalStatus} locale={props.locale} serverUrl={props.serverUrl} onRetry={() => void ensureConnected()} />}>
        <div
          class="timeline min-h-0 flex-1 overflow-y-auto"
          ref={timeline}
          onScroll={(event) => {
            const element = event.currentTarget;
            setStick(element.scrollHeight - element.scrollTop - element.clientHeight < 80);
          }}
        >
          <div class="mx-auto flex w-full max-w-3xl flex-col gap-5 px-4 py-6">
            <For each={store.messages}>
              {(message) => (
                <MessageView
                  message={message}
                  locale={props.locale}
                  expanded={store.expanded[message.id] ?? false}
                  onToggle={() => toggle(message.id)}
                />
              )}
            </For>
          </div>
        </div>

        <form
          class="shrink-0 px-4 pb-3"
          onSubmit={(event) => {
            event.preventDefault();
            void send(draft());
            setDraft("");
          }}
        >
          <div class="mx-auto flex w-full max-w-3xl items-end gap-2 rounded-2xl border border-[var(--v2-border)] bg-[var(--v2-background-bg-base)] p-2 shadow-lg">
            <textarea
              class="max-h-40 min-h-[1.5rem] flex-1 resize-none bg-transparent px-2 py-1.5 text-sm outline-none placeholder:text-[var(--v2-text-weak)]"
              rows={1}
              placeholder={say("placeholder")}
              value={draft()}
              onInput={(event) => setDraft(event.currentTarget.value)}
              onKeyDown={(event) => {
                // Enter sends; Shift+Enter is a newline; an IME confirm must not send.
                if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
                  event.preventDefault();
                  event.currentTarget.form?.requestSubmit();
                }
              }}
            />
            <Show
              when={store.busy}
              fallback={
                <button type="submit" class="btn btn-primary" disabled={!draft().trim()}>
                  {say("send")}
                </button>
              }
            >
              <button type="button" class="btn" onClick={() => void abort()}>
                {say("stop")}
              </button>
            </Show>
          </div>
        </form>
      </Show>

      <p class="notice">{say("notice")}</p>

      <Show when={store.permission} keyed>
        {(permission) => (
          <Portal>
            {/* Portalled to <body>, so it sits outside the styled root and carries the scope class itself. */}
            <div class="mock-oc fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" data-mock-dialog="permission" role="dialog" aria-modal="true">
              <div class="w-full max-w-md rounded-xl border border-[var(--v2-border)] bg-[var(--v2-background-bg-base)] p-5 shadow-2xl">
                <h2 class="text-base font-semibold">{say("permissionTitle")}</h2>
                <p class="mt-1 text-sm text-[var(--v2-text-weak)]">{say("permissionBody", { tool: permission.permission })}</p>
                <pre class="mt-3 overflow-auto rounded-lg bg-[var(--v2-background-bg-layer-01)] p-3 font-mono text-sm">
                  {String(permission.metadata.command ?? permission.title)}
                </pre>
                <div class="mt-4 flex justify-end gap-2">
                  <button type="button" class="btn" onClick={() => void reply("reject")}>
                    {say("reject")}
                  </button>
                  <button type="button" class="btn" onClick={() => void reply("always")} disabled={!permission.always}>
                    {say("allowAlways")}
                  </button>
                  <button type="button" class="btn btn-primary" onClick={() => void reply("once")}>
                    {say("allowOnce")}
                  </button>
                </div>
              </div>
            </div>
          </Portal>
        )}
      </Show>

      <Show when={store.toast} keyed>
        {(message) => (
          <div class="pointer-events-none fixed inset-x-0 bottom-14 z-[60] flex justify-center" data-mock-toast>
            <div class="rounded-full bg-neutral-900 px-4 py-2 text-sm text-white shadow-lg dark:bg-neutral-100 dark:text-neutral-900">
              {message}
            </div>
          </div>
        )}
      </Show>
    </div>
  );
};

/**
 * What the App shows instead of the conversation when it cannot use the
 * server. Portalled to <body>, like any upstream dialog.
 */
const ConnectionGate: Component<{
  phase: Phase;
  status: number | null;
  locale: Locale;
  serverUrl: string;
  onRetry: () => void;
}> = (props) => {
  const say = (key: TextKey, values: Record<string, string | number> = {}) => text(props.locale, key, values);
  let password: HTMLInputElement | undefined;
  return (
    <Portal>
      <div class="mock-oc fixed inset-0 z-40 flex items-center justify-center bg-[var(--v2-background-bg-base)] p-6" data-mock-gate={props.phase}>
        <div class="w-full max-w-sm rounded-xl border border-[var(--v2-border)] p-6 text-center shadow-sm">
          <Show when={props.phase === "checking"}>
            <p class="spinner mx-auto h-5 w-5" />
            <p class="mt-3 text-sm text-[var(--v2-text-weak)]">{say("reconnecting")}</p>
          </Show>
          <Show when={props.phase === "unreachable"}>
            <p class="spinner mx-auto h-5 w-5" />
            <p class="mt-3 text-sm">{say("unreachable", { server: props.serverUrl })}</p>
          </Show>
          <Show when={props.phase === "refused"}>
            <p class="text-sm">{say("refused", { status: props.status ?? "?" })}</p>
          </Show>
          <Show when={props.phase === "password"}>
            <form
              class="text-left"
              onSubmit={(event) => {
                event.preventDefault();
                props.onRetry();
              }}
            >
              <h2 class="text-center text-base font-semibold">{say("passwordTitle")}</h2>
              <p class="mt-2 text-center text-sm text-[var(--v2-text-weak)]">{say("passwordBody")}</p>
              <input
                ref={password}
                type="password"
                class="mt-4 w-full rounded-lg border border-[var(--v2-border)] bg-transparent px-3 py-2 text-sm outline-none"
                autocomplete="off"
              />
              <button type="submit" class="btn btn-primary mt-3 w-full">
                {say("connect")}
              </button>
            </form>
          </Show>
        </div>
      </div>
    </Portal>
  );
};

const MessageView: Component<{ message: Message; locale: Locale; expanded: boolean; onToggle: () => void }> = (props) => {
  const userText = () => props.message.parts.map((part) => part.text ?? "").join("\n");
  return (
    <Show
      when={props.message.role === "user"}
      fallback={
        <div class="flex flex-col gap-3" data-mock-message={props.message.id}>
          <div class="flex items-center gap-2 text-xs text-[var(--v2-text-weak)]">
            <span class="logo-mark" data-mock-asset="logo" aria-hidden="true" />
            <span>build</span>
            <Show when={props.message.error}>
              <span class="text-red-500">{props.message.error?.name}</span>
            </Show>
          </div>
          <For each={props.message.parts}>
            {(part) => <PartView part={part} locale={props.locale} expanded={props.expanded} onToggle={props.onToggle} />}
          </For>
        </div>
      }
    >
      <div class="flex justify-end" data-mock-message={props.message.id}>
        <div class="max-w-[80%] whitespace-pre-wrap rounded-2xl bg-[var(--v2-accent-soft)] px-4 py-2 text-sm">{userText()}</div>
      </div>
    </Show>
  );
};

const PartView: Component<{ part: Part; locale: Locale; expanded: boolean; onToggle: () => void }> = (props) => {
  const say = (key: TextKey, values: Record<string, string | number> = {}) => text(props.locale, key, values);
  return (
    <Show
      when={props.part.type === "text"}
      fallback={
        <Show
          when={props.part.type === "reasoning"}
          fallback={<ToolRow part={props.part} locale={props.locale} expanded={props.expanded} onToggle={props.onToggle} />}
        >
          <details class="reasoning">
            <summary class="cursor-pointer text-xs text-[var(--v2-text-weak)]">{say("thinking")}</summary>
            <p class="mt-1 text-sm leading-6 text-[var(--v2-text-weak)]">{props.part.text}</p>
          </details>
        </Show>
      }
    >
      <div class="text-sm leading-7" innerHTML={inline(props.part.text ?? "")} />
    </Show>
  );
};

const ToolRow: Component<{ part: Part; locale: Locale; expanded: boolean; onToggle: () => void }> = (props) => {
  const say = (key: TextKey, values: Record<string, string | number> = {}) => text(props.locale, key, values);
  const status = () => props.part.state?.status ?? "pending";
  const title = () => props.part.state?.title ?? props.part.tool ?? "tool";
  const output = () => props.part.state?.output;
  return (
    <div class="rounded-lg border border-[var(--v2-border)] bg-[var(--v2-background-bg-layer-01)] text-sm" data-mock-tool={status()}>
      <button type="button" class="flex w-full items-center gap-2 px-3 py-2 text-left" onClick={props.onToggle}>
        <span class="font-mono text-xs">{props.part.tool}</span>
        <span class="truncate font-mono text-xs text-[var(--v2-text-weak)]">{title()}</span>
        <span class="ml-auto shrink-0 text-xs text-[var(--v2-text-weak)]">
          <Show
            when={status() === "pending"}
            fallback={
              <Show
                when={status() === "running"}
                fallback={
                  <Show when={status() === "error"} fallback={props.expanded ? say("hideOutput") : say("showOutput")}>
                    {say("rejected")}
                  </Show>
                }
              >
                {say("running")}…
              </Show>
            }
          >
            {say("waitingPermission")}…
          </Show>
        </span>
      </button>
      <Show when={props.expanded && output()}>
        <pre class="max-h-64 overflow-auto border-t border-[var(--v2-border)] px-3 py-2 font-mono text-xs">{output()}</pre>
      </Show>
    </div>
  );
};
