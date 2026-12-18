import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";

const THEME_LOGIN_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../../deploy/keycloak/themes/innoscale-email/login",
);
const THEME_SCRIPT = readFileSync(path.join(THEME_LOGIN_DIR, "resources/js/innoscale-email.js"), "utf8");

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
    expect(props.styles).toBe("css/innoscale-email.css");
    expect(props.darkMode).toBe("false");
    expect(props.scripts).toBe("js/innoscale-email.js");
    expect(existsSync(path.join(THEME_LOGIN_DIR, "resources", props.styles))).toBe(true);
    expect(existsSync(path.join(THEME_LOGIN_DIR, "resources", props.scripts))).toBe(true);
  });

  it("keeps registration conditional and email only", () => {
    const entry = readThemeFile("login-username.ftl");
    expect(entry).toContain("pendingRegistration");
    expect(entry).toMatch(/id="is-register-url"[^>]+hidden/);
    const register = readThemeFile("register.ftl");
    expect(register).toContain('name="email"');
    expect(register).not.toMatch(/name="(firstName|lastName|phoneNumber|password)"/);
  });

  it.each(["Alice@example.com", "", "invalid"])("routes only valid unknown emails to registration (%s)", (email) => {
    const { replace } = runAuthThemeScript(`
      <form id="kc-form-login"><input name="username" id="username" value="${email}"></form>
      <span id="input-error">Invalid</span><a id="is-register-url" href="/register" hidden></a>
    `);
    if (!email.includes("@")) {
      expect(replace).not.toHaveBeenCalled();
      return;
    }
    expect(new URL(replace.mock.calls[0][0]).searchParams.get("is_email")).toBe(email);
    expect(sessionStorage.getItem("is:identifier")).toBe(email);
  });

  it.each(["0", "1"])("prefills email and submits only pending registration (%s)", (resume) => {
    const submit = vi.spyOn(HTMLFormElement.prototype, "requestSubmit").mockImplementation(() => {});
    runAuthThemeScript('<form id="kc-register-form"><input id="email" name="email"></form>',
      "http://127.0.0.1:3000/register?is_email=a%40example.com&is_resume=" + resume);
    expect(document.querySelector<HTMLInputElement>("#email")?.value).toBe("a@example.com");
    expect(submit).toHaveBeenCalledTimes(Number(resume));
  });

  it("copies the single password to Keycloak confirmation on submit", () => {
    runAuthThemeScript('<form id="kc-passwd-update-form"><input id="password-new"><input id="password-confirm"></form>');
    document.querySelector<HTMLInputElement>("#password-new")!.value = "test-value";
    document.querySelector("form")!.dispatchEvent(new Event("submit"));
    expect(document.querySelector<HTMLInputElement>("#password-confirm")?.value).toBe("test-value");
  });

  it.each([true, false])("requires a fresh app logout marker even with signed-out state (%s)", (fresh) => {
    sessionStorage.setItem("innoscale:oneid-logout", String(Date.now() - (fresh ? 0 : 60000)));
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
      expect(document.documentElement.classList.contains("innoscale-signing-out")).toBe(fresh);
      expect(requestSubmit).toHaveBeenCalledTimes(fresh ? 1 : 0);
    } finally {
      proto.requestSubmit = original;
    }
  });
});
