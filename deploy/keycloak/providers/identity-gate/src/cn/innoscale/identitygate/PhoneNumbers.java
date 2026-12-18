package cn.innoscale.identitygate;

/**
 * 手机号的规范化规则，全流程只有这一份。
 *
 * <p>Keycloak 里的手机号有两个落点：{@code username}（登录凭证，裸 11 位）与
 * {@code phoneNumber} 属性（E.164，带 {@code +86}）。用户在页面上可能输入
 * {@code +86 139 0013 9002}、{@code 008613900139002} 或 {@code 139-0013-9002}，
 * 三者必须归一到同一个裸 11 位串上，否则「手机号登录」会查不到账号。
 */
final class PhoneNumbers {

    private PhoneNumbers() {
    }

    /** 输入任意写法，返回裸 11 位手机号；无法识别时返回 {@code null}。 */
    static String normalize(String raw) {
        if (raw == null) {
            return null;
        }
        String digits = raw.replaceAll("[^0-9]", "");
        if (digits.startsWith("0086")) {
            digits = digits.substring(4);
        } else if (digits.length() == 13 && digits.startsWith("86")) {
            digits = digits.substring(2);
        }
        return digits.isEmpty() ? null : digits;
    }

    /** 是否是像手机号的取值（用于区分手机号与邮箱/微信标识）。 */
    static boolean looksLikePhone(String raw) {
        String digits = normalize(raw);
        return digits != null && digits.length() == 11 && digits.startsWith("1");
    }
}
