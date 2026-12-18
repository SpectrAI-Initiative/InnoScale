<#import "template.ftl" as layout>
<#assign resetSent = message?has_content && (message.summary == msg("emailSentMessage") || message.summary == msg("resetPasswordMessage") || message.summary == msg("emailSent"))>
<@layout.registrationLayout displayMessage=false displayInfo=false; section>
    <#if section = "header">
        <#if resetSent>${msg("innoscaleResetEmailTitle")}<#elseif messageHeader??>${kcSanitize(msg("${messageHeader}"))?no_esc}<#else>${message.summary}</#if>
    <#elseif section = "form">
        <div id="kc-info-message" <#if resetSent>class="is-mail-sent"</#if>>
            <#if resetSent>
                <p class="instruction">${msg("innoscaleResetSent")}</p>
                <p class="instruction">${msg("innoscaleResetNext")}</p>
                <div class="is-mail-back"><a class="is-return-login" href="${url.loginRestartFlowUrl}" data-edit-email>${msg("backToLogin")}</a></div>
            <#else>
                <p class="instruction">${message.summary}<#if requiredActions??><#list requiredActions>: <b><#items as reqActionItem>${kcSanitize(msg("requiredAction.${reqActionItem}"))?no_esc}<#sep>, </#items></b></#list></#if></p>
                <#if !skipLink??>
                    <#if pageRedirectUri?has_content><p><a href="${pageRedirectUri}" target="_top">${msg("backToApplication")}</a></p>
                    <#elseif actionUri?has_content><p><a href="${actionUri}">${msg("proceedWithAction")}</a></p>
                    <#elseif (client.baseUrl)?has_content><p><a href="${client.baseUrl}" target="_top">${msg("backToApplication")}</a></p></#if>
                </#if>
            </#if>
        </div>
    </#if>
</@layout.registrationLayout>
