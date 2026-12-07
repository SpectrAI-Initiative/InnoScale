import { InsufficientCreditsError } from "@/lib/runtime/billing-contract/types";
import { getConfiguredModelSelection } from "@/lib/ai/provider";
import { getSession, updateSession } from "./event-store";
import { ensureInterfaceShell, isInterfaceOnlySession } from "./interface-shell";
import {
  buildDeepResearchConfigForResolvedModel,
  hasDeepResearchModelConfigDrift,
} from "./model-overrides";
import type { DeepResearchSession } from "./types";

/**
 * Transport-free deep-research route helpers. The control plane (`apps/api`)
 * imports this module.
 */
export class DeepResearchApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "DeepResearchApiError";
  }
}

export type DeepResearchRouteParams = { params: Promise<{ id: string }> };

export function badRequest(message: string): never {
  throw new DeepResearchApiError(message, 400);
}

export function conflict(message: string): never {
  throw new DeepResearchApiError(message, 409);
}

export async function readSessionId(params: DeepResearchRouteParams["params"]): Promise<string> {
  return (await params).id;
}

export async function requireSession(sessionId: string): Promise<DeepResearchSession> {
  let session = await getSession(sessionId);
  if (!session) {
    throw new DeepResearchApiError("Session not found", 404);
  }

  if (session.config.interfaceOnly !== true) {
    const configuredModel = await getConfiguredModelSelection();
    const resolvedModel = {
      provider: configuredModel.providerId,
      modelId: configuredModel.modelId,
    };
    const nextConfig = buildDeepResearchConfigForResolvedModel(session.config, resolvedModel);
    const needsModelSync = hasDeepResearchModelConfigDrift(session.config, nextConfig);

    if (needsModelSync) {
      await updateSession(sessionId, {
        config: nextConfig,
      });
      session = await getSession(sessionId);
      if (!session) {
        throw new DeepResearchApiError("Session not found", 404);
      }
    }
  }

  return session;
}

/** Session is already authorized. Sync the model and refresh the interface shell. */
export async function prepareAccessibleSession(
  sessionId: string,
  options?: { ensureInterfaceShell?: boolean },
): Promise<DeepResearchSession> {
  const session = await requireSession(sessionId);
  if (options?.ensureInterfaceShell !== false && isInterfaceOnlySession(session)) {
    await ensureInterfaceShell(session);
  }
  return session;
}

export function parseRequiredString(value: unknown, message: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    badRequest(message);
  }
  return value.trim();
}

export function parseOptionalString(value: unknown, message: string): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== "string") {
    badRequest(message);
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : "";
}

export function parseNullableString(
  value: unknown,
  message: string,
): string | null | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === null) {
    return null;
  }
  return parseOptionalString(value, message);
}

export function parseOptionalRecord(
  value: unknown,
  message: string,
): Record<string, unknown> | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (!isRecord(value)) {
    badRequest(message);
  }
  return value;
}

export function parseOptionalStringArray(value: unknown, message: string): string[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    badRequest(message);
  }
  return value;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function deepResearchErrorPayload(
  error: unknown,
  fallbackMessage: string,
): { status: number; body: { error: string } } {
  if (error instanceof InsufficientCreditsError) {
    return { status: 402, body: { error: error.message } };
  }
  if (error instanceof DeepResearchApiError) {
    return { status: error.status, body: { error: error.message } };
  }
  const message = error instanceof Error ? error.message : fallbackMessage;
  return { status: 500, body: { error: message } };
}
