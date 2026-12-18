<#import "template.ftl" as layout>
<@layout.registrationLayout displayMessage=false displayInfo=false; section>
    <#if section = "header">
        ${msg("innoscaleResetEmailTitle")}
    <#elseif section = "form">
        <div class="is-mail-sent" id="is-reset-email-sent">
            <p class="instruction">${msg("innoscaleResetSent")}</p>
            <p class="instruction">${msg("innoscaleResetNext")}</p>
            <div class="is-mail-back"><a class="is-return-login" href="${url.loginRestartFlowUrl}" data-edit-email>${msg("backToLogin")}</a></div>
        </div>
    </#if>
</@layout.registrationLayout>
