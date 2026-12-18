# Keycloak（身份服务）· 二期

身份的唯一事实源是 **Keycloak**。应用只做 OIDC 回调后的影子用户与应用会话。
二期起，**除用户数据外的一切都在本仓库里**：主题、插件、realm 配置、认证流程，
发布时记录应用提交、身份源码指纹和镜像标签。现有 Daily 的环境配置及密钥沿用目标机设置。

```
deploy/keycloak/
├── image/              # 自定义镜像：Keycloak + 主题 + 插件，一起发布
│   ├── Dockerfile
│   └── build.sh        # 编译自研 SPI → 拉第三方 jar → docker build
├── themes/             # 登录界面（唯一来源，服务器上不再有散文件）
│   ├── innoscale/          # 卡片式登录/注册/绑定手机号
│   ├── innoscale-email/    # 信息页（查收邮件等）+ 覆盖 authChecker.js
│   └── innoscale-phone/    # 插件自带电话主题（参考）
├── providers/
│   ├── registration-resume/   # 邮箱注册中断后续跑（一期逻辑）
│   └── identity-gate/         # 手机号准入闸门（二期）
├── realm/
│   ├── realm.yaml          # 声明式配置：设置 / client / IdP / user profile / SMTP
│   ├── apply.sh            # 用 keycloak-config-cli 幂等应用
│   ├── bootstrap-flows.py  # 构建认证流程（幂等，带顺序校验）
│   └── env.local.example   # 本地变量样例（复制成 .env.local，已 gitignore）
├── compose.dev.yml     # 本地 Keycloak（发布 8280）
└── compose.local-db.yml# 可选：一次性本地 MySQL（完全自包含）
```

## 为什么分三层

| 层 | 存在哪 | 变更方式 | 不这么做会怎样 |
| --- | --- | --- | --- |
| 代码/主题/插件 | 本仓库 | 改代码 → build 镜像 → 换 tag | 服务器上散文件漂移、缓存 30 天、FTL 改完忘了重启 |
| realm 配置 | `realm/realm.yaml` | `apply.sh`（幂等） | 只有数据库里那份，控制台点过就丢（12-05 事故） |
| 用户/凭证/会话 | Keycloak 的 MySQL | 用户自己注册；只备份 | 推库 = 覆盖线上用户、泄露密码哈希 |

**不要**把 Keycloak 的数据库当配置文件在环境之间推。realm 里没有 users，
`realm.yaml` 只描述「应该长什么样」。

## P2 邮箱版 · 现有云端 Daily

**合并前必读** [如何仅合入登录注册和 Keycloak](../../docs/OneID-P2-合并与验收.md)。已有线上版本只需验收时，在仓库根目录运行以下命令，无需重发。

```bash
python3 -B deploy/keycloak/verify-daily.py --credentials-dir "$CREDENTIALS_DIR"
```

有意核验交接完整性时加 --require-clean。无云权限可以用 --local-only，仅核对本地源码状态。

默认入口为 `http://127.0.0.1:3000`。本机运行 Web、API 和 Nginx，身份、业务、计费都使用云端 Daily。用户、凭证、角色、邮箱验证状态保存在原 Daily 身份库，昵称和工作空间由业务库管理。镜像包含主题和插件。手机号与微信不对用户开放。

### 只需要运行应用的同事

不用部署 Keycloak。按[开发说明](../../docs/开发说明.md)配置 Docker、SSM、Daily 数据库白名单和 OpenCode 构建物。若曾连接本机身份栈，先私下备份旧环境文件，用 Daily SSM 重新生成本机配置。以下命令在仓库根目录运行。

```bash
bash scripts/ssm-env.sh materialize config/secrets/docker.local.env .env.docker.local
bash scripts/docker-up-local.sh
```

浏览器使用 127.0.0.1，不混用 localhost。切换过身份库时用无痕窗口。确认 `CONTROL_PLANE_ENV=daily`，OIDC 客户端为 `innoscale-daily`，浏览器走同源 `/auth`，网关、API token、JWKS、userinfo 都应指向同一台 Daily 身份服务。不要沿用本地客户端密钥。若看到同邮箱身份冲突，先核对 issuer、subject 和原账号，勿删除用户或修改关联表。

### 更新共享 Daily 的维护人

此操作会重建共享 Daily 的 Keycloak 容器，有短时登录中断。先协调测试窗口。使用 Python 3.10+、Docker、Bash、zip、rsync、curl、Git 和项目批准的腾讯云凭据目录（内含未入库的 SecretKey.csv，需要目标实例的 TAT 执行及查询权限）。目标固定为 daily-sync.py 中的 Daily 主机，目录为 `/opt/innoscale-keycloak`。依赖现有 Compose 项目、外部身份 MySQL、有效管理员、预装 Keycloak 26.8.2 基础镜像、Docker Compose v2 支持 !reset、Python、flock、curl、mysql 和 mysqldump。脚本不创建云资源，不需要复制数据库密码到工作站。

先在干净的发布提交构建并完成本机隔离验收。已有验收镜像时直接使用其标签。镜像输入必须和当前 checkout 的源码指纹一致。Daily 支持未提交的测试构建，必须单独记录来源，禁止将其作为预发或生产发布凭证。

```bash
export TAG="p2-$(git rev-parse --short HEAD)"
export KC_IMAGE="innoscale-keycloak:$TAG"
bash deploy/keycloak/image/build.sh
# 先检查。会上传程序包并查询目标配置，不重启服务。
python3 -B deploy/keycloak/deploy-daily.py --image "$KC_IMAGE"
# 一键升级。仅当本机已验证且团队允许切换时执行。
python3 -B deploy/keycloak/deploy-daily.py --image "$KC_IMAGE" --apply
```

默认从仓库根目录查找凭据。凭据在其他目录时，给以上 Python 命令加 `--credentials-dir "$CREDENTIALS_DIR"`。无需在命令里传明文密钥。不使用旧的 daily-sync.py 主题覆盖命令、up-email-local.sh 或 deploy.py daily 来升级现有 Daily。后两者面向自带 MySQL 的独立栈。

1. 工作站从已验证镜像提取主题、自研插件，连同配置脚本打包并校验 SHA-256。目标主机按锁文件下载、校验第三方 JAR，在本机架构构建镜像。两种架构的镜像 ID 可以不同。
2. 目标机在发布锁内核对数据库、管理员、发件人、客户端与回调地址，备份 SQL、原 Compose、Realm 设置、用户资料配置和必需动作。只替换 keycloak 服务，保留原数据库和 SMTP，无主题或插件挂载。保留 compose.override.yml，后续使用同目录默认 Compose 配置。
3. 只应用邮箱相关设置，通过 Admin API 配置认证流程。不会整库导入 realm.yaml。比对用户、凭证、第三方绑定、待办动作、用户属性、角色映射和 SMTP 表。保存输出的 release、source 和远端 image ID。看到 Verified 后再验收。若 TAT 超时，先检查目标容器、发布日志和锁状态，勿直接重复执行。

### 验收与回滚

```bash
curl -fsS http://127.0.0.1:3000/api/auth/oidc/config
curl -fsS http://127.0.0.1:3000/auth/realms/innoscale/.well-known/openid-configuration
```

确认 enabled 和 managed 均为 true。老用户应进入原空间，缺昵称或空间只补缺失步骤。用独立测试邮箱检查注册、重发、首次设密、找回密码和退出重登。确认手机号、微信隐藏。Daily 使用真实 SMTP，勿向不相关用户发信。Daily 的 HTTP 链路仅适合测试，不使用生产密码。

发布记录在目标机 `/opt/innoscale-keycloak/releases/<release>/`。build.log 和 restart.log 用于排查。before 目录含敏感备份，只允许授权维护人访问。可在 before 下执行 `sha256sum -c keycloak.sha256`。不要上传或粘贴 SQL、完整 Realm 或 Compose 到 Git、工单和聊天。

切换或校验抛出异常时脚本尝试自动回滚。若手工验收失败，以下命令只允许回退当前生效的发布。把 RELEASE 替换为本次输出的 16 位发布编号。

```bash
python3 -B deploy/keycloak/deploy-daily.py --rollback "$RELEASE"
```

回滚恢复上一个镜像及原认证流程绑定、资料配置和指定必需动作。新增的未绑定流程可能保留。不会用 SQL 覆盖发布后新增的账号或密码。数据库异常须先停止写入，由数据库负责人在隔离库验证备份后处理。回滚后重新核对用户、凭证、登录和 SMTP。禁止把此命令改目标后用于预发或生产。

## 独立环境与插件开发

本机隔离验收使用 deploy.py local（39280）。up-email-local.sh 只更新本机 8280，默认 3000 不会连接它。独立环境配置详见开发说明。
### 独立实例的镜像构建示例

```bash
IMAGE=registry.example.com/innoscale-keycloak TAG=$(git rev-parse --short HEAD) \
  bash deploy/keycloak/image/build.sh
docker push registry.example.com/innoscale-keycloak:$TAG

# 目标环境（compose 里 image: ...:$TAG，且不挂载 themes/）
docker compose -f compose.identity.yml up -d
```

回滚 = 把 tag 换回上一个，`up -d`。因为主题在镜像里，不存在「同步了但没生效」。

## realm 配置的边界

`realm.yaml` 管：realm 开关、密码策略、SMTP、token 寿命、client（secret 用
`$(env:VAR)`）、微信 IdP、user profile 字段。

`bootstrap-flows.py` 管：认证流程。原因很实际——Keycloak 对 flow 导入的子流程与
优先级没有稳定语义（同一 priority 时按行 id 排序，import 后全变 0），2026-12-07 的
登录 400 就是这么来的。脚本每步都校验真实 `index`，不对就抛错。

**不要**在 `realm.yaml` 里写 `users`。

## 实验分支的手机号流程（默认不启用）

```
innoscale-browser
  auth-cookie / idp-redirector / spnego
  innoscale-browser forms
      innoscale-username-form  ← 输入手机号或邮箱（手机号按 phoneNumber 属性回查）
      auth-password-form
      2FA（可选，用户自愿）
      innoscale-require-phone  ← 没有手机号 → 挂 UPDATE_PHONE_NUMBER，绑定后才能进
```

```
innoscale-registration
  innoscale-registration form
      registration-phone-username-creation  ← 建号（username=手机号）
      registration-phone                    ← 短信验证码
      registration-password-action
```

> 自研的两个 SPI 都在 `providers/identity-gate/`：`innoscale-username-form`（标识步）
> 与 `innoscale-require-phone`（准入闸门）。

规则：

1. **注册**：手机号 + 短信验证码 + 密码（邮箱同时收集，业务库要求非空）。
   注册完直接可进。`username` 就是裸 11 位手机号。
2. **手机号登录**：Keycloak 原生只按 username/email 查账号，不看属性。二期账号
   用户名已是手机号，能直接命中；一期老用户用户名是邮箱，所以标识这一步替成了
   `innoscale-username-form`：值像手机号且 username 查不到时，按 `phoneNumber`
   属性反查（`+86…` 与裸号两种写法都试）。**不改老用户的用户名**，邮箱登录照旧。
   手机号被多个账号绑定时不猜账号，按「找不到」处理。
3. **邮箱/微信进入**：账号若没有手机号，流程末尾被 `innoscale-require-phone` 拦下，
   跳到「绑定手机号」页；绑完才签发应用会话。微信 IdP 已作为真实入口配置
   （`identityProviders.weixin`，密钥走 env）。
4. **一期用户迁移**：不需要跑数据迁移脚本。老用户下次登录时同样被闸门拦下补绑；
   若想提前挂好动作，用 `realm/backfill-phone-action.py` 批量打标（幂等、默认 dry-run）。

## 排错

| 现象 | 原因 |
| --- | --- |
| 登录页 400「很抱歉」 | 流程顺序坏了：跑 `bootstrap-flows.py`，它会把顺序摆正并校验 |
| `Could not find authenticator provider` | 流程里留着已被移除的 provider：`bootstrap-flows.py --reset` 从内置流程重建 |
| 页面没有样式 | 镜像里没带主题，或开发时 `themes/` 没挂载；看 `/auth/resources/...` 是否 200 |
| 改 FTL 不生效 | 发布环境改了镜像却没换 tag；本地确认 `KC_SPI_THEME_CACHE_TEMPLATES=false` |
| 提示 cookie 未找到 | 脚本/curl 复现时 `AUTH_SESSION_ID` 是 Secure cookie，浏览器在 localhost 允许，脚本不会带；用浏览器验证 |
| 短信 503 `MSG0042` | 本地用的是 dummy 发送器，它会**随机模拟发送失败**；重试一次即可，验证码在容器日志里 |

更多历史与踩坑：`docs/keycloak-local.md`；方案取舍：`docs/keycloak-版本化方案.md`。

## 镜像独立性与重复部署验收

开发默认挂载主题；只验开发栈不能证明镜像可独立发布。叠加
`compose.image.yml` 会移除主题挂载、启用模板缓存，并要求显式 KC_HOSTNAME。
该覆盖文件不负责云上端口/安全组，也不意味着要在生产启动本地 MySQL。

构建后可用独立项目执行自动验收（不影响已有 3000/8280）：

```bash
python3 deploy/keycloak/image/check-local.py \
  --env-file /绝对路径/identity-check.env \
  --report-dir /绝对路径/私有验收输出
```

验收环境文件：沿用 `realm/env.local.example` 的变量，必须使用
`KC_DB_URL=jdbc:mysql://mysql:3306/keycloak`、独立随机管理员/数据库/client 密码、
`KC_HOSTNAME=http://127.0.0.1:39280`，KC_IMAGE 指定候选镜像。项目名固定为
`innoscale-identity-check-39280`，不会接云数据库；输出目录与真实 env 不进 Git。
SMTP 使用 daily 配置，但验收不发送邮件/短信。完成后容器保留供检查，测试用户清除。

检查项：无宿主主题/插件挂载；两次 realm + flow 应用结果一致；原用户及凭证不变；
手机号注册/登录/2FA/补绑顺序正确；SMTP TLS 与环境配置一致；镜像记录完整 Git revision。
可运行 `python3 -m unittest discover -s deploy/keycloak/realm -p '*_test.py'`
单独验证认证配置“相同不写、变化原地更新”，禁止每次删除重建配置。

`realm/apply.sh` 增加 `KC_IMAGE_ONLY=1` 时也会叠加上述镜像覆盖文件。
`KC_SMTP_SSL=true` / `KC_SMTP_STARTTLS=false` 对应 465 隐式 TLS；587 STARTTLS
则反过来。二者是身份栈变量，不写入应用的 DATABASE_URL/AUTH_OIDC_* env。

回退镜像只恢复主题和插件，不自动恢复 realm 设置或数据库结构。配置回退须使用
兼容的旧配置并验证；Keycloak 升级涉及的数据库迁移另行备份和评估，不能仅换旧 tag。


## 真实接入就绪检查（不发送消息）

`image/build.sh` 为镜像写入 `org.innoscale.identity.source-sha256` 和
`org.innoscale.identity.source-dirty`。有未提交变更时默认 tag 附加 dirty 与指纹，
避免把同一 commit 下的不同内容误当成同一个发布版本。构建期间源码变化会报错。
`image/check-local.py` 校验镜像源码指纹与当前 checkout 一致。

```bash
python3 deploy/keycloak/image/check-readiness.py \
  --env-file /私有路径/identity.env --inspect-image \
  --evidence-file /私有路径/evidence.json --output /私有路径/readiness.json
```

镜像由私有 env 的 `KC_IMAGE` 选择。证据格式见 `image/readiness-evidence.example.json`，默认全部 false。只有拿到实际
审核结果或完成真实验收后才能填写 true；该文件是人工验收记录，不是云平台查询结果。
退出码 1 表示存在阻塞。检查不输出密钥，不发送短信或邮件，不访问供应商 API。

腾讯短信由 identity-gate 中的 TencentSender 提供，镜像标记 tencent-v1。
签名与 realm 展示名独立，模板参数依次为验证码和有效分钟数。适配器检查逐号码发送状态，
失败返回 503。未接入旧的第三方腾讯发送器。配置详见开发说明。
独立本机身份栈默认 dummy，使用同目录的“查看本地验证码.command”查看最近五分钟及后续的模拟码。
隔离验收走模拟注册、错码拒绝、补绑、两种标识重登和找回密码入口，不会向手机发消息。

微信环境密钥为空时不具备真实接入条件；网站应用审核、回调域授权及账号绑定须分别
验收。短信账号/签名/模板审批状态、微信审批状态均需负责人提供平台证据，不能凭
本地配置判断已通过。外部回调使用稳定 HTTPS 入口，本地 HTTP 只做隔离开发。
登录注册 UI 等设计稿确定后再调整；此阶段不以模拟短信或配置导入通过代替真实验收。
