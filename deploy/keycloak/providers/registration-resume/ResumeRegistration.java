package cn.innoscale.oneid;

import java.util.List;
import java.util.Locale;
import org.keycloak.authentication.AuthenticationFlowError;
import org.keycloak.authentication.AuthenticationFlowException;
import org.keycloak.authentication.FormContext;
import org.keycloak.authentication.ValidationContext;
import org.keycloak.authentication.forms.RegistrationUserCreation;
import org.keycloak.events.Details;
import org.keycloak.events.Errors;
import org.keycloak.events.EventType;
import org.keycloak.models.UserModel;
import org.keycloak.models.utils.FormMessage;
import org.keycloak.protocol.oidc.OIDCLoginProtocol;
import org.keycloak.services.messages.Messages;
import static org.keycloak.services.managers.AuthenticationManager.NEW_USER_REGISTERED;

/** Reuse a pending, credential-free local identity in the native verify-email flow. */
public final class ResumeRegistration extends RegistrationUserCreation {
    private static final String PENDING_USER = ResumeRegistration.class.getName();

    @Override
    public String getId() { return "innoscale-resume-registration"; }

    @Override
    public String getDisplayType() { return "InnoScale email-first registration"; }

    @Override
    public void validate(ValidationContext context) {
        var data = context.getHttpRequest().getDecodedFormParameters();
        context.getAuthenticationSession().removeAuthNote(PENDING_USER);

        if (!context.getRealm().isVerifyEmail() || !context.getRealm().isRegistrationEmailAsUsername()
                || context.getUser() != null || data.containsKey("password") || data.containsKey("password-confirm")) {
            super.validate(context);
            return;
        }

        var email = data.getFirst(UserModel.EMAIL);
        if (email == null || email.length() > 320) {
            super.validate(context);
            return;
        }
        var user = context.getSession().users().getUserByEmail(context.getRealm(), email.trim().toLowerCase(Locale.ROOT));
        if (!canResume(context, user)) {
            super.validate(context);
            return;
        }

        var key = "innoscale-registration-resend:" + context.getRealm().getId() + ":" + user.getId();
        if (!context.getSession().singleUseObjects().putIfAbsent(key, 60)) {
            context.validationError(data, List.of(new FormMessage(UserModel.EMAIL, "innoscaleRegistrationCooldown")));
            return;
        }
        context.getAuthenticationSession().setAuthNote(PENDING_USER, user.getId());
        context.success();
    }

    @Override
    public void success(FormContext context) {
        var auth = context.getAuthenticationSession();
        var id = auth.getAuthNote(PENDING_USER);
        if (id == null) {
            super.success(context);
            return;
        }
        auth.removeAuthNote(PENDING_USER);
        var user = context.getSession().users().getUserById(context.getRealm(), id);
        if (!canResume(context, user) || context.getUser() != null) {
            throw new AuthenticationFlowException(AuthenticationFlowError.GENERIC_AUTHENTICATION_ERROR,
                    Errors.INVALID_REGISTRATION, Messages.EXPIRED_ACTION);
        }

        // A verified account that never finished password setup has no
        // VERIFY_EMAIL queued, and Keycloak's Verify Email action short-circuits
        // for verified users. Clear the flag so this resumption still mails an
        // ownership link: without it, knowing an address would be enough to set a
        // password. Clicking the link restores the flag and continues to
        // UPDATE_PASSWORD.
        if (user.isEmailVerified()) user.setEmailVerified(false);

        // The native Verify Email action guards this session even if a different
        // session verifies the same account concurrently.
        auth.setAuthNote(NEW_USER_REGISTERED, "true");
        auth.addRequiredAction(UserModel.RequiredAction.VERIFY_EMAIL);
        auth.addRequiredAction(UserModel.RequiredAction.UPDATE_PASSWORD);
        auth.setClientNote(OIDCLoginProtocol.LOGIN_HINT_PARAM, user.getEmail());
        context.setUser(user);
        context.getEvent().user(user).detail(Details.REGISTER_METHOD, "form").success();
        context.newEvent().event(EventType.LOGIN).client(auth.getClient().getClientId())
                .detail(Details.REDIRECT_URI, auth.getRedirectUri());
    }

    private static boolean canResume(FormContext context, UserModel user) {
        if (user == null || !user.isEnabled() || user.getFederationLink() != null
                || user.getServiceAccountClientLink() != null) {
            return false;
        }
        if (user.getEmail() == null || !user.getUsername().equalsIgnoreCase(user.getEmail())) return false;
        if (user.credentialManager().getStoredCredentialsStream().findAny().isPresent()) return false;
        if (context.getSession().users().getFederatedIdentitiesStream(context.getRealm(), user).findAny().isPresent()) {
            return false;
        }
        if (user.getRequiredActionsStream().noneMatch(UserModel.RequiredAction.UPDATE_PASSWORD.name()::equals)) {
            return false;
        }
        boolean owesVerification = user.getRequiredActionsStream()
                .anyMatch(UserModel.RequiredAction.VERIFY_EMAIL.name()::equals);
        // Unverified signup keeps both actions; a verified signup that never set a
        // password only owes UPDATE_PASSWORD and is resumed by the same mail proof.
        return user.isEmailVerified() != owesVerification;
    }
}
