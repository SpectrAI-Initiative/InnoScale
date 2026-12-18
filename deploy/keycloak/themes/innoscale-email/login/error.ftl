<#import "template.ftl" as layout>
<#assign needsPassword = message?has_content && message.summary == msg("credentialSetupRequired")>
<@layout.registrationLayout displayMessage=false displayInfo=false; section>
    <#if section = "header">
        <#if needsPassword>${msg("updatePasswordTitle")}<#else>${msg("errorTitle")}</#if>
    <#elseif section = "form">
        <#if needsPassword>
            <p class="instruction">${msg("innoscaleResumePassword")}</p>
            <a id="is-resume-password" href="${url.loginResetCredentialsUrl}">${msg("innoscaleSendResetEmail")}</a>
        <#else>
            <div id="kc-error-message">
                <p class="instruction">${message.summary}</p>
                <div class="is-mail-back"><a class="is-return-login" href="${url.loginRestartFlowUrl}" data-edit-email>${msg("backToLogin")}</a></div>
            </div>
        </#if>
    </#if>
</@layout.registrationLayout>
