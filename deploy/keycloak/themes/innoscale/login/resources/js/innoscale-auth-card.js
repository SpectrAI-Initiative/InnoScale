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
  const header = document.getElementById("kc-header");
  if (header) {
    const intro = document.createElement("section");
    intro.className = "innoscale-auth-intro";
    const title = document.createElement("h2");
    title.append("不止给答案，", document.createElement("br"), "更给出清晰的科学推理。");
    const summary = document.createElement("p");
    summary.textContent = "每个问题都有可追溯的推理链：证据从哪来、结论如何成立、下一步怎么验证。";
    const list = document.createElement("ul");
    for (const item of [
      "连续检索、阅读与验证，把问题推进到结论。",
      "长程记忆保留研究方向，跨会话不必重复交代。",
      "具有强大主动思考能力，在遇到瓶颈时推你一把。",
    ]) {
      const li = document.createElement("li");
      li.textContent = item;
      list.append(li);
    }
    intro.append(title, summary, list);
    header.append(intro);
    header.classList.add("innoscale-has-intro");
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

  const title = document.getElementById("kc-page-title");
  const subtitle = document.querySelector("#kc-form-login")
    ? "使用机构邮箱和密码，直接进入你的工作空间"
    : document.querySelector("#kc-register-form") ? "输入邮箱，验证后完成注册" : "";
  if (title && subtitle) {
    const description = document.createElement("p");
    description.className = "innoscale-auth-subtitle";
    description.textContent = subtitle;
    title.after(description);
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
