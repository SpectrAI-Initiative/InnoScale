import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";

const THEME_LOGIN_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../../deploy/keycloak/themes/innoscale/login",
);
const THEME_SCRIPT = readFileSync(path.join(THEME_LOGIN_DIR, "resources/js/innoscale-auth.js"), "utf8");

function readThemeFile(relativePath: string): string {
  return readFileSync(path.join(THEME_LOGIN_DIR, relativePath), "utf8");
}

function runAuthThemeScript(html: string, url = "http://127.0.0.1:3000/auth/realms/innoscale/login-actions/authenticate") {
  document.documentElement.lang = "zh-CN";
  document.documentElement.className = "";
  document.body.innerHTML = html;

  const parsed = new URL(url);
  const replace = vi.fn();
  const mockLocation = {
    href: parsed.href,
    origin: parsed.origin,
    pathname: parsed.pathname,
    search: parsed.search,
    hash: parsed.hash,
    replace,
  };
  const mockWindow: Record<string, unknown> = { location: mockLocation };
  mockWindow.self = mockWindow;
  mockWindow.top = mockWindow;

  const domReadyListeners: Array<() => void> = [];
  const docProxy = new Proxy(document, {
    get(target, prop) {
      if (prop === "addEventListener") {
        return (
          type: string,
          listener: EventListenerOrEventListenerObject,
          options?: boolean | AddEventListenerOptions,
        ) => {
          if (type === "DOMContentLoaded" && typeof listener === "function") {
            domReadyListeners.push(() => listener(new Event("DOMContentLoaded")));
            return;
          }
          target.addEventListener(type, listener, options);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  vm.runInNewContext(THEME_SCRIPT, {
    window: mockWindow,
    document: docProxy,
    location: mockLocation,
    sessionStorage: window.sessionStorage,
    HTMLInputElement: window.HTMLInputElement,
    HTMLAnchorElement: window.HTMLAnchorElement,
    URL,
    URLSearchParams,
    Date,
    Number,
    String,
    Array,
    Object,
    Boolean,
    setTimeout: vi.fn(),
    setInterval: vi.fn(),
  });

  for (const listener of domReadyListeners) {
    listener();
  }

  return { replace };
}

function entryHtml({ username = "", alertText = "", registerUrl = "/auth/realms/innoscale/login-actions/registration?client_id=innoscale-daily" } = {}) {
  const alertHtml = alertText
    ? `<div class="pf-v5-c-alert"><div class="pf-v5-c-alert__title">${alertText}</div></div>`
    : "";
  return `
    <div id="keycloak-bg">
      <div class="pf-v5-c-login__container">
        <header id="kc-header"><span id="kc-header-wrapper">登录 InnoScale</span></header>
        <main class="pf-v5-c-login__main">
          <div class="pf-v5-c-login__main-header"><h1 id="kc-page-title">进入工作区</h1></div>
          <div class="pf-v5-c-login__main-body">
            ${alertHtml}
            <form id="kc-form-login" action="/auth/realms/innoscale/login-actions/authenticate" method="post">
              <div class="pf-v5-c-form-control"><input id="username" name="username" value="${username}" /></div>
              <input id="kc-login" type="submit" value="继续" />
            </form>
            <a id="is-login-url" href="/auth/realms/innoscale/login-actions/authenticate?client_id=innoscale-daily" hidden aria-hidden="true" tabindex="-1"></a>
            <div id="kc-registration-container">
              <div id="kc-registration">
                <span>首次使用或未完成注册？ <a id="is-register-url" href="${registerUrl}">创建账号</a></span>
              </div>
            </div>
          </div>
        </main>
      </div>
    </div>
  `;
}

function errorPageHtml(errorMessage: string) {
  return `
    <div id="keycloak-bg">
      <div class="pf-v5-c-login__container">
        <header id="kc-header"><span id="kc-header-wrapper">登录 InnoScale</span></header>
        <main class="pf-v5-c-login__main">
          <div class="pf-v5-c-login__main-header"><h1 id="kc-page-title">抱歉…</h1></div>
          <div class="pf-v5-c-login__main-body">
            <div id="kc-error-message"><p class="instruction">${errorMessage}</p></div>
          </div>
        </main>
      </div>
    </div>
  `;
}

afterEach(() => {
  sessionStorage.clear();
  document.body.innerHTML = "";
  document.documentElement.className = "";
  vi.restoreAllMocks();
});

describe("Keycloak innoscale login theme static integrity", () => {
  it("parses theme.properties with real newlines and points to existing assets", () => {
    const raw = readThemeFile("theme.properties");
    expect(raw).not.toContain("\\n");

    const props = Object.fromEntries(
      raw
        .trim()
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => {
          const idx = line.indexOf("=");
          return [line.slice(0, idx), line.slice(idx + 1)];
        }),
    );

    expect(props.parent).toBe("keycloak.v2");
    expect(props.styles).toBe("css/innoscale-auth.css");
    expect(props.darkMode).toBe("false");
    expect(props.scripts).toBe("js/innoscale-auth.js");
    expect(existsSync(path.join(THEME_LOGIN_DIR, "resources", props.styles))).toBe(true);
    expect(existsSync(path.join(THEME_LOGIN_DIR, "resources", props.scripts))).toBe(true);
  });

  it.each(["login-username.ftl", "login.ftl"])(
    "%s renders visible #is-register-url in info section and keeps #is-login-url",
    (templateName) => {
      const ftl = readThemeFile(templateName);
      const registerTagMatch = ftl.match(/<a\b[^>]*id="is-register-url"[^>]*>/);
      expect(registerTagMatch).not.toBeNull();
      expect(registerTagMatch![0]).not.toMatch(/\b(hidden|aria-hidden|tabindex)\b/);

      expect(ftl).toContain('id="is-login-url"');
      expect(ftl).not.toMatch(/@layout\.registrationLayout\b[^>]*displayInfo=false/);
      expect(ftl).toContain('${msg("innoscaleEntryRegisterHint")}');

      const openIfs = ftl.match(/<#if\b/g)?.length ?? 0;
      const closeIfs = ftl.match(/<\/#if>/g)?.length ?? 0;
      expect(openIfs).toBe(closeIfs);
    },
  );

  it("defines innoscaleEntryRegisterHint and doRegister in both zh_CN and en message bundles", () => {
    for (const bundle of ["messages/messages_zh_CN.properties", "messages/messages_en.properties"]) {
      const content = readThemeFile(bundle);
      expect(content).toMatch(/^innoscaleEntryRegisterHint=.+/m);
      expect(content).toMatch(/^doRegister=.+/m);
    }
  });
});

describe("Keycloak innoscale-auth.js entry and credential recovery flows", () => {
  it("appends is_email when clicking #is-register-url and saves context on form submit", () => {
    runAuthThemeScript(entryHtml({ username: "Alice@Example.com" }));

    const registerLink = document.getElementById("is-register-url") as HTMLAnchorElement;
    registerLink.addEventListener("click", (event) => event.preventDefault());
    registerLink.click();
    expect(new URL(registerLink.href).searchParams.get("is_email")).toBe("Alice@Example.com");

    const loginForm = document.getElementById("kc-form-login") as HTMLFormElement;
    loginForm.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));

    expect(sessionStorage.getItem("is:identifier")).toBe("Alice@Example.com");
    expect(sessionStorage.getItem("is:register-url")).toBe(
      "/auth/realms/innoscale/login-actions/registration?client_id=innoscale-daily",
    );
    expect(sessionStorage.getItem("is:login-url")).toBe(
      "/auth/realms/innoscale/login-actions/authenticate?client_id=innoscale-daily",
    );
    expect(Number(sessionStorage.getItem("is:entry-submit-at"))).toBeGreaterThan(0);
  });

  it("redirects inline unknown-account and credential-setup errors when email is valid", () => {
    const unknown = runAuthThemeScript(
      entryHtml({ username: "newuser@example.com", alertText: "邮箱或密码不正确，请重试。" }),
    );
    expect(unknown.replace).toHaveBeenCalledWith(
      "http://127.0.0.1:3000/auth/realms/innoscale/login-actions/registration?client_id=innoscale-daily&is_email=newuser%40example.com",
    );

    const credSetup = runAuthThemeScript(
      entryHtml({ username: "pending@example.com", alertText: "很抱歉，无法登录，需要设置凭证。" }),
    );
    expect(credSetup.replace).toHaveBeenCalledWith(
      "http://127.0.0.1:3000/auth/realms/innoscale/login-actions/registration?client_id=innoscale-daily&is_email=pending%40example.com",
    );
  });

  it("does not auto-redirect on broken flow when username is empty", () => {
    const { replace } = runAuthThemeScript(
      entryHtml({ username: "", alertText: "邮箱或密码不正确，请重试。" }),
    );
    expect(replace).not.toHaveBeenCalled();
  });

  it("performs one-shot auto-resume on error.ftl when credential setup fails right after entry submit", () => {
    sessionStorage.setItem("is:identifier", "pending@example.com");
    sessionStorage.setItem(
      "is:register-url",
      "/auth/realms/innoscale/login-actions/registration?client_id=innoscale-daily",
    );
    sessionStorage.setItem("is:entry-submit-at", String(Date.now()));

    const { replace } = runAuthThemeScript(
      errorPageHtml("很抱歉，无法登录，需要设置凭证。"),
      "http://127.0.0.1:3000/auth/realms/innoscale/login-actions/authenticate",
    );

    expect(replace).toHaveBeenCalledTimes(1);
    expect(replace).toHaveBeenCalledWith(
      "http://127.0.0.1:3000/auth/realms/innoscale/login-actions/registration?client_id=innoscale-daily&is_email=pending%40example.com",
    );
    expect(sessionStorage.getItem("is:entry-submit-at")).toBeNull();
  });

  it("renders visible recovery links on error.ftl without redirecting when session marker is missing or stale", () => {
    const { replace } = runAuthThemeScript(
      errorPageHtml("Cannot login, credential setup required."),
      "http://127.0.0.1:3000/auth/realms/innoscale/login-actions/authenticate",
    );

    expect(replace).not.toHaveBeenCalled();
    const actions = document.querySelector(".is-recovery-actions");
    expect(actions).not.toBeNull();

    const primary = actions?.querySelector("a.is-recovery-primary") as HTMLAnchorElement | null;
    const secondary = actions?.querySelector("a.is-recovery-secondary") as HTMLAnchorElement | null;
    expect(primary?.textContent).toBe("前往注册 / 设置密码");
    expect(primary?.getAttribute("href")).toBe("/register");
    expect(secondary?.textContent).toBe("返回登录");
    expect(secondary?.getAttribute("href")).toBe("/login");
  });

  it("rejects cross-origin register and login URLs from sessionStorage on error.ftl", () => {
    sessionStorage.setItem("is:identifier", "victim@example.com");
    sessionStorage.setItem("is:register-url", "https://evil.example/phish");
    sessionStorage.setItem("is:login-url", "https://evil.example/fake-login");
    sessionStorage.setItem("is:entry-submit-at", String(Date.now()));

    const { replace } = runAuthThemeScript(
      errorPageHtml("很抱歉，无法登录，需要设置凭证。"),
      "http://127.0.0.1:3000/auth/realms/innoscale/login-actions/authenticate",
    );

    expect(replace).not.toHaveBeenCalled();
    const primary = document.querySelector("a.is-recovery-primary") as HTMLAnchorElement | null;
    const secondary = document.querySelector("a.is-recovery-secondary") as HTMLAnchorElement | null;
    expect(primary?.getAttribute("href")).toBe("/register");
    expect(secondary?.getAttribute("href")).toBe("/login");
  });

  it("prefills #email and #username from is_email on the registration form", () => {
    runAuthThemeScript(
      `
        <form id="kc-register-form" action="/auth/realms/innoscale/login-actions/registration" method="post">
          <input id="email" name="email" value="" />
          <input id="username" name="username" value="" />
        </form>
      `,
      "http://127.0.0.1:3000/auth/realms/innoscale/login-actions/registration?is_email=user%40example.com",
    );

    expect((document.getElementById("email") as HTMLInputElement).value).toBe("user@example.com");
    expect((document.getElementById("username") as HTMLInputElement).value).toBe("user@example.com");
  });

  it("auto-confirms Keycloak logout when state=innoscale-signed-out (cross-origin pre)", () => {
    const requestSubmit = vi.fn();
    const proto = HTMLFormElement.prototype as HTMLFormElement & { requestSubmit: (submitter?: HTMLElement) => void };
    const original = proto.requestSubmit;
    proto.requestSubmit = requestSubmit as typeof proto.requestSubmit;
    try {
      runAuthThemeScript(
        `
          <form id="kc-logout-confirm">
            <input id="kc-logout" type="submit" value="Logout" />
          </form>
        `,
        "https://innoscale.cn/auth/realms/innoscale/protocol/openid-connect/logout?client_id=innoscale-prod&state=innoscale-signed-out&post_logout_redirect_uri=https%3A%2F%2Fpre.innoscale.cn%2Flogin",
      );
      expect(document.documentElement.classList.contains("innoscale-signing-out")).toBe(true);
      expect(requestSubmit).toHaveBeenCalled();
    } finally {
      proto.requestSubmit = original;
    }
  });
});
