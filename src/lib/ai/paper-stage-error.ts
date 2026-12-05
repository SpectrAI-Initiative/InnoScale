import { APICallError } from "@ai-sdk/provider";
import { RetryError } from "ai";

export function paperStageFailure(error: unknown): { message: string; retry: boolean; code: string } {
  if (RetryError.isInstance(error)) return paperStageFailure(error.lastError);
  if (error instanceof Error && error.name === "TimeoutError") {
    return { message: "模型响应超时，请稍后重试。", retry: false, code: "timeout" };
  }
  if (APICallError.isInstance(error)) {
    if (error.statusCode === 401 || error.statusCode === 403) {
      return { message: "模型访问失败，请联系管理员检查模型配置。", retry: false, code: `provider-${error.statusCode}` };
    }
    if (error.statusCode === 429) {
      return { message: "模型请求过多，请稍后重试。", retry: false, code: `provider-${error.statusCode}` };
    }
    return { message: "模型服务未能完成当前阶段。", retry: error.isRetryable, code: `provider-${error.statusCode ?? "network"}` };
  }
  if (error instanceof Error && /(?:too|trivially) short/.test(error.message)) {
    return { message: "模型没有返回完整正文，请重试。", retry: false, code: "empty-reply" };
  }
  if (error instanceof Error && /omitted usage|Missing billing user/.test(error.message)) {
    return { message: "模型用量未能确认，本次未扣费。", retry: false, code: "usage-unavailable" };
  }
  return { message: "当前阶段未能生成有效结果，请重试。", retry: false, code: "unknown" };
}
