/**
 * Module build: mounted by the shell into `#opencode-slot` (same page as the
 * React app). Importing the stylesheet makes the build emit it as `embed.css`;
 * the shell injects that file from the manifest, so the module does not load
 * it itself.
 */
import { render } from "solid-js/web";
import { createStore } from "solid-js/store";
import { PIN_ID, VERSION, StandInApp } from "../app";
import type { OpenCodeAppDispose, OpenCodeAppProps } from "../contract";
import "../styles.css";

export const pinId = PIN_ID;
export const version = VERSION;

export function mount(slot: HTMLElement, props: OpenCodeAppProps): OpenCodeAppDispose {
  const [state, setState] = createStore({
    serverUrl: props.server.url,
    sessionId: props.sessionId,
    productSessionId: props.productSessionId,
    theme: props.theme ?? "system",
    locale: props.locale ?? "en",
  });
  const root = document.createElement("div");
  root.className = "h-full min-h-0";
  root.dataset.mockOcRoot = "";
  slot.appendChild(root);
  const disposeRender = render(
    () => (
      <StandInApp
        serverUrl={state.serverUrl}
        sessionId={state.sessionId}
        productSessionId={state.productSessionId}
        theme={state.theme}
        locale={state.locale}
      />
    ),
    root,
  );
  const dispose: OpenCodeAppDispose = () => {
    disposeRender();
    root.remove();
  };
  dispose.update = (next: OpenCodeAppProps) => {
    setState({
      serverUrl: next.server.url,
      sessionId: next.sessionId,
      productSessionId: next.productSessionId,
      theme: next.theme ?? "system",
      locale: next.locale ?? "en",
    });
  };
  return dispose;
}

export default { pinId, version, mount };
