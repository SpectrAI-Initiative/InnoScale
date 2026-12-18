<#assign resetSent = message?has_content && (message.summary == msg("emailSentMessage") || message.summary == msg("resetPasswordMessage") || message.summary == msg("emailSent"))>
<#if resetSent>
    <#include "reset-email-sent.ftl">
<#else>
<#import "template.ftl" as layout>
<#import "field.ftl" as field>
<#import "social-providers.ftl" as identityProviders>
<#import "passkeys.ftl" as passkeys>
<#-- 第二步：已识别账号，只问密码。账号由脚本或 login.username 回填。 -->
<@layout.registrationLayout displayMessage=!messagesPerField.existsError('password') displayInfo=false; section>
<!-- template: login-password.ftl -->

    <#if section = "header">
        ${msg("innoscaleWelcomeTitle")}
    <#elseif section = "form">
        <div class="is-who" id="is-who" hidden>
            <span class="is-who-ico">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
                    <rect x="2.5" y="5" width="19" height="14" rx="2.5"/><path d="m3.5 7.5 8.5 6 8.5-6"/>
                </svg>
            </span>
            <b id="is-who-value"><#if login.username?has_content>${login.username}</#if></b>
            <a href="${url.loginRestartFlowUrl}" data-edit-email>${msg("innoscaleEditEmail")}</a>
        </div>

        <div id="kc-form">
          <div id="kc-form-wrapper">
            <form id="kc-form-login" class="${properties.kcFormClass!}" onsubmit="login.disabled = true; return true;" action="${url.loginAction}" method="post">
                <@field.password name="password" label=msg("password") forgotPassword=realm.resetPasswordAllowed autofocus=true autocomplete="current-password" />

                <div class="pf-v5-c-form__group pf-m-action">
                    <div id="kc-form-buttons" class="pf-v5-c-form__actions">
                        <input type="submit"
                               class="${properties.kcButtonClass!} ${properties.kcButtonPrimaryClass!} ${properties.kcButtonBlockClass!}"
                               name="login" id="kc-login" value="${msg("doLogIn")}" />
                    </div>
                </div>
            </form>
          </div>
        </div>

        <#if social.providers?? && social.providers?has_content>
            <div class="is-divider" role="separator"><span>${msg("or")}</span></div>
            <div class="is-social">
                <@identityProviders.show social=social/>
            </div>
        </#if>

        <p class="is-terms">继续即表示你同意 <a href="/terms" target="_blank" rel="noopener">服务条款</a> 与 <a href="/privacy" target="_blank" rel="noopener">隐私政策</a></p>

        <@passkeys.conditionalUIData />
    <#elseif section = "socialProviders" >
        <#-- 已在表单区渲染 -->
    <#elseif section = "info" >
    </#if>

</@layout.registrationLayout>

</#if>
