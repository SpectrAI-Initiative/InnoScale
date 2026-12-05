// Confirm only logout that this app initiated through its successful logout API.
if (window.self === window.top && /\/protocol\/openid-connect\/logout$/.test(location.pathname)) {
  try {
    const key = "innoscale:oneid-logout";
    const age = Date.now() - Number(sessionStorage.getItem(key));
    sessionStorage.removeItem(key);
    if (age >= 0 && age < 30_000) {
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

document.addEventListener("DOMContentLoaded", () => {
  const EYEBROW = { entry: "Sign in", password: "Email", register: "Create account", reset: "Reset" };

  // ------------------------------------------------------------ 左栏 --
  const header = document.getElementById("kc-header");
  if (header) {
    const intro = document.createElement("section");
    intro.className = "innoscale-auth-intro";

    const title = document.createElement("h2");
    title.append("让实验", document.createElement("br"), "自己跑起来");

    const summary = document.createElement("p");
    summary.textContent = "文献、数据与自动化实验在同一个工作台里闭环，把重复劳动交给智能体。";

    const ICONS = {
      doc:
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' +
        '<path d="M7 3.5h7l4 4V20a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1Z"/><path d="M13.5 3.6V8h4.2"/>' +
        '<path d="M9 12.5h6M9 16h4"/></svg>',
      flask:
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' +
        '<path d="M9.5 3h5M10.5 3v5.4L5.9 17a2.4 2.4 0 0 0 2.1 3.6h8a2.4 2.4 0 0 0 2.1-3.6l-4.6-8.6V3"/>' +
        '<path d="M7.8 14h8.4"/></svg>',
      loop:
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' +
        '<path d="M4 9.5A5.5 5.5 0 0 1 9.5 4H16"/><path d="m13.2 1.6 3 2.4-3 2.4"/>' +
        '<path d="M20 14.5A5.5 5.5 0 0 1 14.5 20H8"/><path d="m10.8 22.4-3-2.4 3-2.4"/></svg>',
    };

    const list = document.createElement("ul");
    for (const [icon, text] of [
      ["doc", "文献解析与知识库沉淀"],
      ["flask", "自动合成、表征与配方迭代"],
      ["loop", "全链路可复现的实验记录"],
    ]) {
      const li = document.createElement("li");
      const dot = document.createElement("span");
      dot.className = "is-dot";
      dot.innerHTML = ICONS[icon];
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

  // ------------------------------------------------------------ 右栏 --
  const pageTitle = document.getElementById("kc-page-title");
  const loginForm = document.getElementById("kc-form-login");
  const registerForm = document.getElementById("kc-register-form");
  const resetForm = document.getElementById("kc-reset-password-form");

  const usernameField = loginForm?.querySelector('input[name="username"]');
  const usernameVisible = Boolean(usernameField && usernameField.type !== "hidden");
  const passwordField = loginForm?.querySelector("#password");
  const isEntry = Boolean(loginForm && usernameVisible && !passwordField);
  const isPasswordStep = Boolean(loginForm && !usernameVisible && passwordField);

  const page = isEntry ? "entry" : isPasswordStep ? "password" : registerForm ? "register" : resetForm ? "reset" : "";

  if (pageTitle && page) {
    const eyebrow = document.createElement("p");
    eyebrow.className = "is-eyebrow";
    eyebrow.textContent = EYEBROW[page];
    pageTitle.before(eyebrow);

    const copy = {
      // 手机号注册本版未上线：文案只保留邮箱；.is-hint 样式仍留在 CSS 里。
      entry: "使用邮箱继续。首次使用会引导你完成注册。",
      password: "输入密码继续。",
      register: "输入邮箱，我们会发一封验证邮件；点开链接后设置密码。",
      reset: "输入注册邮箱，我们会发送重置链接。",
    };
    const description = document.createElement("p");
    description.className = "innoscale-auth-subtitle";
    description.textContent = copy[page];
    pageTitle.after(description);
  }

  // 统一入口：识别图标 + 邮箱占位。手机号验证码 hint 本版不注入（样式组件 .is-hint 仍保留）。
  if (isEntry && usernameField) {
    const control = usernameField.closest(".pf-v5-c-form-control");
    if (control) control.classList.add("is-with-icon");
    usernameField.placeholder = "邮箱";
    for (const label of document.querySelectorAll('label[for="username"] .pf-v5-c-form__label-text, label[for="username"]')) {
      if (/手机号/.test(label.textContent || "")) label.textContent = "邮箱";
    }
  }

  // 密码步骤：显示已识别的邮箱，允许返回修改
  if (isPasswordStep && usernameField) {
    const body = document.querySelector(".pf-v5-c-login__main-body");
    if (body && !body.querySelector(".is-who")) {
      const who = document.createElement("div");
      who.className = "is-who";
      who.innerHTML =
        '<span class="is-who-ico"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">' +
        '<rect x="2.5" y="5" width="19" height="14" rx="2.5"/><path d="m3.5 7.5 8.5 6 8.5-6"/></svg></span>';
      const value = document.createElement("b");
      value.textContent = usernameField.value || "";
      const back = document.createElement("a");
      const loginUrl = document.getElementById("is-login-url");
      back.href = loginUrl ? loginUrl.getAttribute("href") : "#";
      back.textContent = "修改";
      who.append(value, back);
      body.prepend(who);
    }
  }

  // 账号不存在时自动进入注册：用户视角就是"继续 → 收到验证邮件"
  if (isEntry) {
    const alertText = Array.from(document.querySelectorAll(".pf-v5-c-alert, .pf-v5-c-helper-text__item-text, #input-error"))
      .map((node) => node.textContent || "")
      .join(" ");
    const looksUnknown = /不正确|无效|不存在|Invalid|incorrect/i.test(alertText);
    const value = (usernameField?.value || "").trim();
    const registerUrl = document.getElementById("is-register-url")?.getAttribute("href");
    if (looksUnknown && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) && registerUrl) {
      const url = new URL(registerUrl, location.origin);
      url.searchParams.set("is_email", value);
      location.replace(url.toString());
      return;
    }
  }

  // 注册页：接收入口页带过来的邮箱，省掉一次重复输入
  if (registerForm) {
    const email = new URLSearchParams(location.search).get("is_email");
    const emailField = registerForm.querySelector("#email");
    if (email && emailField instanceof HTMLInputElement && !emailField.value) {
      emailField.value = email;
      const usernameFieldReg = registerForm.querySelector("#username");
      if (usernameFieldReg instanceof HTMLInputElement && !usernameFieldReg.value) usernameFieldReg.value = email;
    }
  }

  // keycloak.v2 的「显示密码」按钮依赖 Font Awesome，而本主题没有加载图标字体，
  // 按钮会变成一个看不见的空白方块。这里换成内联 SVG，并接管点击行为。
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

  // Google / 微信本版未上线：不改写、不注入占位；组件样式由 CSS 隐藏。

  // 注册页只要一个密码框：隐藏「确认密码」，提交时自动同步，
  // 同时摘掉 required，否则隐藏的必填字段会挡住表单提交。
  const registerPassword = registerForm?.querySelector("#password");
  const registerConfirm = registerForm?.querySelector("#password-confirm");
  const registerConfirmGroup = registerConfirm?.closest(".pf-v5-c-form__group");
  if (registerPassword && registerConfirm && registerConfirmGroup) {
    registerConfirmGroup.classList.add("innoscale-confirmation-hidden");
    registerConfirm.removeAttribute("required");
    registerConfirm.tabIndex = -1;
    const sync = () => { registerConfirm.value = registerPassword.value; };
    registerPassword.addEventListener("input", sync);
    registerForm.addEventListener("formdata", (event) => {
      event.formData.set(registerConfirm.name, registerPassword.value);
    });
  }

  const form = document.getElementById("kc-passwd-update-form");
  const password = form?.querySelector("#password-new");
  const confirmation = form?.querySelector("#password-confirm");
  const confirmationGroup = confirmation?.closest(".pf-v5-c-form__group");
  if (!password || !confirmation || !confirmationGroup) return;

  // Keep the native Keycloak action and its password policy. A script-free
  // browser still gets Keycloak's two original, visible password fields.
  confirmationGroup.classList.add("innoscale-confirmation-hidden");
  confirmation.tabIndex = -1;
  form.addEventListener("formdata", (event) => {
    event.formData.set(confirmation.name, password.value);
  });
});
