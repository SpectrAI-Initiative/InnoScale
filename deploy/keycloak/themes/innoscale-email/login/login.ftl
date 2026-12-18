<#assign resetSent = message?has_content && (message.summary == msg("emailSentMessage") || message.summary == msg("resetPasswordMessage") || message.summary == msg("emailSent"))>
<#if resetSent>
    <#include "reset-email-sent.ftl">
<#else>
<#import "template.ftl" as layout>
<#import "field.ftl" as field>
<#import "buttons.ftl" as buttons>
<#import "social-providers.ftl" as identityProviders>
<#import "passkeys.ftl" as passkeys>
<#assign resetEmailSent = message?has_content && message.type == "success" && message.summary == msg("emailSentMessage")>
<#if resetEmailSent>
    <@layout.registrationLayout displayInfo=true displayMessage=false; section>
        <#if section == "header">
            ${msg("innoscaleResetEmailTitle")}
        <#elseif section == "form">
            <p id="innoscale-reset-email-sent" class="instruction" role="status">${msg("innoscaleResetEmailInstruction")}</p>
        <#elseif section == "info">
            <a href="${url.loginUrl}">${msg("backToLogin")}</a>
        </#if>
    </@layout.registrationLayout>
<#else>
<#-- identifier-first：第一步只问「手机号或邮箱」，第二步（usernameHidden 有值）才出密码框 -->
<#assign identifierStep = !usernameHidden??>
<@layout.registrationLayout displayMessage=!messagesPerField.existsError('username','password') displayInfo=false; section>
<!-- template: login.ftl -->

    <#if section = "header">
        <#if identifierStep>${msg("innoscaleEntryTitle")}<#else>${msg("innoscaleWelcomeTitle")}</#if>
    <#elseif section = "form">
        <div id="kc-form">
          <div id="kc-form-wrapper">
            <#if realm.password>
                <form id="kc-form-login" class="${properties.kcFormClass!}" onsubmit="login.disabled = true; return true;" action="${url.loginAction}" method="post" novalidate="novalidate">
                    <#if identifierStep>
                        <@field.input name="username" label=msg("innoscaleIdentifier") error=messagesPerField.getFirstError('username','password')
                            autofocus=true autocomplete="${(enableWebAuthnConditionalUI?has_content)?then('username webauthn', 'username')}" value=login.username!'' />
                    <#else>
                        <@field.password name="password" label=msg("password") error="" forgotPassword=realm.resetPasswordAllowed autofocus=true autocomplete="current-password">
                            <#if realm.rememberMe>
                                <@field.checkbox name="rememberMe" label=msg("rememberMe") value=login.rememberMe?? />
                            </#if>
                        </@field.password>
                    </#if>

                    <input type="hidden" id="id-hidden-input" name="credentialId" <#if auth.selectedCredential?has_content>value="${auth.selectedCredential}"</#if>/>
                    <div class="pf-v5-c-form__group pf-m-action">
                        <div id="kc-form-buttons" class="pf-v5-c-form__actions">
                            <input type="submit"
                                   class="${properties.kcButtonClass!} ${properties.kcButtonPrimaryClass!} ${properties.kcButtonBlockClass!}"
                                   name="login" id="kc-login"
                                   value="<#if identifierStep>${msg("continue")}<#else>${msg("doLogIn")}</#if>" />
                        </div>
                    </div>
                </form>
            </#if>
            </div>
        </div>

        <#-- 社交登录：保持在表单列内，宽度与主按钮一致 -->
        <#if realm.password && social.providers?? && social.providers?has_content>
            <div class="is-divider" role="separator"><span>${msg("or")}</span></div>
            <div class="is-social">
                <@identityProviders.show social=social/>
            </div>
        </#if>

        <p class="is-terms">继续即表示你同意 <a href="/terms">服务条款</a> 与 <a href="/privacy">隐私政策</a></p>

        <@passkeys.conditionalUIData />

        <#-- 注册入口不展示，账号不存在时由脚本读取后自动跳转 -->
        <a id="is-login-url" href="${url.loginUrl}" hidden aria-hidden="true" tabindex="-1"></a>
        <#if realm.registrationAllowed && !registrationDisabled??>
            <a id="is-register-url" href="${url.registrationUrl}" hidden aria-hidden="true" tabindex="-1">${msg("doRegister")}</a>
        </#if>
    <#elseif section = "socialProviders" >
        <#-- 社交登录已在表单区渲染，这里留空避免重复 -->
    <#elseif section = "info" >
        <#-- 注册链接按设计稿隐藏，由脚本在识别到新账号时接管 -->
    </#if>

</@layout.registrationLayout>

</#if>

</#if>
