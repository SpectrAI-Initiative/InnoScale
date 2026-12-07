const completionMessages = [
  /^Your email address has been verified(?: already)?[.!]?$/i,
  /^Your account has been updated[.!]?$/i,
  /^Email verified[.!]?$/i,
  /^(?:您的)?(?:电子邮件地址|电子邮件|邮箱)(?:已通过验证|已被验证通过|已验证)[。！]?$/,
  /^已验证电子邮件(?:地址)?[。！]?$/,
  /^您的(?:账户|账号)已经更新[。！]?$/,
];

/** Terminal copy Keycloak shows after an email link has already been consumed. */
export function isCompletedEmailAction(message: string) {
  return completionMessages.some(pattern => pattern.test(message.trim().replace(/\s+/g, " ")));
}
