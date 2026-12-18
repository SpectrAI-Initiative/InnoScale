// The card is assembled by this file (brand column, eyebrow, title placement),
// so keep it invisible until the DOM pass below has finished. Without this the
// browser paints a half-built card for a frame — the "jump" seen when moving
// from the signup form to the confirmation screen.
document.documentElement.classList.add("is-booting");
setTimeout(() => document.documentElement.classList.remove("is-booting"), 2000);

// Confirm only logout that this app initiated through its successful logout API.
// Same-origin stacks (daily local) set sessionStorage before navigating here.
// Pre / parallel-pre authorize on innoscale.cn while the app origin is
// pre*.innoscale.cn — sessionStorage does not cross that boundary, so also
// accept state=innoscale-signed-out from keycloakLogoutUrl().
if (window.self === window.top && /\/protocol\/openid-connect\/logout$/.test(location.pathname)) {
  try {
    const key = "innoscale:oneid-logout";
    const age = Date.now() - Number(sessionStorage.getItem(key));
    sessionStorage.removeItem(key);
    const fromApp = new URLSearchParams(location.search).get("state") === "innoscale-signed-out";
    if (fromApp || (age >= 0 && age < 30_000)) {
      document.documentElement.classList.add("innoscale-signing-out");
      document.addEventListener("DOMContentLoaded", () => {
        const submit = document.querySelector("#kc-logout-confirm #kc-logout");
        if (submit instanceof HTMLInputElement && submit.form) submit.form.requestSubmit(submit);
        setTimeout(() => document.documentElement.classList.remove("innoscale-signing-out"), 1500);
      }, { once: true });
    }
  } catch { /* Native confirmation remains available. */ }
}
if (window.self !== window.top) {
  document.documentElement.classList.add("innoscale-embedded");
}

function boot() {
  try {
  // Skip painting the transient invalid-identifier page for a new email.
  const transition = document.getElementById("is-registration-transition");
  if (transition) {
    const email = document.querySelector('#kc-form-login input[name="username"]')?.value.trim() || (() => { try { return sessionStorage.getItem("is:identifier") || ""; } catch { return ""; } })();
    const registerUrl = document.getElementById("is-register-url")?.getAttribute("href");
    if (email && registerUrl) {
      try { sessionStorage.setItem("is:identifier", email); } catch { /* Optional storage. */ }
      const target = new URL(registerUrl, location.origin);
      target.searchParams.set("is_email", email);
      location.replace(target.href);
      return;
    }
    transition.remove();
  }
  const resumePassword = document.getElementById("is-resume-password");
  if (resumePassword) {
    // Native recovery verifies email ownership before creating a credential.
    location.replace(resumePassword.href);
    return;
  }

  const EYEBROW = { entry: "SIGN IN", password: "SIGN IN", register: "SIGN UP", reset: "RESET PASSWORD", setup: "SET PASSWORD" };

  // ------------------------------------------------------------ 左栏 --
  const header = document.getElementById("kc-header");
  if (header) {
    const intro = document.createElement("section");
    intro.className = "innoscale-auth-intro";

    const title = document.createElement("h2");
    title.append("不止给答案，", document.createElement("br"), "更给出清晰的科学推理。");

    const summary = document.createElement("p");
    summary.textContent = "每个问题都有可追溯的推理链：证据从哪来、结论如何成立、下一步怎么验证。";

    const list = document.createElement("ul");
    for (const text of [
      "连续检索、阅读与验证，把问题推进到结论。",
      "长程记忆保留研究方向，跨会话不必重复交代。",
      "具有强大主动思考能力，在遇到瓶颈时推你一把。",
    ]) {
      const li = document.createElement("li");
      const dot = document.createElement("span");
      dot.className = "is-dot";
      const label = document.createElement("span");
      label.textContent = text;
      li.append(dot, label);
      list.append(li);
    }

    intro.append(title, summary, list);
    header.append(intro);
    header.classList.add("innoscale-has-intro");

    if (!header.querySelector(".innoscale-auth-foot")) {
      const foot = document.createElement("div");
      foot.className = "innoscale-auth-foot";
      const copy = document.createElement("span");
      copy.textContent = "© 2026 InnoScale";
      const tagline = document.createElement("span");
      tagline.textContent = "科研智能体平台";
      foot.append(copy, tagline);
      header.append(foot);
    }

    const card = header.closest(".pf-v5-c-login__container");
    if (card && window.self === window.top) {
      const close = document.createElement("a");
      close.className = "innoscale-auth-close";
      close.href = "/";
      close.setAttribute("aria-label", document.documentElement.lang.startsWith("zh") ? "关闭" : "Close");
      close.textContent = "×";
      card.append(close);
    }
  }


  const pageTitle = document.getElementById("kc-page-title");
  const loginForm = document.getElementById("kc-form-login");
  const registerForm = document.getElementById("kc-register-form");
  const resetForm = document.getElementById("kc-reset-password-form");
  const setupForm = document.getElementById("kc-passwd-update-form");
  const username = loginForm?.querySelector('input[name="username"]');
  const isEntry = Boolean(username && username.type !== "hidden" && !loginForm.querySelector("#password"));
  const isPassword = Boolean(loginForm?.querySelector("#password") && !isEntry);
  const kind = isEntry ? "entry" : isPassword ? "password" : registerForm ? "register" : resetForm ? "reset" : setupForm ? "setup" : "";
  // Which screen the visitor came from, so "back to sign in" can return to the
  // password step instead of the identifier step. The gateway strips Referer, so
  // the step is remembered here instead of inferred from document.referrer.
  // is:prev survives a reload of the current screen, is:step does not.
  const readStep = (key) => { try { return sessionStorage.getItem(key) || ""; } catch { return ""; } };
  const writeStep = (key, value) => { try { sessionStorage.setItem(key, value); } catch { /* Optional storage. */ } };
  const currentStep = readStep("is:step");
  const previousStep = currentStep === (kind || "") ? readStep("is:prev") : currentStep;
  if (kind && kind !== currentStep) { writeStep("is:prev", currentStep); writeStep("is:step", kind); }
  const readEmail = () => { try { return sessionStorage.getItem("is:identifier") || ""; } catch { return ""; } };
  const saveEmail = (value) => { if (value) { try { sessionStorage.setItem("is:identifier", value.trim()); } catch { /* Storage may be disabled. */ } } };
  if (kind && pageTitle) {
    const eyebrow = document.createElement("p");
    eyebrow.className = "is-eyebrow";
    eyebrow.textContent = EYEBROW[kind];
    pageTitle.before(eyebrow);
    const descriptions = {
      entry: "首次使用会自动创建账号，不必单独注册。",
      password: "输入密码继续。",
      register: "验证手机号后，即可设置密码并创建你的工作空间。",
      setup: "设置一次密码，之后用它登录。",
    };
    if (descriptions[kind]) {
      const subtitle = document.createElement("p");
      subtitle.className = "innoscale-auth-subtitle";
      subtitle.textContent = descriptions[kind];
      pageTitle.after(subtitle);
    }
  }
  if (isEntry && username) {
    if (!username.value) username.value = readEmail();
    username.placeholder = "手机号或邮箱";
    username.closest(".pf-v5-c-form-control")?.classList.add("is-with-icon");
    loginForm.addEventListener("submit", () => saveEmail(username.value));
    const errors = Array.from(document.querySelectorAll(".pf-v5-c-alert, .pf-v5-c-helper-text__item-text, #input-error")).map((n) => n.textContent || "").join(" ");
    const registerUrl = document.getElementById("is-register-url")?.getAttribute("href");
    if (/不正确|无效|不存在|invalidUser|Invalid|incorrect/i.test(errors) && (/^(?:[+]?86)?1[3-9]\d{9}$/.test(username.value.replace(/[\s-]/g, "")) || username.value.includes("@")) && registerUrl) {
      saveEmail(username.value);
      const target = new URL(registerUrl, location.origin);
      if (target.origin !== location.origin) return;
      target.searchParams.set(username.value.includes("@") ? "is_email" : "is_phone", username.value.trim());
      location.replace(target.href);
      return;
    }
  }
  if (isPassword) {
    const who = document.getElementById("is-who");
    const value = document.getElementById("is-who-value");
    if (who && value) {
      if (!value.textContent.trim()) value.textContent = readEmail();
      if (value.textContent.trim()) { who.hidden = false; saveEmail(value.textContent); }
    }
  }
  const emailField = registerForm?.querySelector("#email") || resetForm?.querySelector("#username");
  if (emailField instanceof HTMLInputElement) {
    if (resetForm) {
      // The server renders this screen with the auth request's login_hint, which
      // can still name a different account than the one just signed in. Prefer the
      // identifier actually entered in this tab; never show a stale address.
      const typed = readEmail().trim();
      if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(typed)) emailField.value = typed;
    } else {
      const carried = new URLSearchParams(location.search).get("is_email") || (readEmail().includes("@") ? readEmail() : "");
      if (!emailField.value && carried) emailField.value = carried;
    }
    // The address stays editable in place, so no separate "edit" action is shown.
    emailField.closest("form")?.addEventListener("submit", () => saveEmail(emailField.value));
  }
  if (registerForm) {
    const phone = registerForm.querySelector("#phoneNumber");
    const hint = new URLSearchParams(location.search).get("is_phone");
    if (phone && !phone.value && hint) phone.value = hint.replace(/[\s-]/g, "").replace(/^[+]?86/, "");
    const first = registerForm.querySelector("#password");
    const repeat = registerForm.querySelector("#password-confirm");
    if (first && repeat) {
      repeat.closest(".pf-v5-c-form__group")?.classList.add("innoscale-confirmation-hidden");
      repeat.removeAttribute("required");
      const sync = () => { repeat.value = first.value; };
      first.addEventListener("input", sync);
      registerForm.addEventListener("submit", sync);
      registerForm.addEventListener("formdata", e => e.formData.set("password-confirm", first.value));
    }
  }
  for (const edit of document.querySelectorAll("[data-edit-email]")) {
    edit.addEventListener("click", () => {
      saveEmail(emailField?.value || username?.value || document.getElementById("is-who-value")?.textContent || readEmail());
    });
  }
  // "Back to sign in" returns to the password screen the reset request came from,
  // not to the identifier screen. Direct visits keep the restart-flow fallback.
  for (const back of document.querySelectorAll("[data-back-login]")) {
    if (previousStep !== "password") continue;
    back.addEventListener("click", (event) => {
      if (history.length > 1) {
        event.preventDefault();
        history.back();
      }
    });
  }
  const form = document.getElementById("kc-passwd-update-form");
  const password = form?.querySelector("#password-new");
  const confirmation = form?.querySelector("#password-confirm");
  if (password instanceof HTMLInputElement && confirmation instanceof HTMLInputElement) {
    const sync = () => { confirmation.value = password.value; };
    password.addEventListener("input", sync);
    form.addEventListener("submit", sync);
    form.addEventListener("formdata", (event) => event.formData.set("password-confirm", password.value));
  }
  const EYE_OPEN =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true">' +
    '<path d="M2.2 12S5.8 5.8 12 5.8 21.8 12 21.8 12 18.2 18.2 12 18.2 2.2 12 2.2 12Z"/>' +
    '<circle cx="12" cy="12" r="3.1"/></svg>';
  const EYE_OFF =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true">' +
    '<path d="M4 4.5 20 19.5"/>' +
    '<path d="M9.9 6.2A9.6 9.6 0 0 1 12 6c6.2 0 9.8 6 9.8 6a16 16 0 0 1-2.6 3.3"/>' +
    '<path d="M6.4 8.1A15.7 15.7 0 0 0 2.2 12s3.6 6 9.8 6a9.3 9.3 0 0 0 3.4-.6"/></svg>';
  for (const toggle of document.querySelectorAll("[data-password-toggle]")) {
    const input = document.getElementById(toggle.getAttribute("aria-controls") || "");
    if (!(input instanceof HTMLInputElement)) continue;
    const paint = (shown) => {
      toggle.innerHTML = `<span class="is-eye">${shown ? EYE_OFF : EYE_OPEN}</span>`;
      toggle.setAttribute("aria-label", shown ? "隐藏密码" : "显示密码");
    };
    paint(false);
    toggle.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      const shown = input.type === "password";
      input.type = shown ? "text" : "password";
      paint(shown);
      input.focus({ preventScroll: true });
    }, true);
  }
  } finally {
    // Reveal even when an early return handed off to a redirect; the failsafe
    // timer in the <head> must not be the only way back to a visible page.
    document.documentElement.classList.remove("is-booting");
  }
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", boot, { once: true });
} else {
  boot();
}
