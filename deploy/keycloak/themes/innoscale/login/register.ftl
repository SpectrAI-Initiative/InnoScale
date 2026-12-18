<#import "template.ftl" as layout>
<#import "field.ftl" as field>
<@layout.registrationLayout displayMessage=false; section>
<!-- template: register.ftl -->
    <#if section = "header">
        ${msg("innoscaleRegisterTitle")}
    <#elseif section = "form">
        <div id="kc-form">
          <div id="kc-form-wrapper">
            <form id="kc-register-form" action="${url.registrationAction}" method="post" novalidate="novalidate">

                <#-- 手机号：唯一凭证。username 由脚本填成手机号（phoneNumberAsUsername=false）。 -->
                <div class="${properties.kcFormGroupClass!}">
                    <div class="${properties.kcFormGroupLabelClass!}">
                        <label for="phoneNumber" class="${properties.kcFormLabelClass!}">
                            <span class="${properties.kcFormLabelTextClass!}">${msg("phoneNumber")}</span>
                            <span class="${properties.kcInputRequiredClass!}" aria-hidden="true">&#42;</span>
                        </label>
                    </div>
                    <div class="is-code-row">
                        <input id="phoneNumber" name="phoneNumber" type="tel" value="${(register.formData.phoneNumber!'')}"
                               class="${properties.kcInputClass!}" autocomplete="tel" inputmode="tel" autofocus
                               aria-invalid="<#if messagesPerField.existsError('phoneNumber')>true</#if>" />
                        <button type="button" id="is-send-code" class="is-code-btn">${msg("sendVerificationCode")}</button>
                    </div>
                    <#if messagesPerField.existsError('phoneNumber')>
                        <span class="${properties.kcInputErrorMessageClass!}" aria-live="polite">${kcSanitize(messagesPerField.get('phoneNumber'))?no_esc}</span>
                    </#if>
                </div>

                <div class="${properties.kcFormGroupClass!}">
                    <div class="${properties.kcFormGroupLabelClass!}">
                        <label for="code" class="${properties.kcFormLabelClass!}">
                            <span class="${properties.kcFormLabelTextClass!}">${msg("verificationCode")}</span>
                            <span class="${properties.kcInputRequiredClass!}" aria-hidden="true">&#42;</span>
                        </label>
                    </div>
                    <span class="${properties.kcInputClass!} <#if messagesPerField.existsError('code')>${properties.kcError!}</#if>">
                        <input id="code" name="code" type="text" inputmode="numeric" autocomplete="one-time-code"
                               value="${(register.formData.code!'')}"
                               aria-invalid="<#if messagesPerField.existsError('code')>true</#if>" />
                    </span>
                    <#if messagesPerField.existsError('code')>
                        <span class="${properties.kcInputErrorMessageClass!}" aria-live="polite">${kcSanitize(messagesPerField.get('code'))?no_esc}</span>
                    </#if>
                </div>

                <@field.password name="password" label=msg("password") required=true autocomplete="new-password" />
                <@field.password name="password-confirm" label=msg("passwordConfirm") required=true autocomplete="new-password" />

                <@field.input name="email" label=msg("email") value="${(register.formData.email!'')}" autocomplete="email" />

                <#-- 用户名不可见：提交时用手机号填充，保证 username = 手机号 -->
                <input type="hidden" id="username" name="username" value="${(register.formData.username!'')}" />

                <div class="${properties.kcFormGroupClass!} pf-m-action">
                    <div id="kc-form-buttons" class="${properties.kcFormActionsClass!}">
                        <input type="submit" id="kc-register" name="register"
                               class="${properties.kcButtonClass!} ${properties.kcButtonPrimaryClass!} ${properties.kcButtonBlockClass!}"
                               value="${msg("doRegister")}" />
                    </div>
                </div>
            </form>
          </div>
        </div>

        <p class="is-terms">${msg("innoscaleRegisterTerms")}</p>
        <div class="is-back"><a href="${url.loginUrl}">${msg("backToLogin")}</a></div>

        <script>
          (function () {
            var form = document.getElementById('kc-register-form');
            var phone = document.getElementById('phoneNumber');
            var code = document.getElementById('code');
            var hidden = document.getElementById('username');
            var send = document.getElementById('is-send-code');
            // 页面在 /auth/realms/<realm>/login-actions/... 之下；短信接口在同一 realm 根下。
            var realmRoot = window.location.pathname.split('/login-actions/')[0];

            function normalize(value) {
              var digits = (value || '').replace(/[^\d+]/g, '');
              return digits.replace(/^\+?86/, '');
            }

            function submitGuard() {
              hidden.value = normalize(phone.value);
            }
            form.addEventListener('submit', submitGuard);
            if (phone) phone.addEventListener('blur', submitGuard);

            if (!send) return;
            var label = send.textContent;
            var busy = false;
            send.addEventListener('click', function () {
              if (busy) return;
              var number = normalize(phone.value);
              if (!number || number.length < 6) {
                phone.focus();
                return;
              }
              busy = true;
              send.textContent = '${msg("sendingCode")}';
              fetch(realmRoot + '/sms/registration-code?phoneNumber=' + encodeURIComponent(number), {
                headers: { Accept: 'application/json' }
              }).then(function (response) {
                if (!response.ok) throw new Error('send failed');
                return response.json();
              }).then(function (data) {
                var left = (data && data.expires_in) || 60;
                var timer = setInterval(function () {
                  left -= 1;
                  if (left <= 0) {
                    clearInterval(timer); busy = false; send.textContent = label;
                  } else {
                    send.textContent = left + 's';
                  }
                }, 1000);
                if (code) code.focus();
              }).catch(function () {
                busy = false; send.textContent = label;
              });
            });
          })();
        </script>
    </#if>
</@layout.registrationLayout>
