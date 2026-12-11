# innoscale.cn HTTPS 部署手册

对外入口：`https://innoscale.cn`。TLS 在应用 CVM 的 Nginx 容器终结（**不是** CLB 证书），证书文件落在仓库外的 `deploy/tls/`（已 gitignore）。

相关代码：`docker-compose.https.yml`、`deploy/nginx/innoscale.conf`、`scripts/docker-up-online.sh`、`src/lib/auth/oidc/`。背景见 [开发说明.md](./开发说明.md)「Innoscale 域名与 HTTPS」。

**本地联调不要跟这份手册混用。** 本机用自签证书目录 `deploy/tls-local/` + `scripts/local-tls.sh` + `INNOSCALE_LOCAL_HTTPS=true`，入口是 `https://localhost:8443`；步骤见 [开发说明.md §6.1](./开发说明.md)。

## 当前状态（2026-12-09）

| 项 | 值 |
|----|-----|
| 入口 | **已切** `https://innoscale.cn`（80 → 301，443 终结 TLS） |
| CertificateId | `ce7xNZ8N` |
| 主域名 / SAN | `innoscale.cn`；SAN 另含 `www.innoscale.cn`（Nginx 暂未启用 www） |
| 有效期 | 2026-12-09 → 2027-06-26 |
| 应用 CVM | `ins-9ouxzuzt`，公网 `122.51.68.243`，代码树 `/opt/InnoScale` |
| prod Keycloak | `ins-ibk7n6bp`，上游 `:8280`，`KC_HOSTNAME=https://innoscale.cn/auth` |
| 业务库身份 | `oidc_identities.issuer` 已迁到 `https://innoscale.cn/auth/realms/innoscale` |

当前 Nginx 只监听 `server_name innoscale.cn`。要启用 `www` 需改 `innoscale.conf` 的 `server_name` 与跳转。

## 切换清单（完整一次切 HTTPS）

按顺序做；漏做「身份行迁移」或误关 `ALLOW_HTTP` 会出现登录假死。

1. 下载证书 → 落到应用机 `deploy/tls/{fullchain,privkey}.pem`
2. 密封 env：浏览器侧 OIDC URL 改 `https://`，`AUTH_COOKIE_SECURE=true`，**`AUTH_OIDC_ALLOW_HTTP=true`（上游 token 仍是 HTTP 时）**
3. prod Keycloak：`KC_HOSTNAME=https://innoscale.cn/auth`；客户端 redirect 含 https callback
4. 挂 `docker-compose.https.yml`（Nginx 占 80/443；`/` → `web`，`/api` → `api`，勿让业务容器抢公网 80）
5. **迁移**业务库 `oidc_identities`：`http://innoscale.cn/...` → `https://innoscale.cn/...`（并重算主键 `id`）
6. 验收：301、证书、登录、`/api/auth/me` 200、流式

## 0. 本机下载证书（API）

凭据：环境变量 `TENCENTCLOUD_SECRET_ID` / `TENCENTCLOUD_SECRET_KEY`，或桌面 `SecretKey.csv`。

API：`ssl.tencentcloudapi.com`，`DescribeCertificates`（SearchKey=`innoscale.cn`）→ `DownloadCertificate`（返回 ZIP base64）。取包内：

- `Nginx/1_innoscale.cn_bundle.crt` → `deploy/tls/fullchain.pem`
- `Nginx/2_innoscale.cn.key` → `deploy/tls/privkey.pem`

原始 ZIP 可放 `deploy/tls-download/`（gitignore）。目录权限建议 700、私钥 600；**勿提交 Git**。

校验：

```bash
test -s deploy/tls/fullchain.pem && test -s deploy/tls/privkey.pem
grep -c 'BEGIN CERTIFICATE' deploy/tls/fullchain.pem   # 期望 >= 2
head -n1 deploy/tls/privkey.pem                        # BEGIN ... PRIVATE KEY
```

`docker-up-online.sh` 仅在这两个文件**非空**时挂 HTTPS overlay；否则继续 HTTP-only。

## 1. 前置检查

- [ ] DNS A 记录指向应用 CVM（当前 `122.51.68.243`）。
- [ ] 安全组放行 **TCP 80、443**（当前默认安全组已含 443）。
- [ ] Docker Compose ≥ 2.24.4（`!override`）。
- [ ] 短维护窗口。
- [ ] 能操作应用机与 Keycloak 机（SSH 或腾讯云 TAT；本机密钥未必能登）。

## 2. 把证书拷到线上

应用 CVM：`ins-9ouxzuzt`，`/opt/InnoScale`。SSH 不可用时用 TAT（Agent 需 Online）写入 PEM。

```bash
mkdir -p /opt/InnoScale/deploy/tls && chmod 700 /opt/InnoScale/deploy/tls
# 放入 fullchain.pem / privkey.pem
chmod 600 /opt/InnoScale/deploy/tls/privkey.pem
```

## 3. 切 OIDC / Cookie / Keycloak

密封文件：`config/secrets/docker.online.env`（SSM `innoscale-docker-online`）。非密钥字段改密封文件后同步到线上 `config/secrets/docker.online.env` 与 `.env.docker.online`（publish 只处理 `ssm:` 密钥，**不会**自动推 ISSUER 文本）。

```bash
AUTH_OIDC_ISSUER=https://innoscale.cn/auth/realms/innoscale
AUTH_OIDC_REDIRECT_URI=https://innoscale.cn/api/auth/oidc/callback
AUTH_OIDC_AUTHORIZE_URL=https://innoscale.cn/auth/realms/innoscale/protocol/openid-connect/auth
AUTH_COOKIE_SECURE=true
# TOKEN/JWKS/USERINFO 仍是上游 http://<Keycloak IP>:8280 时必须 true。
# 设成 false → getOidcConfig 抛错 → 「身份服务暂时不可用」。
AUTH_OIDC_ALLOW_HTTP=true
```

- `TOKEN_URL` / `JWKS_URL` / `USERINFO_URL` 仍直连上游 HTTP，一般不动。
- `docker-compose.https.yml` 会覆盖 `AUTH_COOKIE_SECURE=true`；密封文件也改成 `true`。

**prod Keycloak**（`/opt/innoscale-keycloak`）：

1. `KC_HOSTNAME=https://innoscale.cn/auth`
2. 客户端 `innoscale-prod` redirect 含 `https://innoscale.cn/api/auth/oidc/callback`
3. `compose up -d --force-recreate`；**不要**在已入库环境带 `--import-realm`（`realm.json` 若 `600 root` 会 Permission denied 起不来）
4. 确认 `http://127.0.0.1:8280/realms/innoscale/.well-known/openid-configuration` 的 `issuer` 为 https

## 4. 启用 HTTPS gateway

```bash
cd /opt/InnoScale

docker compose --env-file .env.docker.online \
  -f docker-compose.yml -f docker-compose.online.yml -f docker-compose.https.yml \
  run --rm --no-deps https nginx -t

docker compose --env-file .env.docker.online \
  -f docker-compose.yml -f docker-compose.online.yml -f docker-compose.https.yml \
  up -d --no-build --remove-orphans
```

或证书 + env 就绪后：`./scripts/docker-up-online.sh`。

期望：`TLS material found in deploy/tls: including the HTTPS overlay`。  
若 `starting HTTP-only`：证书路径/空文件，不要当上线完成。

Overlay 效果：

- Nginx：`80`/`443`；80 → `https://innoscale.cn$request_uri`
- `api`：注入 `AUTH_COOKIE_SECURE=true`；勿把业务容器的 80 映射到公网（会与 Nginx 抢端口）
- 同域 `/auth` → Keycloak，转发 `Upgrade`；`/` → `web:80`，`/api` → `api:8787`

## 5. 迁移 `oidc_identities`（必做）

身份主键是 `digest(JSON.stringify([issuer, subject]))`。issuer 从 http 改 https 后，旧行对不上；再按邮箱建号会触发「Email already belongs… automatic linking is disabled」，表现成登录失败 + `/api/auth/me` 401。

在 `api` 容器内（需能 `require('mysql2/promise')`，脚本放在工作目录下跑）把：

- `issuer = http://innoscale.cn/auth/realms/innoscale`
- 改成 `https://innoscale.cn/auth/realms/innoscale`
- 并按同一 `digest` 规则更新 `id`

代码侧（`src/lib/auth/oidc/mysql-repository.ts`）在查 https 身份时也会回退查找 http 行并现场升级；**线上仍应先跑批量迁移**，不要只靠回退。

2026-12-09 已迁 8 行：`http_left=0`，`https_count=8`。

## 6. 验收

```bash
curl -sI http://innoscale.cn/ | head     # 301 → https
curl -sI https://innoscale.cn/ | head    # 200
curl -sI https://innoscale.cn/api/auth/oidc/start | grep -i set-cookie
# 期望：Secure; SameSite=none（首页登录在 iframe 内；Lax 会在回调丢绑定 Cookie）
```

人工：

- [ ] 登录成功；`/api/auth/me` → 200（未登录时 401 正常）
- [ ] 会话 Cookie `Secure`；OIDC 绑定 Cookie `SameSite=None; Secure`
- [ ] 无「弹窗套登录页」嵌套：失败时回调应跳出 iframe（见 `browser.ts`）
- [ ] 流式对话、上传正常；外网不能直连 `web`/`api` 内部端口
- [ ] `/auth` 同域，地址栏不出现 Keycloak 公网 IP

## 7. 回滚

```bash
cd /opt/InnoScale
docker compose --env-file .env.docker.online \
  -f docker-compose.yml -f docker-compose.online.yml -f docker-compose.https.yml \
  stop https

mv deploy/tls deploy/tls.bak-$(date +%Y%m%d%H%M)
# 密封 env：ISSUER/REDIRECT/AUTHORIZE 改回 http；AUTH_COOKIE_SECURE=false
# Keycloak KC_HOSTNAME 改回 http://innoscale.cn/auth
# 若曾迁过 oidc_identities，回滚 HTTP 时需把 issuer 迁回 http（对称操作）

./scripts/docker-up-online.sh
```

回滚后清 Secure 会话 Cookie 再登。

## 8. 续期

到期前 30 天复核。新证写入同一 `deploy/tls/` 路径后：

```bash
docker compose --env-file .env.docker.online \
  -f docker-compose.yml -f docker-compose.online.yml -f docker-compose.https.yml \
  exec -T https nginx -t
docker compose --env-file .env.docker.online \
  -f docker-compose.yml -f docker-compose.online.yml -f docker-compose.https.yml \
  exec -T https nginx -s reload
```

付款续费 ≠ 自动签发 ≠ 自动部署。建议监控剩余有效期（30/14/7 天）。

## 故障对照

| 现象 | 常见原因 | 处理 |
|------|----------|------|
| 「身份服务暂时不可用」`oidc_unavailable` | `AUTH_OIDC_ALLOW_HTTP=false` 但 token/jwks 仍是 `http://` 上游 | 改回 `true`，或把 token/jwks 也改成 https |
| 「身份验证未完成」+ 弹窗嵌套登录框 | 回调失败且页还在 iframe 里 | 查应用日志；修根因后硬刷新。源码失败路径会 `top.location` 跳出 |
| 回调 `Invalid callback` / 无绑定 Cookie | HTTPS 下 iframe + `SameSite=Lax` | 绑定 Cookie 须 `SameSite=None; Secure`（`src/lib/auth/oidc/browser.ts`） |
| 回调 `Email already belongs… linking disabled` | issuer http→https 后旧 `oidc_identities` 未迁 | 见 §5 迁移 |
| `/api/auth/me` 401 | 未登录或登录未完成 | 先修登录；登录成功后应为 200 |
| `Bind … :80 failed` / gateway 起不来 | 业务容器与 Nginx 都占 80 | 只让 `https`/gateway 发布 80/443；`web`/`api` 不占公网 80 |
| Keycloak 起不来 Permission denied / import | `start --import-realm` + 不可读 `realm.json` | 去掉 `--import-realm`；`chmod 644 realm.json` |

## 禁止事项

- 不要提交 `deploy/tls/`、`deploy/tls-download/`、私钥或完整证书链。
- 不要在证书未就位时手写另一套线上反代。
- 不要在 token/jwks 仍走上游 HTTP 时关闭 `AUTH_OIDC_ALLOW_HTTP`。
- 不要只改 ISSUER 不迁 `oidc_identities`。
- 未在预检通过前，不要改 prod Keycloak 认证流/主题来「绕过」HTTPS 问题。
