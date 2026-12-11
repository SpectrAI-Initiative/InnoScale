/**
 * 额度不足时的统一提示文案。
 * 从 main 分支搬运；Vite 环境下用 import.meta.env（main 为 process.env.NEXT_PUBLIC_*）。
 */
export const CREDIT_LIMIT_MESSAGE = "Insufficient credits";
export const CREDIT_LIMIT_LABEL = "可用额度不足，请联系产品团队加额度。";

const env = (typeof import.meta !== "undefined" && import.meta.env) ? import.meta.env : undefined as Record<string, string | undefined> | undefined;
const supportEmail = (env?.VITE_SUPPORT_EMAIL || env?.NEXT_PUBLIC_SUPPORT_EMAIL || "support@innoscale.ai").trim();
export const CREDIT_SUPPORT_URL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(supportEmail)
  ? `mailto:${supportEmail}?subject=${encodeURIComponent("InnoScale 额度申请")}`
  : null;

export function readCreditLimitDetails(message?: string) {
  const match = /^Insufficient credits \(available=(\d+), required=(\d+)\)$/.exec(message ?? "");
  if (match) return { available: Number(match[1]), required: Number(match[2]) };
}

export function isCreditLimitMessage(message?: string) {
  return message === CREDIT_LIMIT_MESSAGE || message === "INSUFFICIENT_CREDITS" || readCreditLimitDetails(message) !== undefined;
}
