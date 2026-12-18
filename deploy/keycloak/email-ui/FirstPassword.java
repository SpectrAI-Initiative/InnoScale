package cn.innoscale.oneid;

import java.util.Map;
import java.util.UUID;
import jakarta.ws.rs.core.NewCookie;
import org.keycloak.authentication.RequiredActionContext;
import org.keycloak.authentication.RequiredActionProvider;
import org.keycloak.authentication.actiontoken.verifyemail.VerifyEmailActionToken;
import org.keycloak.authentication.requiredactions.UpdatePassword;
import org.keycloak.models.*;
import org.keycloak.services.managers.AuthenticationManager;

/** A detached verification or password reset link has no original browser OIDC transaction. */
public final class FirstPassword extends UpdatePassword {
    static final String COOKIE = "INNOSCALE_first_login";
    static final String PREFIX = "innoscale:first-login:";
    @Override public int order() { return 100; }
    @Override public RequiredActionProvider create(KeycloakSession session) { return new FirstPassword(); }

    @Override public void processAction(RequiredActionContext ctx) {
        var auth = ctx.getAuthenticationSession();
        var user = ctx.getUser();
        var session = ctx.getSession();
        String key = auth.getAuthNote(Constants.KEY);
        boolean eligible = "innoscale-email".equals(ctx.getRealm().getLoginTheme())
                && key != null && auth.getAuthNote(AuthenticationManager.END_AFTER_REQUIRED_ACTIONS) != null
                && user.getId().equals(auth.getAuthNote(DefaultActionTokenKey.ACTION_TOKEN_USER_ID))
                && user.isEmailVerified() && user.isEnabled() && user.getFederationLink() == null;
        boolean firstPassword = eligible && user.getRequiredActionsStream().anyMatch("UPDATE_PASSWORD"::equals)
                && user.credentialManager().getStoredCredentialsStream().findAny().isEmpty();
        super.processAction(ctx);
        if (!eligible || ctx.getStatus() != RequiredActionContext.Status.SUCCESS) return;
        var token = session.tokens().decode(key, VerifyEmailActionToken.class);
        // Both signed email actions carry the same user and eml claims.
        if (token == null || !token.isActive() || !user.getId().equals(token.getUserId())
                || !auth.getClient().getClientId().equals(token.getIssuedFor())
                || !((firstPassword && VerifyEmailActionToken.TOKEN_TYPE.equals(token.getActionId()))
                    || "reset-credentials".equals(token.getActionId()))
                || !user.getEmail().equalsIgnoreCase(token.getEmail())) return;
        String id = UUID.randomUUID().toString();
        session.singleUseObjects().put(PREFIX + id, 45, Map.of("user",user.getId(),
                "realm",ctx.getRealm().getId(),"client",auth.getClient().getId()));
        var base = session.getContext().getUri().getBaseUri();
        session.getContext().getHttpResponse().addHeader("Set-Cookie",new NewCookie.Builder(COOKIE)
                .value(id).path(base.getPath()+"realms/"+ctx.getRealm().getName()+"/protocol/openid-connect/auth")
                .maxAge(45).httpOnly(true).secure("https".equals(base.getScheme()))
                .sameSite(NewCookie.SameSite.STRICT).build().toString());
    }
}
