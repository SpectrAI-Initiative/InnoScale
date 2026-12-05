import { expect, it } from "vitest";
import { isCompletedEmailAction } from "./action-completion";

it.each([
  "Your email address has been verified already.",
  "Your account has been updated.",
  "您的电子邮件地址已被验证通过。",
  "您的账户已经更新。",
])("recognizes the terminal OneID status %s", status => {
  expect(isCompletedEmailAction(status)).toBe(true);
});

it.each([
  "Verify your email address",
  "Your email has not been verified.",
  "验证链接已发送，请打开邮箱。",
  "Your account has been updated. Required actions: Update Password",
])("leaves incomplete email actions in place %s", status => {
  expect(isCompletedEmailAction(status)).toBe(false);
});
