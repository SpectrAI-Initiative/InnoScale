export interface TelemetryBusinessContext {
  workspaceId: string;
  productSessionId: string;
  shellView: string;
  opencodeSessionId: string;
  runtimePin: string;
}

const state: TelemetryBusinessContext = {
  workspaceId: "",
  productSessionId: "",
  shellView: "",
  opencodeSessionId: "",
  runtimePin: "",
};

export function setTelemetryWorkspaceContext(patch: {
  workspaceId?: string;
  productSessionId?: string;
  shellView?: string;
}): void {
  if (patch.workspaceId !== undefined) state.workspaceId = patch.workspaceId;
  if (patch.productSessionId !== undefined) state.productSessionId = patch.productSessionId;
  if (patch.shellView !== undefined) state.shellView = patch.shellView;
}

export function clearTelemetryWorkspaceContext(): void {
  state.workspaceId = "";
  state.productSessionId = "";
  state.shellView = "";
}

export function setTelemetryRuntimeContext(patch: {
  opencodeSessionId?: string;
  runtimePin?: string;
}): void {
  if (patch.opencodeSessionId !== undefined) state.opencodeSessionId = patch.opencodeSessionId;
  if (patch.runtimePin !== undefined) state.runtimePin = patch.runtimePin;
}

export function clearTelemetryRuntimeContext(): void {
  state.opencodeSessionId = "";
  state.runtimePin = "";
}

export function getTelemetryContext(): Readonly<TelemetryBusinessContext> {
  return { ...state };
}

export function normalizeRoutePattern(pathname: string): string {
  if (pathname === "/" || pathname === "") return "/";
  if (pathname === "/login" || pathname === "/register" || pathname === "/enter" || pathname === "/admin/users") {
    return pathname;
  }
  if (/^\/workspace\/[^/]+\/?$/.test(pathname)) {
    return "/workspace/:workspaceId";
  }
  return "/other";
}
