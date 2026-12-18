package cn.innoscale.identitygate;

import org.keycloak.models.KeycloakSession;
import org.keycloak.models.RealmModel;
import org.keycloak.models.UserModel;

import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * 把「用户输入的标识」解析成账号。
 *
 * <p>Keycloak 自带的查找只认 {@code username} 与 {@code email}（{@code loginWithEmailAllowed}
 * 下带 @ 时才回退查邮箱），不看用户属性。二期新建的账号用户名就是手机号，能直接命中；
 * 一期老用户的用户名是邮箱，补绑手机号之后按手机号输入会「查不到账号」。
 *
 * <p>这里补上第三层：值像手机号时按 {@code phoneNumber} 属性反查。属性可能存成
 * E.164（{@code +8613900139002}）也可能存成裸号，两种写法都查。
 * 手机号被多个账号绑定时**不做猜测**——返回 {@code null}，让登录按「找不到账号」处理，
 * 由运维去收拾重复绑定，而不是随机放一个人进来。
 */
final class PhoneLookup {

    private PhoneLookup() {
    }

    /** 依次尝试 username/email、E.164 属性、裸号属性。 */
    static UserModel resolve(KeycloakSession session, RealmModel realm, String identifier) {
        if (identifier == null || identifier.trim().isEmpty()) {
            return null;
        }
        UserModel direct = session.users().getUserByUsername(realm, identifier.trim());
        if (direct != null) {
            return direct;
        }
        // UserProvider.getUserByUsername does not perform the login form's email fallback.
        if (identifier.contains("@") && realm.isLoginWithEmailAllowed() && !realm.isDuplicateEmailsAllowed()) {
            return session.users().getUserByEmail(realm, identifier.trim());
        }
        String phone = PhoneNumbers.normalize(identifier);
        if (phone == null || !PhoneNumbers.looksLikePhone(identifier)) {
            return null;
        }
        List<UserModel> matched = new ArrayList<>();
        Set<String> seen = new LinkedHashSet<>();
        for (String value : List.of("+86" + phone, phone)) {
            for (UserModel user : byAttribute(session, realm, value)) {
                if (seen.add(user.getId())) {
                    matched.add(user);
                }
            }
            for (UserModel user : byProfile(session, realm, value)) {
                if (seen.add(user.getId())) {
                    matched.add(user);
                }
            }
        }
        return matched.size() == 1 ? matched.get(0) : null;
    }

    private static List<UserModel> byAttribute(KeycloakSession session, RealmModel realm, String value) {
        try {
            return session.users()
                    .searchForUserByUserAttributeStream(realm, EnsurePhoneBound.PHONE_ATTRIBUTE, value)
                    .filter(user -> !user.getUsername().isEmpty())
                    .toList();
        } catch (RuntimeException error) {
            // 查询失败不应该挡住登录，交给上层按「找不到」处理。
            return List.of();
        }
    }

    private static List<UserModel> byProfile(KeycloakSession session, RealmModel realm, String value) {
        try {
            return session.users()
                    .searchForUserStream(realm, Map.of(EnsurePhoneBound.PHONE_ATTRIBUTE, value))
                    .filter(user -> !user.getUsername().isEmpty())
                    .toList();
        } catch (RuntimeException error) {
            return List.of();
        }
    }
}
