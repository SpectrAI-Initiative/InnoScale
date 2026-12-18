<#assign resetSent = message?has_content && (message.summary == msg("emailSentMessage") || message.summary == msg("resetPasswordMessage") || message.summary == msg("emailSent"))>
<#if resetSent>
    <#include "reset-email-sent.ftl">
<#else>
<#import "template.ftl" as layout>
<#import "field.ftl" as field>
<#import "social-providers.ftl" as identityProviders>
<#import "passkeys.ftl" as passkeys>
<#-- 统一入口：手机号或邮箱 + 继续。首屏不出现密码框，也不出现「创建账号」。 -->
<@layout.registrationLayout displayMessage=!messagesPerField.existsError('username') displayInfo=false; section>
<!-- template: login-username.ftl -->

    <#if section = "header">
        ${msg("innoscaleEntryTitle")}
    <#elseif section = "form">
        <#assign pendingRegistration = message?has_content && message.summary == msg("innoscalePendingEmailRegistration")>
        <#if pendingRegistration || (realm.registrationAllowed && messagesPerField.existsError('username') && (messagesPerField.getFirstError('username') == msg("invalidUser") || messagesPerField.getFirstError('username') == msg("invalidUserMessage") || messagesPerField.getFirstError('username') == msg("invalidUsernameOrEmailMessage")) && (login.username!'')?contains('@'))>
            <span id="is-registration-transition" data-resume="${pendingRegistration?c}" hidden></span>
        </#if>
        <div id="kc-form">
          <div id="kc-form-wrapper">
            <#if realm.password>
                <form id="kc-form-login" class="${properties.kcFormClass!}" onsubmit="login.disabled = true; return true;" action="${url.loginAction}" method="post">
                    <@field.input name="username" label=msg("innoscaleIdentifier") error=messagesPerField.getFirstError('username')
                        value=login.username!'' autofocus=true autocomplete="username" />

                    <div class="pf-v5-c-form__group pf-m-action">
                        <div id="kc-form-buttons" class="pf-v5-c-form__actions">
                            <input type="submit"
                                   class="${properties.kcButtonClass!} ${properties.kcButtonPrimaryClass!} ${properties.kcButtonBlockClass!}"
                                   name="login" id="kc-login" value="${msg("continue")}" />
                        </div>
                    </div>
                </form>
            </#if>
          </div>
        </div>

        <#-- 社交区始终渲染：providers 为空时输出空列表，由脚本注入「微信（内测）」占位 -->
        <#if realm.password>
            <div class="is-divider" role="separator"><span>${msg("or")}</span></div>
            <div class="is-social">
                <#if social.providers?? && social.providers?has_content>
                    <@identityProviders.show social=social/>
                <#else>
                    <div id="kc-social-providers"><ul></ul></div>
                </#if>
            </div>
        </#if>

        <p class="is-terms">继续即表示你同意 <a href="/terms" target="_blank" rel="noopener">服务条款</a> 与 <a href="/privacy" target="_blank" rel="noopener">隐私政策</a></p>

        <@passkeys.conditionalUIData />

        <#-- 注册入口不展示，账号不存在时由脚本读取后自动跳转 -->
        <a id="is-login-url" href="${url.loginUrl}" hidden aria-hidden="true" tabindex="-1"></a>
        <#if realm.registrationAllowed && !registrationDisabled??>
            <a id="is-register-url" href="${url.registrationUrl}" hidden aria-hidden="true" tabindex="-1">${msg("doRegister")}</a>
        </#if>
    <#elseif section = "socialProviders" >
        <#-- 已在表单区渲染 -->
    <#elseif section = "info" >
        <#-- 设计稿不展示注册链接 -->
    </#if>

</@layout.registrationLayout>

</#if>
