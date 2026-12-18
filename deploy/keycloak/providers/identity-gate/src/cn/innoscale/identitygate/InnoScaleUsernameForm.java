package cn.innoscale.identitygate;

import jakarta.ws.rs.core.MultivaluedMap;

import org.keycloak.authentication.AuthenticationFlowContext;
import org.keycloak.authentication.Authenticator;
import org.keycloak.authentication.AuthenticatorFactory;
import org.keycloak.events.Details;
import org.keycloak.events.Errors;
import org.keycloak.forms.login.LoginFormsProvider;
import org.keycloak.models.AuthenticationExecutionModel;
import org.keycloak.models.KeycloakSession;
import org.keycloak.models.KeycloakSessionFactory;
import org.keycloak.models.RealmModel;
import org.keycloak.models.UserModel;
import org.keycloak.models.utils.FormMessage;
import org.keycloak.provider.ProviderConfigProperty;

import java.util.Collections;
import java.util.List;
import java.util.Map;

/**
 * 统一入口的第一步：「手机号或邮箱」+ 继续。
 *
 * <p>替掉原生的 {@code auth-username-form}，只改一处语义：标识除了按 username/email 查，
 * 还会按 {@code phoneNumber} 属性查（见 {@link PhoneLookup}）。手机号因此成为真正可用的
 * 登录凭证，而不只是账号上的一个属性；一期老用户的用户名保持邮箱不变。
 *
 * <p>渲染仍然走 {@code createLoginUsername()}，用的就是主题里的 {@code login-username.ftl}，
 * 版式与文案不变。错误提示写进 {@code messagesPerField} 的 {@code username} 字段，
 * 由模板自己的错误位显示；文案键复用主题已有的 {@code invalidUser}。
 */
public final class InnoScaleUsernameForm implements Authenticator {

    public static final String ID = "innoscale-username-form";

    private static final String FIELD = "username";
    /** 主题里 login-username.ftl 读的字段名；与原生表单一致。 */
    private static final String INVALID_USER = "invalidUser";

    @Override
    public void authenticate(AuthenticationFlowContext context) {
        if (context.getUser() != null) {
            // 已经通过 cookie / 上一轮识别确定身份（例如回到这一步重放）。
            context.success();
            return;
        }
        context.challenge(context.form().createLoginUsername());
    }

    @Override
    public void action(AuthenticationFlowContext context) {
        MultivaluedMap<String, String> form = context.getHttpRequest().getDecodedFormParameters();
        String identifier = form == null ? null : form.getFirst(FIELD);
        if (identifier == null || identifier.trim().isEmpty()) {
            context.getEvent().error(Errors.USER_NOT_FOUND);
            challenge(context, "", INVALID_USER);
            return;
        }

        UserModel user = PhoneLookup.resolve(context.getSession(), context.getRealm(), identifier);
        if (user == null) {
            context.getEvent().error(Errors.USER_NOT_FOUND);
            challenge(context, identifier, INVALID_USER);
            return;
        }

        context.getEvent().detail(Details.USERNAME, user.getUsername());
        context.setUser(user);
        context.success();
    }

    /** 回到标识页并带上错误；保留用户刚输入的值，免得重打一遍。 */
    private static void challenge(AuthenticationFlowContext context, String value, String messageKey) {
        LoginFormsProvider form = context.form();
        if (!value.isEmpty()) {
            form.setAttribute("login", Map.of(FIELD, value));
        }
        form.addError(new FormMessage(FIELD, messageKey));
        context.challenge(form.createLoginUsername());
    }

    @Override
    public boolean requiresUser() {
        return false;
    }

    @Override
    public boolean configuredFor(KeycloakSession session, RealmModel realm, UserModel user) {
        return true;
    }

    @Override
    public void setRequiredActions(KeycloakSession session, RealmModel realm, UserModel user) {
    }

    @Override
    public void close() {
    }

    public static final class Factory implements AuthenticatorFactory {

        private static final InnoScaleUsernameForm SINGLETON = new InnoScaleUsernameForm();

        @Override
        public String getId() {
            return ID;
        }

        @Override
        public String getDisplayType() {
            return "InnoScale username form (phone or email)";
        }

        @Override
        public String getReferenceCategory() {
            return "innoscale-identity";
        }

        @Override
        public boolean isConfigurable() {
            return false;
        }

        @Override
        public AuthenticationExecutionModel.Requirement[] getRequirementChoices() {
            return new AuthenticationExecutionModel.Requirement[]{
                    AuthenticationExecutionModel.Requirement.REQUIRED,
                    AuthenticationExecutionModel.Requirement.ALTERNATIVE,
                    AuthenticationExecutionModel.Requirement.DISABLED,
            };
        }

        @Override
        public boolean isUserSetupAllowed() {
            return false;
        }

        @Override
        public String getHelpText() {
            return "Identifier step: accepts a phone number or email. Phone numbers are resolved "
                    + "through the phoneNumber attribute as well as the username.";
        }

        @Override
        public List<ProviderConfigProperty> getConfigProperties() {
            return Collections.emptyList();
        }

        @Override
        public Authenticator create(KeycloakSession session) {
            return SINGLETON;
        }

        @Override
        public void init(org.keycloak.Config.Scope config) {
        }

        @Override
        public void postInit(KeycloakSessionFactory factory) {
        }

        @Override
        public void close() {
        }
    }
}
