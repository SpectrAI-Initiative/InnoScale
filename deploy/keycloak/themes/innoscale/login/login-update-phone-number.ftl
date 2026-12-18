<#import "template.ftl" as layout>
<@layout.registrationLayout displayMessage=true; section>
<!-- template: login-update-phone-number.ftl -->
    <#if section = "header">
        ${msg("innoscaleBindPhoneTitle")}
    <#elseif section = "form">
        <p class="is-hint">${msg("innoscaleBindPhoneHint")}</p>
        <div id="kc-form">
          <div id="kc-form-wrapper">
            <form id="kc-phone-form" action="${url.loginAction}" method="post" novalidate="novalidate">
                <div class="${properties.kcFormGroupClass!}">
                    <div class="${properties.kcFormGroupLabelClass!}">
                        <label for="phoneNumber" class="${properties.kcFormLabelClass!}">
                            <span class="${properties.kcFormLabelTextClass!}">${msg("phoneNumber")}</span>
                            <span class="${properties.kcInputRequiredClass!}" aria-hidden="true">&#42;</span>
                        </label>
                    </div>
                    <div class="is-code-row">
                        <input id="phoneNumber" name="phoneNumber" type="tel" value="${phoneNumber!''}"
                               class="${properties.kcInputClass!}" autocomplete="tel" inputmode="tel"
                               <#if !phoneNumber??>autofocus</#if> />
                        <button type="button" id="is-send-code" class="is-code-btn">${msg("sendVerificationCode")}</button>
                    </div>
                </div>

                <div class="${properties.kcFormGroupClass!}">
                    <div class="${properties.kcFormGroupLabelClass!}">
                        <label for="code" class="${properties.kcFormLabelClass!}">
                            <span class="${properties.kcFormLabelTextClass!}">${msg("verificationCode")}</span>
                            <span class="${properties.kcInputRequiredClass!}" aria-hidden="true">&#42;</span>
                        </label>
                    </div>
                    <span class="${properties.kcInputClass!}">
                        <input id="code" name="code" type="text" inputmode="numeric" autocomplete="one-time-code"
                               <#if phoneNumber??>autofocus</#if> />
                    </span>
                </div>

                <div class="${properties.kcFormGroupClass!} pf-m-action">
                    <div id="kc-form-buttons" class="${properties.kcFormActionsClass!}">
                        <input type="submit" id="kc-login" name="save"
                               class="${properties.kcButtonClass!} ${properties.kcButtonPrimaryClass!} ${properties.kcButtonBlockClass!}"
                               value="${msg("doSubmit")}" />
                    </div>
                </div>
            </form>
          </div>
        </div>

        <script>
          (function () {
            var phone = document.getElementById('phoneNumber');
            var code = document.getElementById('code');
            var send = document.getElementById('is-send-code');
            var realmRoot = window.location.pathname.split('/login-actions/')[0];
            function normalize(value) { return (value || '').replace(/[^\d+]/g, '').replace(/^\+?86/, ''); }
            if (!send) return;
            var label = send.textContent, busy = false;
            send.addEventListener('click', function () {
              if (busy) return;
              var number = normalize(phone.value);
              if (!number || number.length < 6) { phone.focus(); return; }
              busy = true; send.textContent = '${msg("sendingCode")}';
              fetch(realmRoot + '/sms/verification-code?phoneNumber=' + encodeURIComponent(number), {
                headers: { Accept: 'application/json' }
              }).then(function (r) { if (!r.ok) throw new Error('send failed'); return r.json(); })
                .then(function (data) {
                  var left = (data && data.expires_in) || 60;
                  var timer = setInterval(function () {
                    left -= 1;
                    if (left <= 0) { clearInterval(timer); busy = false; send.textContent = label; }
                    else { send.textContent = left + 's'; }
                  }, 1000);
                  if (code) code.focus();
                }).catch(function () { busy = false; send.textContent = label; });
            });
          })();
        </script>
    </#if>
</@layout.registrationLayout>
