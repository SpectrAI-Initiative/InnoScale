<#import "template.ftl" as layout>
<#import "field.ftl" as field>
<#import "buttons.ftl" as buttons>
<@layout.registrationLayout displayInfo=false displayMessage=!messagesPerField.existsError('username'); section>
    <#if section = "header">
        ${msg("emailForgotTitle")}
    <#elseif section = "form">
        <p class="innoscale-auth-subtitle">${msg("emailInstruction")}</p>
        <form id="kc-reset-password-form" class="${properties.kcFormClass!}" action="${url.loginAction}" method="post">
            <div class="is-email-field">
                <@field.input name="username" label=msg("email") value=auth.attemptedUsername!'' error=messagesPerField.getFirstError('username') autocomplete="email" />
            </div>
            <@buttons.actionGroup>
                <@buttons.button id="kc-reset-submit" label="innoscaleSendResetEmail"/>
            </@buttons.actionGroup>
            <p class="is-back-login-row"><a class="is-back-login" href="${url.loginRestartFlowUrl}" data-back-login>${msg("backToLogin")}</a></p>
        </form>
    </#if>
</@layout.registrationLayout>
