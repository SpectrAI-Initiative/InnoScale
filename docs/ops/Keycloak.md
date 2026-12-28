# Keycloak 登录与排障

[文档导航](../README.md) · [应用侧身份与数据隔离](../architecture/用户与数据隔离.md) · [本地注册](开发说明.md#7-本地如何注册账户)

## 核对环境

| 站点 | OIDC client | issuer | 回调站点 |
|---|---|---|---|
| 本地 HTTP | `innoscale-daily` | `http://127.0.0.1:3000/auth/realms/innoscale` | `http://127.0.0.1:3000` |
| 预发 | `innoscale-prod` | `https://innoscale.cn/auth/realms/innoscale` | 各自的 `https://pre*.innoscale.cn` |
| 生产 | `innoscale-prod` | `https://innoscale.cn/auth/realms/innoscale` | `https://innoscale.cn` |

回调路径统一为 `/api/auth/oidc/callback`。预发共用生产身份服务，每个域名须单独登记回调，见[平行预发](平行预发构建.md)。本地 HTTPS 见[开发说明](开发说明.md#61-本地-https)。

浏览器经网关的 `/auth` 访问身份服务，网关去掉前缀。控制面用 `AUTH_OIDC_TOKEN_URL`、`AUTH_OIDC_JWKS_URL` 和 `AUTH_OIDC_USERINFO_URL` 直连对应上游。若这些内部地址使用 HTTP，需保留 `AUTH_OIDC_ALLOW_HTTP=true`。外部 HTTPS 站点仍要求 Secure Cookie。

应用只配置 `AUTH_OIDC_*` 等客户端参数，`AUTH_OIDC_CLIENT_SECRET` 经 SSM 提供。`KC_DB_*` 属于独立 Keycloak 服务。发布应用不会同步主题、认证流和用户。

## 认证流检查

Daily 是对照基准。realm `innoscale` 必须满足：

| 项 | 契约 |
|---|---|
| `browserFlow` | `browser-idf` |
| `loginTheme` | `innoscale` |
| `registrationFlow` | `innoscale-registration` |
| `browser-idf forms` | `auth-username-form` 为 REQUIRED，且排在 `auth-password-form` 之前；`auth-username-password-form` 保持 DISABLED |

在无登录 Cookie 的浏览器中请求 `/api/auth/oidc/start?next=%2Fenter`：跟随重定向后应返回 200 和邮箱页。若返回 400 `login-error` 且文案是「邮箱或密码不正确」，说明密码表单跑在收集邮箱之前。先修认证流，不要先改应用跳转。

用户名表单和密码表单的 priority 都是 0 时，`raise-priority` 是空操作。删掉这两条执行项，先加 `auth-password-form`，再加 `auth-username-form`，然后都设为 REQUIRED。

只改出问题的那套 Keycloak。不删用户，也不跨环境拷贝身份。主题在 `deploy/keycloak/themes/innoscale`。

## 按症状定位

| 现象 | 检查 |
|---|---|
| discovery 正常却看不到邮箱页 | 按上节检查 realm、主题与表单顺序。应用重启不会覆盖已导入的 realm |
| 登录后回到错误站点 | 比对客户端回调白名单、`AUTH_OIDC_REDIRECT_URI` 和目标站点 |
| 回调失败或缺绑定 Cookie | 核对[HTTPS 和 Cookie](HTTPS部署.md)、浏览器站点、issuer 与控制面上游地址 |
| 收不到注册或重置邮件 | 查垃圾箱、相应 realm 的 SMTP 配置和腾讯云 SES 投递记录。Daily 和生产使用各自的发信凭据 |
| 生产 SMTP 握手失败 | 核对 `gz-smtp.qcloudmail.com:465`、SSL、已验证发信域 `mail.innoscale.cn` 及 JVM 的 TLSv1.2 配置 |

主题和注册恢复组件见 [Keycloak 部署文件](../../deploy/keycloak/README.md)。修复后用无 Cookie 窗口重复登录、注册和回调，确认 `GET /api/auth/me` 返回 200。
