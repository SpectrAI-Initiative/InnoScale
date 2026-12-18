<#import "template.ftl" as layout>
<#import "buttons.ftl" as buttons>
<#assign duplicateNotice = message?has_content && message.summary == msg("verifyEmailMessage")>
<@layout.registrationLayout displayInfo=false displayMessage=!duplicateNotice; section>
    <#if section = "header">
        ${msg("emailVerifyTitle")}
    <#elseif section = "form">
        <div class="is-mail-sent" id="is-registration-email-sent">
            <p class="instruction">${msg("innoscaleVerifySent")}</p>
            <p class="instruction">${msg("innoscaleVerifyNext")}</p>
            <#if isAppInitiatedAction??>
                <form id="kc-verify-email-form" action="${url.loginAction}" method="post">
                    <@buttons.button id="kc-resend" label="emailVerifyResend" type="secondary"/>
                </form>
            <#else>
                <p class="is-mail-action"><a id="kc-resend" href="${url.loginAction}">${msg("emailVerifyResend")}</a></p>
            </#if>
            <div class="is-mail-back"><a class="is-back-login" href="${url.loginRestartFlowUrl}" data-edit-email>${msg("backToLogin")}</a></div>
        </div>
    </#if>
</@layout.registrationLayout>
