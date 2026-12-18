package cn.innoscale.oneid;

import org.keycloak.authentication.AuthenticationFlowContext;
import org.keycloak.authentication.Authenticator;
import org.keycloak.authentication.authenticators.browser.PasswordForm;
import org.keycloak.authentication.authenticators.browser.PasswordFormFactory;
import org.keycloak.models.KeycloakSession;
import org.keycloak.models.RealmModel;
import org.keycloak.models.UserModel;
import org.keycloak.models.utils.FormMessage;
import org.keycloak.protocol.oidc.OIDCLoginProtocol;

/**
 * Continue interrupted email signups without falling back to password recovery.
 *
 * <p>Nothing here grants a credential. A credential-free account that owes its
 * first password is always forked back into the registration flow so Keycloak
 * sends a fresh ownership email; only the link in that mail reaches
 * UPDATE_PASSWORD. Typing an address into the sign-in box is never proof of
 * owning it, so an already-verified account that never finished password setup
 * goes through the same proof as an unverified one.
 */
public final class PendingRegistrationPasswordForm extends PasswordFormFactory {
    @Override public String getId() { return "innoscale-email-password-form"; }
    @Override public String getDisplayType() { return "InnoScale password or pending email registration"; }
    @Override public Authenticator create(KeycloakSession session) { return new EmailPasswordForm(session); }

    private static final class EmailPasswordForm extends PasswordForm {
        private EmailPasswordForm(KeycloakSession session) { super(session); }

        @Override
        public boolean configuredFor(KeycloakSession session, RealmModel realm, UserModel user) {
            // Pending signups are handled here. All other users retain Keycloak's
            // native credential checks and errors.
            return canResume(session, realm, user) || super.configuredFor(session, realm, user);
        }

        @Override
        public void authenticate(AuthenticationFlowContext context) {
            var auth = context.getAuthenticationSession();
            String verified = auth.getAuthNote(ContinueRegistration.NOTE);
            auth.removeAuthNote(ContinueRegistration.NOTE);
            if (verified != null && verified.equals(context.getUser().getId())) {
                context.success();
                return;
            }
            if (canResume(context.getSession(), context.getRealm(), context.getUser())) {
                context.getAuthenticationSession().setClientNote(
                        OIDCLoginProtocol.LOGIN_HINT_PARAM, context.getUser().getEmail());
                // Fork clears the identified user: no login success, session, or
                // token is issued until native registration verifies ownership.
                context.forkWithErrorMessage(new FormMessage("innoscalePendingEmailRegistration"));
                return;
            }
            super.authenticate(context);
        }
    }

    /**
     * Credential-free local signup that still owes its first password, whether or
     * not the address was verified earlier in the same signup.
     */
    private static boolean canResume(KeycloakSession session, RealmModel realm, UserModel user) {
        if (!realm.isVerifyEmail() || !realm.isRegistrationEmailAsUsername() || !realm.isRegistrationAllowed()) {
            return false;
        }
        if (user == null || !user.isEnabled() || user.getEmail() == null) return false;
        if (!user.getUsername().equalsIgnoreCase(user.getEmail())) return false;
        if (user.getFederationLink() != null || user.getServiceAccountClientLink() != null) return false;
        if (user.credentialManager().getStoredCredentialsStream().findAny().isPresent()) return false;
        if (session.users().getFederatedIdentitiesStream(realm, user).findAny().isPresent()) return false;
        if (user.getRequiredActionsStream().noneMatch(UserModel.RequiredAction.UPDATE_PASSWORD.name()::equals)) {
            return false;
        }

        boolean owesVerification = user.getRequiredActionsStream()
                .anyMatch(UserModel.RequiredAction.VERIFY_EMAIL.name()::equals);
        // Unverified signup: both actions are still queued.
        if (!user.isEmailVerified()) return owesVerification;
        // Verified, but the password step was never finished. No verification action
        // is queued any more, so ownership must be re-proven by mail; the resume SPI
        // re-queues VERIFY_EMAIL and clears the verified flag before sending.
        return !owesVerification;
    }
}
