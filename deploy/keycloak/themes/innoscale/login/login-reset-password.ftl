<#import "template.ftl" as layout>
<#import "field.ftl" as field>
<#import "buttons.ftl" as buttons>
<#assign staleResetConfirmation = message?has_content && (message.summary == msg("resetPasswordMessage") || message.summary == msg("emailSent"))>
<@layout.registrationLayout displayInfo=true displayMessage=!staleResetConfirmation && !messagesPerField.existsError('username'); section>
    <#if section = "header">
        ${msg("emailForgotTitle")}
    <#elseif section = "form">
        <p class="innoscale-auth-subtitle">
            <#if realm.duplicateEmailsAllowed>
                ${msg("emailInstructionUsername")}
            <#else>
                ${msg("emailInstruction")}
            </#if>
        </p>
        <form id="kc-reset-password-form" class="${properties.kcFormClass!}" action="${url.loginAction}" method="post">
            <#assign label>
                <#if !realm.loginWithEmailAllowed>${msg("username")}<#elseif !realm.registrationEmailAsUsername>${msg("usernameOrEmail")}<#else>${msg("email")}</#if>
            </#assign>
            <@field.input name="username" label=label value=auth.attemptedUsername!'' autofocus=true />

            <@buttons.actionGroup>
              <@buttons.button id="kc-form-buttons" label="doSubmit"/>
            </@buttons.actionGroup>

        </form>
    <#elseif section = "info" >
        <div id="kc-form-options">
            <a href="${url.loginUrl}">${msg("backToLogin")}</a>
        </div>
    </#if>
</@layout.registrationLayout>