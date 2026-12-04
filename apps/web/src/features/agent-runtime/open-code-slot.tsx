import { Component, useEffect, useRef, useState, type ErrorInfo, type ReactNode } from "react";
import { useTranslations } from "@/i18n";
import { iframeSource, type LoadedOpenCodeApp } from "./opencode/load-opencode-app";
import { installGatewayWatch, observeGatewayResources, type GatewaySignal } from "./gateway-watch";
import { OpenCodeAppError } from "./opencode/manifest";
import { parseAppMessage, SHELL_SOURCE, type AppLocale, type AppTheme } from "./opencode/bridge";
import { absoluteServerUrl, type OpenCodeServerConnection } from "./opencode/server-connection";
import type { OpenCodeAppDispose, OpenCodeAppProps } from "./opencode/types";
import { RuntimeStatePanel } from "./runtime-state-panel";

interface OpenCodeSlotProps {
  app: LoadedOpenCodeApp;
  /** The Agent Gateway's same-origin path for this session. The App receives it as an absolute URL. */
  serverUrl: string;
  /** opencodeSessionId from the control-plane session mapping. */
  sessionId: string;
  /** What the App names the product session by at the Gateway (`x-innoscale-session`). */
  productSessionId: string;
  runtimePin: string;
  /** The shell's light/dark setting and language; the App follows them. */
  theme: AppTheme;
  locale: AppLocale;
  /** What the App's own requests met at the Gateway. */
  onGatewaySignal: (signal: GatewaySignal) => void;
  /** The build an iframe App reports on load, for the pin check. */
  onAppPin: (pinId: string) => void;
}

interface MountErrorBoundaryProps {
  children: ReactNode;
  fallback: (error: Error) => ReactNode;
}

interface MountErrorBoundaryState {
  error: Error | null;
}

/** A failed `mount` must reach the user instead of blanking the whole workspace. */
class MountErrorBoundary extends Component<MountErrorBoundaryProps, MountErrorBoundaryState> {
  state: MountErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): MountErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("OpenCode App mount failed", error, info.componentStack);
  }

  render(): ReactNode {
    return this.state.error ? this.props.fallback(this.state.error) : this.props.children;
  }
}

function OpenCodeSlotMount({
  app,
  serverUrl,
  sessionId,
  productSessionId,
  runtimePin,
  theme,
  locale,
  onGatewaySignal,
  onAppPin,
}: OpenCodeSlotProps) {
  const slotRef = useRef<HTMLDivElement>(null);
  const disposeRef = useRef<OpenCodeAppDispose | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  // Read at mount time; later changes go through `update` / postMessage instead of a remount.
  const latest = useRef({ theme, locale });

  useEffect(() => {
    const slot = slotRef.current;
    if (!slot) return;
    // Upstream 2.1.4 reads the Gateway's base as an absolute URL (server-connection.ts).
    const server: OpenCodeServerConnection = { type: "http", url: absoluteServerUrl(serverUrl) };
    const props: OpenCodeAppProps = {
      server,
      sessionId,
      productSessionId,
      theme: latest.current.theme,
      locale: latest.current.locale,
    };
    let dispose: (() => void) | null = null;
    let stopWatch: (() => void) | null = null;
    if (app.format === "module") {
      // Before `mount`, so the App sees the watched functions from its first request.
      stopWatch = installGatewayWatch({ gatewayUrl: serverUrl, onSignal: onGatewaySignal });
      let handle: OpenCodeAppDispose;
      try {
        handle = app.app.mount(slot, props);
      } catch (error) {
        // An effect that throws has no cleanup left to run; without this the watch would stay and the next attempt stack another.
        stopWatch();
        stopWatch = null;
        throw error;
      }
      disposeRef.current = handle;
      dispose = handle;
    } else {
      // The fallback named in the design doc: a same-origin page, never the sandbox.
      const iframe = slot.ownerDocument.createElement("iframe");
      iframe.title = "OpenCode";
      iframe.src = iframeSource(app.src, {
        sessionId,
        productSessionId,
        server: server.url,
        theme: props.theme,
        locale: props.locale,
      });
      iframe.setAttribute("sandbox", "allow-scripts allow-same-origin allow-forms allow-popups allow-downloads");
      iframe.style.cssText = "display:block;width:100%;height:100%;border:0";
      iframeRef.current = iframe;
      const post = (message: Record<string, unknown>) =>
        iframe.contentWindow?.postMessage({ source: SHELL_SOURCE, ...message }, window.location.origin);
      const onLoad = () => {
        const target = iframe.contentWindow;
        if (!target) return;
        // Fires again if the page inside navigates; watch the new document only.
        stopWatch?.();
        stopWatch = observeGatewayResources({ gatewayUrl: serverUrl, target, onSignal: onGatewaySignal });
        post({ type: "theme", theme: latest.current.theme });
        post({ type: "locale", locale: latest.current.locale });
      };
      const onMessage = (event: MessageEvent<unknown>) => {
        if (event.source !== iframe.contentWindow) return;
        const message = parseAppMessage(event.data);
        if (message?.type === "hello") onAppPin(message.pinId);
      };
      iframe.addEventListener("load", onLoad);
      window.addEventListener("message", onMessage);
      slot.appendChild(iframe);
      dispose = () => {
        iframe.removeEventListener("load", onLoad);
        window.removeEventListener("message", onMessage);
        iframe.remove();
      };
    }
    return () => {
      // The App cleans up its own DOM and listeners; clearing afterwards keeps the slot empty either way.
      try { dispose?.(); } finally {
        stopWatch?.();
        slot.replaceChildren();
        disposeRef.current = null;
        iframeRef.current = null;
      }
    };
  }, [app, serverUrl, sessionId, productSessionId, onGatewaySignal, onAppPin]);

  useEffect(() => {
    latest.current = { theme, locale };
    if (app.format === "module") {
      const server: OpenCodeServerConnection = { type: "http", url: absoluteServerUrl(serverUrl) };
      disposeRef.current?.update?.({ server, sessionId, productSessionId, theme, locale });
      return;
    }
    const target = iframeRef.current?.contentWindow;
    target?.postMessage({ source: SHELL_SOURCE, type: "theme", theme }, window.location.origin);
    target?.postMessage({ source: SHELL_SOURCE, type: "locale", locale }, window.location.origin);
  }, [app.format, serverUrl, sessionId, productSessionId, theme, locale]);

  return (
    <div
      id="opencode-slot"
      ref={slotRef}
      className="min-h-0 flex-1"
      data-testid="opencode-slot"
      data-runtime-pin={runtimePin}
      data-app-pin={app.pinId}
      data-app-format={app.format}
    />
  );
}

/**
 * `#opencode-slot`: the only node the official App is mounted into.
 * React owns the container and renders nothing inside it; the App's `mount`
 * owns its children until the session changes or the view unmounts.
 */
export function OpenCodeSlot(props: OpenCodeSlotProps) {
  const [mountAttempt, setMountAttempt] = useState(0);
  const t = useTranslations("agentRuntime");

  return (
    <MountErrorBoundary
      key={mountAttempt}
      fallback={(error) => (
        <RuntimeStatePanel
          kind="error"
          title={t("appFailedTitle")}
          detail={error instanceof OpenCodeAppError ? `${error.code}: ${error.message}` : error.message}
          action={{ label: t("retry"), onClick: () => setMountAttempt((attempt) => attempt + 1) }}
        />
      )}
    >
      <OpenCodeSlotMount {...props} />
    </MountErrorBoundary>
  );
}
