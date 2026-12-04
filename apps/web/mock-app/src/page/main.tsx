/**
 * Page build: a same-origin page the shell loads in an iframe. It reads its
 * session, product session, gateway, theme and language from the URL and keeps
 * receiving changes from the shell over postMessage.
 */
import { render } from "solid-js/web";
import { createStore } from "solid-js/store";
import { StandInApp, PIN_ID, VERSION } from "../app";
import { APP_SOURCE, parseShellMessage, type Locale, type Theme } from "../bridge";
import "../styles.css";

const params = new URLSearchParams(window.location.search);

function parseTheme(value: string | null): Theme {
  return value === "light" || value === "dark" || value === "system" ? value : "system";
}

function parseLocale(value: string | null): Locale {
  return value === "zh" ? "zh" : "en";
}

const [state, setState] = createStore({
  serverUrl: params.get("server") || "/api/opencode",
  sessionId: params.get("session") || "",
  productSessionId: params.get("productSession") || "",
  theme: parseTheme(params.get("theme")),
  locale: parseLocale(params.get("locale")),
});

window.addEventListener("message", (event: MessageEvent<unknown>) => {
  // Only the shell that embedded this page, and only on this origin, may change what it shows.
  if (event.source !== window.parent || event.origin !== window.location.origin) return;
  const message = parseShellMessage(event.data);
  if (!message) return;
  if (message.type === "theme") setState("theme", message.theme);
  else if (message.type === "locale") setState("locale", message.locale);
  else {
    setState("sessionId", message.sessionId);
    if (message.productSessionId) setState("productSessionId", message.productSessionId);
  }
});

const root = document.getElementById("root");
if (root) {
  render(
    () => (
      <div class="h-dvh">
        <StandInApp
          serverUrl={state.serverUrl}
          sessionId={state.sessionId}
          productSessionId={state.productSessionId}
          theme={state.theme}
          locale={state.locale}
        />
      </div>
    ),
    root,
  );
}

// Tells the shell which build loaded, so it can compare the pin with the runtime's (gate I3).
if (window.parent !== window) {
  window.parent.postMessage({ source: APP_SOURCE, type: "hello", pinId: PIN_ID, version: VERSION }, window.location.origin);
}
