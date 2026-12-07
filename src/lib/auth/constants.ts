export const AUTH_SESSION_COOKIE = "INNOSCALE_session";
export const AUTH_SESSION_EXPIRES_COOKIE = "INNOSCALE_session_expires";
export const AUTH_SESSION_SIGNATURE_COOKIE = "INNOSCALE_session_sig";

export const AUTH_SESSION_DAYS = 30;
export const AUTH_SESSION_REFRESH_DAYS = 7;

export const AUTH_PUBLIC_PATHS = new Set([
  "/",
  "/login",
  "/register",
]);

export const AUTH_PUBLIC_API_PREFIXES = [
  "/api/auth",
  "/api/health",
  "/api/bot/feishu",
  "/api/bot/wechat",
  // 本地预览的模型中继由服务端 fetch 调用，不携带浏览器会话；
  // 路由内部再用 remoteAgentConfigured() 守卫，生产环境不可用。
  "/api/llm-relay",
];
