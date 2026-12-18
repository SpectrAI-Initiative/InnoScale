package cn.innoscale.oneid;

import org.keycloak.authentication.AuthenticationFlowContext;
import org.keycloak.authentication.Authenticator;
import org.keycloak.authentication.authenticators.browser.UsernameForm;
import org.keycloak.authentication.authenticators.browser.UsernameFormFactory;
import org.keycloak.authentication.authenticators.browser.UsernamePasswordForm;
import org.keycloak.models.KeycloakSession;

public final class ContinueRegistration extends UsernameFormFactory {
    static final String NOTE = "innoscale.verified-first-password";
    @Override public String getId() { return "innoscale-email-identifier"; }
    @Override public Authenticator create(KeycloakSession session) {
        var nativeForm = new UsernameForm(session);
        return new UsernamePasswordForm(session) {
            @Override public void action(AuthenticationFlowContext ctx) { nativeForm.action(ctx); }
            @Override public void authenticate(AuthenticationFlowContext ctx) {
                var auth = ctx.getAuthenticationSession();
                auth.removeAuthNote(NOTE);
                var cookie = ctx.getHttpRequest().getHttpHeaders().getCookies().get(FirstPassword.COOKIE);
                if (cookie != null && ctx.getUser() == null && auth.getClientNote("prompt") == null) {
                    var proof = session.singleUseObjects().remove(FirstPassword.PREFIX + cookie.getValue());
                    if (proof != null && ctx.getRealm().getId().equals(proof.get("realm"))
                            && auth.getClient().getId().equals(proof.get("client"))) {
                        var user = session.users().getUserById(ctx.getRealm(),proof.get("user"));
                        if (user != null && user.isEnabled() && user.isEmailVerified()) {
                            ctx.setUser(user);
                            auth.setAuthNote(NOTE,user.getId());
                            ctx.success();
                            return;
                        }
                    }
                }
                nativeForm.authenticate(ctx);
            }
        };
    }
}
