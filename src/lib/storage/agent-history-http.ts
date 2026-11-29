import { NextResponse } from "next/server";
import { jsonError, jsonException } from "@/lib/api-errors";
import { isAgentHistoryRequestError } from "./agent-history";

export function agentHistoryError(error: unknown, fallback: string): NextResponse {
  if (isAgentHistoryRequestError(error)) {
    return jsonError(error.message, 400);
  }
  if (error instanceof Error && error.message.includes("COS_BUCKET")) {
    return jsonError("Agent history storage is not configured", 503);
  }
  return jsonException(error, fallback);
}
