# Keycloak（云上身份服务）

用户注册与口令只存在于腾讯云上的 Keycloak。InnoScale 应用只做 OIDC 回调后的影子用户与应用会话。

本地 `docker-up-local` **不再**启动 Keycloak、Mailpit 或本机身份 MySQL。`scripts/keycloak-local.ps1` / `.sh` 已退役。

## 两套环境

| | daily（本地联调） | prod（线上） |
|------|------------------|--------------|
| Keycloak 上游 | `http://101.35.141.189:8280` | `http://81.68.171.226:8280` |
| 浏览器 issuer | `http://127.0.0.1:3000/auth/realms/innoscale` | `http://innoscale.cn/auth/realms/innoscale`（HTTPS 就绪后改为 `https://innoscale.cn/auth/...`） |
| OIDC client | `innoscale-daily` | `innoscale-prod` |
| 应用 env | `config/secrets/docker.local.env` | `config/secrets/docker.online.env` |
| 身份 MySQL | 独立云实例 `cdb-975u56lk` | 独立云实例 `cdb-appsw0so` |

浏览器经本机 / 线上 **Nginx gateway** 访问同域 `/auth`；Nginx 去掉 `/auth` 前缀后反代到 Keycloak 根路径。应用兑 token / 拉 JWKS **直连**上游 `:8280`（`AUTH_OIDC_TOKEN_URL` / `AUTH_OIDC_JWKS_URL`）。

应用身份配置 **只**写 `AUTH_OIDC_*`。`KC_DB_*` 属于 Keycloak 容器自己。Agent 对话桶是另一组 `COS_*`，同样经 SSM 物化，不放进 Keycloak。

凭据在本机桌面 `innoscale-keycloak-daily-prod.txt`（勿提交）。`AUTH_OIDC_CLIENT_SECRET` 经 SSM 物化。

## 本地应用怎么接

1. 密封配置：`AUTH_OIDC_ISSUER` / `AUTHORIZE_URL` 为同域 `/auth`；`TOKEN_URL` / `JWKS_URL` 直连 daily IP。
2. `docker-up-local`：校验 daily 业务 MySQL + 上游 Keycloak discovery → 启 **应用 + gateway**。
3. 打开 http://127.0.0.1:3000/login，地址栏应进入 `http://127.0.0.1:3000/auth/realms/...`，不应出现 Keycloak 公网 IP。

daily redirect 仍为 `http://127.0.0.1:3000/api/auth/oidc/callback`。注册验证邮件目前在 daily CVM 本机 Mailpit（需 SSH 看 `:8025`），尚未接真实 SMTP——**个人邮箱收不到信**。本地注册与取验证链接的完整步骤见 [开发说明](./开发说明.md) §7。

## 线上应用怎么接

`docker.online.env`：issuer/authorize 为 `http://innoscale.cn/auth/...`（gateway 发布 80，转发头用请求自己的 Host 与端口）；token/jwks 直连 prod Keycloak。无 TLS 时挂 `docker-compose.gateway.online.yml`；有 `deploy/tls/` 时改用 HTTPS overlay（`innoscale.conf` 同样反代 `/auth`）。证书签发后，把 Keycloak `KC_HOSTNAME` 与 `AUTH_OIDC_*` 一并换成 `https://innoscale.cn/auth`，并设 `AUTH_OIDC_ALLOW_HTTP=false`、`AUTH_COOKIE_SECURE=true`。

### prod 真实发信（腾讯云 SES）

- 已验证发信域名是 **`mail.innoscale.cn`**（apex `innoscale.cn` 未做 SES 身份，不能直接用 `noreply@innoscale.cn`）。
- 发信地址：`accounts@mail.innoscale.cn`。
- SMTP：`gz-smtp.qcloudmail.com:465`（SSL）；SMTP 密码在桌面 `innoscale-keycloak-daily-prod.txt` 的 `[ses-prod]`，勿提交仓库。
- prod Keycloak 容器需 `JAVA_OPTS_APPEND=-Djdk.tls.client.protocols=TLSv1.2`（SES 与默认 TLS1.3 不兼容）。
- daily 仍用 Mailpit；不要把 SES 密码写进 Git / `config/secrets`。

## 运维注意

- Keycloak `KC_HOSTNAME` 必须是浏览器可见的 frontend URL（含 `/auth` 路径），例如 daily：`http://127.0.0.1:3000/auth`。
- 已导入 realm 不会在重启时被 `--import-realm` 覆盖。
- 不要把腾讯云账号 API Secret 当成 OIDC client secret。
- 登录主题以仓库 `deploy/keycloak/themes/innoscale` 为准。daily 与 prod 都挂在 Keycloak 宿主机 `/opt/innoscale-keycloak/themes/innoscale`（容器内 `/opt/keycloak/themes/innoscale`）。容器命令是 `start`，主题会进缓存；换完文件后重启 `innoscale-keycloak-identity-keycloak-1`，否则登录/注册继续引用旧的 `innoscale.css`。`compose*.yml` 与 `init.py` 只作离线参考，不要拿它们覆盖云上 Compose。
