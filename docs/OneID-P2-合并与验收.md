# OneID P2 登录注册与 Keycloak 合并、验收

适用于 `jinglin/oneid-p2-nophone` 的邮箱版。本版不开放手机号登录或注册，保留相关插件构建依赖。维护人先从目标分支开集成分支，按下面的范围提取改动。普通开发者合入后只启动应用，共用 Daily。只有身份服务维护人执行[共享 Daily 发布与回滚](../deploy/keycloak/README.md)。

## 1. 用什么证据验收

| 要确认的事情 | 验证方式 | 通过标准 |
|---|---|---|
| 旧体验可继续使用 | 浏览器回归 | 老用户进入自己的最近空间，缺昵称或空间只补缺失步骤。未验证用户先验证，首次设密及找回密码后接续登录。手机和微信隐藏 |
| 分支能交接 | 在接收方干净 checkout 从源码构建 | 无未提交身份文件，能编译 SPI、下载并核验依赖、构建镜像。不能依赖作者机器的未跟踪文件 |
| Daily 运行了哪个版本 | 运行下方只读检查 | 发布编号与输出记录一致，镜像输入指纹匹配，挂载为 0，已绑定邮箱主题和流程，备份校验通过 |
| 一条命令能否完成升级 | 授权维护人在发布窗口执行一次 `--apply` 并留存终端输出 | 从已有测试镜像开始，自动传包、校验、构建、备份、切换、更新流程和比对数据。无手工拷主题、挂插件或后台点流程 |
| 能否重复和恢复 | 在隔离库重跑相同版本，再做回滚演练 | 原 subject、凭证、角色、用户属性未漂移，旧号可登录，原工作空间及计费归属不变。仅有 SQL 校验和不能证明备份可恢复 |

仓库根目录执行。只读检查只通过腾讯云 TAT 读取目标机状态和 Keycloak 管理 API，不切换镜像、不修改用户或 Realm，不发邮件。需要维护人权限，凭据目录指向存放 SecretKey.csv 的目录，默认仓库根目录。

```bash
# 无云权限也能先核对本地源码指纹与 Git 状态
python3 -B deploy/keycloak/verify-daily.py --local-only
# 核对正在运行的 Daily，允许本机有未提交改动
python3 -B deploy/keycloak/verify-daily.py --credentials-dir "$CREDENTIALS_DIR"
# 交接时在干净 checkout 再执行，未提交身份文件也会导致失败
python3 -B deploy/keycloak/verify-daily.py --credentials-dir "$CREDENTIALS_DIR" --require-clean
```

`PASS` 仅说明当前检查通过。指纹覆盖 image/source-state.py 列出的主题、SPI、Realm 输入、构建脚本和依赖锁，不覆盖应用、所有部署脚本或环境密钥。还要审查 Git diff。若本地已有下一版改动，指纹不同属预期，先切回发布源版本再比较。不要为了拿到 PASS 重发共享服务。

**2026-12-18 实测记录**
Daily 发布 `d90252177b56e423`，镜像 ID `sha256:e651a76294424285929e0d0039550f3941ba4bf73f3c5e72db20c4ce5fb58fda`。源码指纹 `015be69ac4a9c768ca62e1ca3babe3aed7f17fe88490b11e2f7f6296c7a867b0`。本次来自未提交工作区，仅凭当时 HEAD 无法重建。切换当时有 22 个 Realm 用户、15 条凭证，七张表前后比对一致。后续正常注册、重置会改变实时数量，切勿将这些数字写死为门禁。本次已实测登录、注册和找回密码，尚未做共享云端回滚或生产验收。

## 2. 合并范围

以交接时最新目标分支为准。12 月 18 日检查过的 pre2 版本为 `1210bce4`，它只是差异参考。以下路径均相对仓库根目录。建议拆成三组可独立审查的提交，另提一个权限修复。

### A. 身份镜像和发布工具

- `deploy/keycloak/image/`、`email-ui/`、`providers/identity-gate/`、`providers/registration-resume/`、`realm/`、`themes/`。必须包含 FirstPassword.java、ContinueRegistration.java、PendingRegistrationPasswordForm.java 和服务注册构建脚本。即便 UI 隐藏，构建仍依赖手机号插件及其编译输入。
- `deploy/keycloak/oneid-auth/fetch-providers.sh` 和 `providers.lock.json`。保留摘要校验。旧 oneid-auth 本地实验栈及 realm.local.json 不需要带入。
- `deploy/keycloak/` 下的 compose.dev.yml、compose.local-db.yml、compose.image.yml、compose.email.yml、compose.phone.yml、compose.tencent.yml、deploy.py、up-email-local.sh、deploy-daily.py、daily-host.py、verify-daily.py 和 daily-sync.py。最后一个提供 TAT 通道，勿运行旧主题同步入口。
- 随附本页、deploy/keycloak/README.md、docs/开发说明.md 的 P2 段落、docs/OneID-P2-出门条.md。构建物、凭据、私有配置和备份均不入库。

### B. 应用登录与首次进入

- 后端 `src/lib/auth/oidc/` 中的 browser.ts、browser.test.ts、browser-https.test.ts、protocol.ts、mysql-repository.ts、mysql-repository.test.ts。保留目标分支已有的多环境回调校验、退出行为、Cookie 策略和测试。尤其不要用旧版覆盖 callback-origin.test.ts 与 keycloak.test.ts。
- **合并前单独审查同邮箱关联**。原开发版对 local 拒绝同邮箱不同 subject，在其他环境对已验证邮箱、oidc-only 账号存在自动关联逻辑。原目标分支拒绝这类关联。本交付分支已保留目标分支的拒绝策略并返回 OIDC_IDENTITY_CONFLICT，禁止未经审核把自动关联带到共享或生产环境。正常升级沿用同一身份库，应直接命中 issuer 与 subject。
- 前端 `apps/web/src/` 下 components/auth/auth-shell.tsx、components/shell/guest-home.tsx、components/shell/welcome-screen.tsx、pages/enter-page.tsx、pages/home-page.tsx、pages/home-page.test.tsx、pages/login-page.tsx。styles/innoscale-demo.css 只取登录错误卡片相关样式。
- 确认目标已有 quick-auth-dialog.tsx 的邮件完成接续逻辑、lib/auth/email-action.ts、/enter 路由、昵称 PATCH 接口和首个工作空间创建接口。仅当缺失时补对应逻辑。条款页及 app.tsx 路由只在目标确实缺少相关页面时单独审查。

### C. Daily 接线

按块审查 deploy/nginx/gateway.local.conf、docker-compose.gateway.local.yml、scripts/docker-up-local.sh、scripts/docker-up-local.ps1 和 config/secrets/docker.local.env。保留目标已有的运行时、构建和环境隔离配置。确认浏览器同源 /auth、邮件跳转、API token/JWKS/userinfo 指向同一 Daily，CONTROL_PLANE_ENV=daily，要求邮箱验证。只合并公开配置与 SSM 引用。没有需要同步的业务数据库迁移。

### 单独审查或排除

- `src/lib/auth/workspace-access.ts` 和对应测试是管理员个人空间隔离修复。单独提安全修复，勿随登录补丁悄悄改变权限。若目标仍允许管理员进入其他人的最近工作空间，必须在发布前修正并回归。
- 排除 apps/api/src/broker、OpenCode 资源和 Dockerfile、沙箱、计费、会话、CI 工作流、预发服务器配置、docker.online.env、docker.pre*.env 和其他分支的业务改动。不得使用整分支覆盖目标目录的方式迁移。

## 3. Git 操作顺序

交付基线为 integration/pre-lifecycle-ui-1211 的 eb4d82db。不要直接合入原始开发分支。先从接收方最新目标分支创建评审分支，再依次摘取 A、B、C。以下命令假定当前已在干净且最新的目标分支。

```bash
git fetch origin
git switch -c codex/review-oneid-email
SOURCE=origin/jinglin/oneid-p2-nophone
git log --reverse --oneline eb4d82db.."$SOURCE"
# 确认依次为镜像、登录、接线文档、权限及本次更名说明五条提交后执行
git cherry-pick -x 381431ee 9108c996 9d53fba2 "$SOURCE"
git diff --stat HEAD~4 HEAD
```

如有冲突，保留目标分支已有功能并逐项核对第 2 节，解决后 git add 对应文件并执行 git cherry-pick --continue。需要撤销本轮摘取时用 git cherry-pick --abort。第四条工作空间隔离修复请单开评审，确认管理员访问范围后单独执行 git cherry-pick -x 773837fb。合并代码不会自动切换共享 Daily。

## 4. 合并后验证

```bash
python3 -B deploy/keycloak/image/readiness_test.py
python3 -B deploy/keycloak/realm/bootstrap_flows_test.py
npm test -- src/lib/auth/oidc
npm --prefix apps/web test -- src/pages/enter-page.test.tsx src/pages/home-page.test.tsx src/lib/auth/email-action.test.ts src/lib/auth/keycloak-theme.test.ts
git diff --check
```

按仓库要求补跑 lint、完整测试、类型检查和构建。按[开发说明](开发说明.md)完成 39280 隔离环境验收。合并并不会自动更新共享 Daily。应用代码变动需重建 Web/API，身份版本由维护人按[部署说明](../deploy/keycloak/README.md)另行发布。验收通过后在 PR 附上提交 SHA、镜像 ID、输入指纹、发布编号、数据比对结果和未验证项。预发与生产另行评审，不能将 Daily 脚本改地址直接使用。
