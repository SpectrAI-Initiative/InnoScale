package cn.innoscale.identitygate;

import org.keycloak.authentication.AuthenticationFlowContext;
import org.keycloak.authentication.Authenticator;
import org.keycloak.authentication.AuthenticatorFactory;
import org.keycloak.models.AuthenticationExecutionModel;
import org.keycloak.models.KeycloakSession;
import org.keycloak.models.KeycloakSessionFactory;
import org.keycloak.models.RealmModel;
import org.keycloak.models.UserModel;
import org.keycloak.provider.ProviderConfigProperty;

import java.util.Collections;
import java.util.List;

/**
 * 手机号是唯一凭证：任何没有手机号的账号在登录流程末尾被拦下，先去绑定手机号。
 *
 * <p>放在 browser flow 的最后一个 REQUIRED execution。用户在流程里已经通过密码 /
 * 微信 / 邮箱链接被识别，这里只判断 {@code phoneNumber} 属性是否为空：
 * 空则挂上 Keycloak 内置的 {@code UPDATE_PHONE_NUMBER} required action（由
 * keycloak-phone-provider 提供），流程结束后 Keycloak 会强制展示绑定页，
 * 绑定完成后才签发应用会话。
 *
 * <p>这样一期老用户（以及微信/邮箱首次登录自动建的账号）不需要任何数据迁移：
 * 下次登录自然被要求补绑手机号。
 */
public final class EnsurePhoneBound implements Authenticator {

    /** keycloak-phone-provider 写入的用户属性名，也是它 required action 的标识。 */
    static final String PHONE_ATTRIBUTE = "phoneNumber";
    static final String UPDATE_PHONE_ACTION = "UPDATE_PHONE_NUMBER";

    @Override
    public void authenticate(AuthenticationFlowContext context) {
        UserModel user = context.getUser();
        if (user != null && hasPhone(user)) {
            context.success();
            return;
        }
        if (user == null) {
            // 没有识别到用户说明后续还有别的 execution 负责认证，这里直接放行。
            context.success();
            return;
        }
        if (!user.getRequiredActionsStream().anyMatch(UPDATE_PHONE_ACTION::equals)) {
            user.addRequiredAction(UPDATE_PHONE_ACTION);
        }
        context.success();
    }

    private static boolean hasPhone(UserModel user) {
        String phone = user.getFirstAttribute(PHONE_ATTRIBUTE);
        return phone != null && !phone.trim().isEmpty();
    }

    @Override
    public void action(AuthenticationFlowContext context) {
        // 本 execution 不渲染页面，没有需要处理的表单。
        context.success();
    }

    @Override
    public boolean requiresUser() {
        return true;
    }

    @Override
    public boolean configuredFor(KeycloakSession session, RealmModel realm, UserModel user) {
        return true;
    }

    @Override
    public void setRequiredActions(KeycloakSession session, RealmModel realm, UserModel user) {
        // 这里不预置动作：绑定与否由 authenticate() 在流程中判断。
    }

    @Override
    public void close() {
    }

    public static final class Factory implements AuthenticatorFactory {

        public static final String ID = "innoscale-require-phone";
        private static final EnsurePhoneBound SINGLETON = new EnsurePhoneBound();

        @Override
        public String getId() {
            return ID;
        }

        @Override
        public String getDisplayType() {
            return "InnoScale require phone number";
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
                    AuthenticationExecutionModel.Requirement.DISABLED,
            };
        }

        @Override
        public boolean isUserSetupAllowed() {
            return false;
        }

        @Override
        public String getHelpText() {
            return "Blocks entry until the account has a phone number; assigns the UPDATE_PHONE_NUMBER required action.";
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
