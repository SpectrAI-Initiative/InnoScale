# 生产 HTTPS 证书与登录验证

[文档导航](../README.md) · [本地 HTTPS](开发说明.md#61-本地-https) · [预发证书](平行预发构建.md#34-dns-与证书) · [生产发布](开发说明.md#线上部署)

`https://innoscale.cn` 在应用 CVM 的 Nginx 终止 TLS。配置见 [HTTPS Compose](../../docker-compose.https.yml) 和 [Nginx 配置](../../deploy/nginx/innoscale.conf)。以当前发布目录和容器实际挂载为准，续证不改应用环境、OIDC 身份或数据库。

## 1. 变更前

- 核对域名、DNS、80/443 入口、当前证书有效期、目标发布目录和证书挂载。建议在到期前 30、14、7 天检查。
- 从腾讯云 SSL 取得对应域名的 Nginx 证书包。`1_innoscale.cn_bundle.crt` 对应 `fullchain.pem`，`2_innoscale.cn.key` 对应 `privkey.pem`。
- 通过受控渠道备份原有匹配的证书链和私钥。检查新证书域名、有效期、链完整性和私钥匹配关系。私钥仅授权运维人员和网关读取，证书包及私钥都不进 Git。

## 2. 替换与重载

在生产发布目录执行 `./dc ps`，确认服务名为 `https`，核对 `deploy/tls/` 实际来源。将新文件成对放到挂载目录，限制目录和私钥权限。先检查，再重载。

```bash
test -s deploy/tls/fullchain.pem && test -s deploy/tls/privkey.pem &&
openssl x509 -in deploy/tls/fullchain.pem -noout -subject -dates -ext subjectAltName &&
./dc exec -T https nginx -t &&
./dc exec -T https nginx -s reload
```

任一步失败即停止切换，按下面的回滚步骤恢复。支付续期或签发完成后仍需确认公网实际提供的新证书。

## 3. 从公网验收

```bash
curl -sI http://innoscale.cn/
curl -sI https://innoscale.cn/
curl -sS -o /dev/null -w '%{http_code}
' https://innoscale.cn/api/auth/me
openssl s_client -connect innoscale.cn:443 -servername innoscale.cn </dev/null 2>/dev/null | openssl x509 -noout -serial -dates
```

- [ ] HTTP 返回 301 并指向 HTTPS，HTTPS 首页返回 200，证书序列号和有效期与新证一致。
- [ ] 未携带 Cookie 的 `/api/auth/me` 返回 401。浏览器完成登录后返回 200，应用会话 Cookie 带 `Secure`。
- [ ] 浏览器的 issuer 为 `https://innoscale.cn/auth/realms/innoscale`，回调为 `https://innoscale.cn/api/auth/oidc/callback`。浏览器不暴露上游内网地址。
- [ ] 网关按路径转发 `/auth`、`/api` 和静态资源。业务容器不直接占用公网 80/443。

## 4. 回滚与排错

证书或重载失败时恢复上一套有效的证书链和匹配私钥，重复配置检查、重载、公网验收。保留 HTTPS、Secure Cookie 与原 issuer。应用回滚按[生产发布](开发说明.md#线上部署)执行。

| 现象 | 优先检查 |
|---|---|
| 公网仍返回旧证书 | DNS、实际挂载路径、Nginx 重载结果和外部证书序列号 |
| `Bind :80 failed` | 网关与其他服务是否同时发布相同端口 |
| `oidc_unavailable` | [Keycloak 内部上游与 HTTP 开关](Keycloak.md#核对环境) |
| `Invalid callback` 或缺绑定 Cookie | 回调站点和协议、浏览器 Cookie 限制及 [OIDC 绑定逻辑](../../src/lib/auth/oidc/browser.ts) |
| 同邮箱无法关联账号 | 核对 `issuer` 与 `subject`。身份变更需单独评审，不能为续证改写身份记录 |
