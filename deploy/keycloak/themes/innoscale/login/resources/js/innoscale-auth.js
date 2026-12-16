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

document.addEventListener("DOMContentLoaded", () => {
  const EYEBROW = { entry: "登录", password: "邮箱", register: "创建账号", reset: "重置密码" };
  const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  const CREDENTIAL_SETUP_RE = /需要设置凭证|credential\s+setup/i;

  const safeSameOriginUrl = (raw) => {
    if (!raw) return "";
    try {
      const parsed = new URL(raw, location.origin);
      if (parsed.origin !== location.origin) return "";
      return `${parsed.pathname}${parsed.search}${parsed.hash}`;
    } catch {
      return "";
    }
  };

  const buildRegisterUrl = (rawUrl, email) => {
    const safeUrl = safeSameOriginUrl(rawUrl);
    if (!safeUrl) return "";
    const trimmed = (email || "").trim();
    const url = new URL(safeUrl, location.origin);
    if (EMAIL_RE.test(trimmed)) url.searchParams.set("is_email", trimmed);
    return url.toString();
  };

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
      entry: "首次使用会自动引导注册；未完成注册也可点击下方「创建账号」。",
      password: "输入密码继续。",
      register: "输入邮箱，我们会发一封验证邮件；点开链接后设置密码。",
      reset: "",
    };
    if (copy[page]) {
      const description = document.createElement("p");
      description.className = "innoscale-auth-subtitle";
      description.textContent = copy[page];
      pageTitle.after(description);
    }
  }

  // 统一入口：识别图标 + 占位符
  if (isEntry && usernameField) {
    const control = usernameField.closest(".pf-v5-c-form-control");
    if (control) control.classList.add("is-with-icon");
    usernameField.placeholder = "邮箱";
  }

  // 密码步骤：显示已识别的账号，允许返回修改
  if (isPasswordStep) {
    const who = document.getElementById("is-who");
    const value = document.getElementById("is-who-value");
    if (who && value) {
      if (!value.textContent.trim()) {
        try { value.textContent = sessionStorage.getItem("is:identifier") || ""; } catch { /* ignore */ }
      }
      if (value.textContent.trim()) who.hidden = false;
    }
  }

  // 账号不存在或未设置凭证时自动进入注册：用户视角就是"继续 → 收到验证邮件"
  if (isEntry) {
    const registerLink = document.getElementById("is-register-url");
    const loginLink = document.getElementById("is-login-url");
    const registerUrl = safeSameOriginUrl(registerLink?.getAttribute("href") || "");
    const loginUrl = safeSameOriginUrl(loginLink?.getAttribute("href") || "");

    if (loginForm && usernameField) {
      loginForm.addEventListener("submit", () => {
        try {
          sessionStorage.setItem("is:identifier", usernameField.value.trim());
          sessionStorage.setItem("is:entry-submit-at", String(Date.now()));
          if (registerUrl) sessionStorage.setItem("is:register-url", registerUrl);
          if (loginUrl) sessionStorage.setItem("is:login-url", loginUrl);
        } catch { /* ignore */ }
      });
    }

    if (registerLink instanceof HTMLAnchorElement && registerUrl) {
      registerLink.addEventListener("click", () => {
        const currentEmail = (usernameField?.value || "").trim();
        if (!EMAIL_RE.test(currentEmail)) return;
        registerLink.href = buildRegisterUrl(registerUrl, currentEmail);
      });
    }

    // 生产不支持手机号登录；手机号 mock 仅本地/Daily 内测，线上直接走邮箱 Keycloak 流。
    const phoneMockEnabled = false;
    const MOCK_REGISTERED = "13800000000";
    const isPhone = (v) => /^1[3-9]\d{9}$/.test(v.replace(/[\s-]/g, ""));
    const fmtPhone = (v) => v.replace(/\D/g, "").replace(/^(\d{3})(\d{4})(\d{4})$/, "$1 $2 $3");

    const mockHost = document.querySelector(".pf-v5-c-login__main-body");
    const renderMock = (kind, phone) => {
      if (!phoneMockEnabled || !mockHost) return;
      const eyebrow = { code: "SMS", password: "PASSWORD", setpw: "CREATE PASSWORD" }[kind];
      const title = { code: "输入验证码", password: "欢迎回来", setpw: "设置密码" }[kind];
      const sub = {
        code: `验证码已发送至 +86 ${fmtPhone(phone)}。内测模拟：输入任意 6 位数字即可。`,
        password: "输入密码继续。内测模拟：任意 ≥8 位密码即可通过。",
        setpw: "设置后即可用密码登录。内测模拟：任意 ≥8 位密码即可。",
      }[kind];
      const btn = { code: "验证并继续", password: "登录", setpw: "完成注册" }[kind];

      mockHost.querySelectorAll(".is-mock").forEach((n) => n.remove());
      const wrap = document.createElement("div");
      wrap.className = "is-mock";
      wrap.append(
        Object.assign(document.createElement("p"), { className: "is-eyebrow", textContent: eyebrow }),
        Object.assign(document.createElement("h2"), {
          id: "kc-page-title", className: "innoscale-auth-title", textContent: title,
        }),
        Object.assign(document.createElement("p"), { className: "innoscale-auth-subtitle", textContent: sub }),
      );

      if (kind === "code") {
        const row = document.createElement("div");
        row.className = "is-code-row";
        const boxes = [];
        for (let i = 0; i < 6; i++) {
          const box = document.createElement("input");
          box.type = "text";
          box.inputMode = "numeric";
          box.maxLength = 1;
          box.autocomplete = "one-time-code";
          box.setAttribute("aria-label", `验证码第 ${i + 1} 位`);
          box.addEventListener("input", () => {
            box.value = box.value.replace(/\D/g, "").slice(-1);
            if (box.value && boxes[i + 1]) boxes[i + 1].focus();
          });
          box.addEventListener("keydown", (e) => {
            if (e.key === "Backspace" && !box.value && boxes[i - 1]) boxes[i - 1].focus();
            if (e.key === "Enter") verify.click();
          });
          boxes.push(box);
          row.append(box);
        }
        const verify = document.createElement("button");
        verify.type = "button";
        verify.className = "innoscale-auth-submit pf-v5-c-button pf-v5-c-button--primary";
        verify.textContent = btn;
        verify.addEventListener("click", () => {
          const code = boxes.map((b) => b.value).join("");
          if (code.length < 6) { paintError("请输入 6 位验证码。", row); return; }
          renderMock("setpw", phone);
        });
        const resend = document.createElement("div");
        resend.className = "is-resend";
        const link = document.createElement("button");
        link.type = "button";
        link.className = "is-resend-link";
        let left = 60;
        const paint = () => {
          link.disabled = left > 0;
          link.textContent = left > 0 ? `${left}s 后可重新发送` : "重新发送验证码";
        };
        link.addEventListener("click", () => { left = 60; paint(); });
        setInterval(() => { if (left > 0) { left -= 1; paint(); } }, 1000);
        paint();
        resend.append(link);
        wrap.append(row, verify, resend);
      } else {
        const field = document.createElement("input");
        field.type = "password";
        field.className = "is-mock-pw";
        field.placeholder = "密码";
        field.autocomplete = kind === "setpw" ? "new-password" : "current-password";
        const go = document.createElement("button");
        go.type = "button";
        go.className = "innoscale-auth-submit pf-v5-c-button pf-v5-c-button--primary";
        go.textContent = btn;
        go.addEventListener("click", () => {
          if (field.value.length < 8) { paintError("密码至少 8 位。", field); return; }
          finishMock();
        });
        field.addEventListener("keydown", (e) => { if (e.key === "Enter") go.click(); });
        wrap.append(field, go);
      }

      const back = document.createElement("a");
      back.className = "is-back";
      back.textContent = "← 修改号码";
      const loginUrlEl = document.getElementById("is-login-url");
      back.href = loginUrlEl?.getAttribute("href") || "#";
      wrap.append(back, Object.assign(document.createElement("p"), {
        className: "is-terms", textContent: "继续即表示你同意 服务条款 与 隐私政策",
      }));
      mockHost.append(wrap);
      mockHost.classList.add("is-mock-open");
      ["#kc-form", ".is-divider", ".is-social"].forEach((sel) => {
        document.querySelectorAll(sel).forEach((n) => { n.style.display = "none"; });
      });
      wrap.querySelector("input, button")?.focus();
    };
    const finishMock = () => {
      wrapLoading();
      setTimeout(() => { (window.top || window).location.href = "/"; }, 900);
    };
    const wrapLoading = () => {
      const m = mockHost.querySelector(".is-mock");
      if (!m) return;
      m.querySelectorAll("input, button, a").forEach((n) => { n.disabled = true; n.tabIndex = -1; });
      const done = Object.assign(document.createElement("p"), {
        className: "innoscale-auth-subtitle", textContent: "登录成功（内测模拟），正在进入工作区…",
      });
      m.querySelector(".is-resend")?.remove();
      m.append(done);
    };
    const paintError = (text, ref) => {
      document.querySelector(".is-mock-err")?.remove();
      const err = Object.assign(document.createElement("p"), {
        className: "is-mock-err", textContent: text,
      });
      ref?.after?.(err) || ref?.parentNode?.append?.(err);
    };

    if (phoneMockEnabled && loginForm && usernameField) {
      loginForm.addEventListener("submit", (event) => {
        const value = usernameField.value.trim();
        if (isPhone(value)) {
          event.preventDefault();
          const phone = value.replace(/[\s-]/g, "");
          renderMock(phone === MOCK_REGISTERED ? "password" : "code", phone);
        }
      }, true);
    }

    // 测试钩子：#mock=code|password|setpw&phone=139xxxxxxxx（仅 phoneMockEnabled）
    const hash = new URLSearchParams(location.hash.replace(/^#/, ""));
    const mockKind = hash.get("mock");
    if (phoneMockEnabled && mockKind && ["code", "password", "setpw"].includes(mockKind)) {
      renderMock(mockKind, hash.get("phone") || MOCK_REGISTERED);
    }

    const alertText = Array.from(document.querySelectorAll(".pf-v5-c-alert, .pf-v5-c-helper-text__item-text, #input-error"))
      .map((node) => node.textContent || "")
      .join(" ");
    const looksUnknown = /不正确|无效|不存在|Invalid|incorrect/i.test(alertText);
    const looksCredentialSetup = CREDENTIAL_SETUP_RE.test(alertText);
    const value = (usernameField?.value || "").trim();
    if ((looksUnknown || looksCredentialSetup) && EMAIL_RE.test(value) && registerUrl) {
      location.replace(buildRegisterUrl(registerUrl, value));
      return;
    }
  }

  // error.ftl 兜底：半注册/未设凭证账号触发 CREDENTIAL_SETUP_REQUIRED 时 Keycloak 会直接进入错误页
  if (!loginForm && !registerForm && !resetForm) {
    const errorText = Array.from(document.querySelectorAll("#kc-error-message, .pf-v5-c-alert, #kc-page-title"))
      .map((node) => node.textContent || "")
      .join(" ");
    if (CREDENTIAL_SETUP_RE.test(errorText)) {
      let savedEmail = "";
      let savedRegisterUrl = "";
      let savedLoginUrl = "";
      let submitAt = 0;
      try {
        savedEmail = (sessionStorage.getItem("is:identifier") || "").trim();
        savedRegisterUrl = safeSameOriginUrl(sessionStorage.getItem("is:register-url") || "");
        savedLoginUrl = safeSameOriginUrl(sessionStorage.getItem("is:login-url") || "");
        submitAt = Number(sessionStorage.getItem("is:entry-submit-at") || "0");
      } catch { /* ignore */ }

      const freshSubmit = submitAt > 0 && Date.now() - submitAt >= 0 && Date.now() - submitAt < 60_000;
      if (freshSubmit && EMAIL_RE.test(savedEmail) && savedRegisterUrl) {
        try { sessionStorage.removeItem("is:entry-submit-at"); } catch { /* ignore */ }
        location.replace(buildRegisterUrl(savedRegisterUrl, savedEmail));
        return;
      }

      const host = document.getElementById("kc-error-message") || document.querySelector(".pf-v5-c-login__main-body");
      if (host && !host.querySelector(".is-recovery-actions")) {
        const actions = document.createElement("div");
        actions.className = "is-recovery-actions";

        const note = document.createElement("p");
        note.className = "is-recovery-note";
        note.textContent = "该邮箱尚未完成注册或未设置登录密码，请前往注册页重新发送验证邮件并设置密码。";

        const primary = document.createElement("a");
        primary.className = "innoscale-auth-submit is-recovery-primary";
        primary.textContent = "前往注册 / 设置密码";
        primary.href = buildRegisterUrl(savedRegisterUrl, savedEmail) || "/register";

        const secondary = document.createElement("a");
        secondary.className = "is-recovery-secondary";
        secondary.textContent = "返回登录";
        secondary.href = savedLoginUrl || "/login";

        actions.append(note, primary, secondary);
        host.append(actions);
      }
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

  // 父主题的社交按钮文案是英文（Sign in with X）+ 英文分隔线，
  // 这里统一改写成中文短标签，双列按钮里才放得下。
  const PROVIDER_LABELS = { google: "Google", wechat: "微信", weixin: "微信", github: "GitHub" };
  const socialItems = document.querySelectorAll("#kc-social-providers li > a");
  for (const link of socialItems) {
    const label = link.querySelector("span");
    if (!label) continue;
    const raw = label.textContent.replace(/^\s*sign\s*in\s*with\s*/i, "").replace(/\s*账号\s*$/, "").trim();
    const key = (link.id || raw).toLowerCase();
    const text = Object.entries(PROVIDER_LABELS).find(([alias]) => key.includes(alias))?.[1] ?? raw;
    label.textContent = text;
    link.setAttribute("aria-label", `使用 ${text} 登录`);
  }

  // 微信渠道尚未开通：以禁用按钮占位，避免"看不到入口"或"点了报错"两种坏体验。
  const socialList = document.querySelector("#kc-social-providers ul");
  if (socialList && !document.getElementById("social-weixin") && !document.getElementById("social-wechat")) {
    const item = document.createElement("li");
    item.className = "is-social-disabled";
    const button = document.createElement("span");
    button.className = "is-social-btn";
    button.setAttribute("aria-disabled", "true");
    button.setAttribute("role", "button");
    button.innerHTML =
      '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">' +
      '<path d="M9.2 3C5.2 3 2 5.9 2 9.4c0 2 1.1 3.8 2.8 5l-.7 2.1 2.4-1.2c.8.2 1.7.4 2.7.4.3 0 .5 0 .8-.1-.2-.6-.3-1.2-.3-1.9 0-3.4 3.2-6.1 7.1-6.1.3 0 .5 0 .8.1C16.9 4.8 13.4 3 9.2 3Zm-2.5 3.4a.9.9 0 1 1 0 1.8.9.9 0 0 1 0-1.8Zm5 0a.9.9 0 1 1 0 1.8.9.9 0 0 1 0-1.8Z"/>' +
      '<path d="M22 13.6c0-2.9-2.8-5.2-6.2-5.2s-6.2 2.3-6.2 5.2 2.8 5.2 6.2 5.2c.8 0 1.5-.1 2.2-.3l2 1-.6-1.8c1.6-1 2.6-2.5 2.6-4.1Zm-8.2-1.2a.8.8 0 1 1 0 1.6.8.8 0 0 1 0-1.6Zm4.1 0a.8.8 0 1 1 0 1.6.8.8 0 0 1 0-1.6Z"/>' +
      '</svg><span>微信</span><span class="is-social-badge">内测</span>';
    button.title = "微信登录尚未开放，上线后可在这里扫码登录";
    item.append(button);
    socialList.append(item);
    if (socialList.children.length === 1) socialList.classList.add("is-social-solo");
  }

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
