<#import "template.ftl" as layout>
<#import "field.ftl" as field>
<@layout.registrationLayout displayMessage=messagesPerField.exists('global') displayInfo=false; section>
    <#if section = "header">
        ${msg("registerTitle")}
    <#elseif section = "form">
        <form id="kc-register-form" class="${properties.kcFormClass!}" action="${url.registrationAction}" method="post">
            <div class="is-email-field">
                <@field.input name="email" label=msg("email") value=register.formData.email!'' error=messagesPerField.getFirstError('email') autocomplete="email" />
            </div>
            <div class="pf-v5-c-form__group pf-m-action">
                <div class="pf-v5-c-form__actions">
                    <input id="kc-register" type="submit" class="${properties.kcButtonClass!} ${properties.kcButtonPrimaryClass!} ${properties.kcButtonBlockClass!}" value="${msg('doRegister')}" />
                </div>
            </div>
        </form>
    </#if>
</@layout.registrationLayout>
