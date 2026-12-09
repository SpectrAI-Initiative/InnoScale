<#import "template.ftl" as layout>
<#import "field.ftl" as field>
<#import "social-providers.ftl" as identityProviders>
<#import "passkeys.ftl" as passkeys>
<#-- 统一入口：仅邮箱 + 继续。首屏不出现密码框。 -->
<@layout.registrationLayout displayMessage=!messagesPerField.existsError('username') displayInfo=realm.registrationAllowed && !registrationDisabled??; section>
<!-- template: login-username.ftl -->

    <#if section = "header">
        ${msg("innoscaleEntryTitle")}
    <#elseif section = "form">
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

        <#-- 保留当前登录流地址供脚本跳转或兜底返回 -->
        <a id="is-login-url" href="${url.loginUrl}" hidden aria-hidden="true" tabindex="-1"></a>
    <#elseif section = "socialProviders" >
        <#-- 已在表单区渲染 -->
    <#elseif section = "info" >
        <#if realm.registrationAllowed && !registrationDisabled??>
            <div id="kc-registration-container">
                <div id="kc-registration">
                    <span>${msg("innoscaleEntryRegisterHint")} <a id="is-register-url" href="${url.registrationUrl}">${msg("doRegister")}</a></span>
                </div>
            </div>
        </#if>
    </#if>

</@layout.registrationLayout>
