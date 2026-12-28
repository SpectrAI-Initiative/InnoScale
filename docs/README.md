# InnoScale 文档

第一次运行项目，先按[本地开发](ops/开发说明.md#从零开始本地开发)启动并登录。想追踪一条对话从发送到回显的过程，从[系统架构](architecture/架构.md)开始。

## 推荐阅读顺序

| 步骤 | 阅读 | 读完能做什么 |
|---|---|---|
| 1 · 运行 | [准备环境与本地启动](ops/开发说明.md#从零开始本地开发) | 接入 Daily，验证登录、发消息和刷新回显 |
| 2 · 理解 | [系统架构](architecture/架构.md) → [会话与主机](architecture/主机交互架构.md) | 追踪浏览器、控制面、沙箱和存储之间的请求 |
| 3 · 开发 | [仓库约定](../AGENTS.md) → [Web](../apps/web/README.md) 或 [API](../apps/api/README.md) | 定位模块和接口，运行对应检查 |
| 4 · 验收 | [对话生命周期](acceptance/对话生命周期验收.md) → [Daily 与计费](acceptance/计费与Daily总验收.md) | 用真实界面检查恢复、并发、隔离和扣费 |
| 5 · 发布 | [Daily 与预发](ops/开发说明.md#daily-与预发发布) → [生产切流与回滚](ops/开发说明.md#线上部署) | 核对目标、共享数据、CI 制品和回滚条件 |

> **预发与生产共用业务库、计费库、身份服务和 COS。** 清零余额、停用账号、模拟故障等实验只用隔离的测试环境和专用账号。发布前先读[环境对照](ops/开发说明.md#环境对照)。

## 按问题查阅

| 问题 | 设计与实现 | 操作或验证 |
|---|---|---|
| 登录后能看到谁的数据？ | [用户与数据隔离](architecture/用户与数据隔离.md) | [Keycloak](ops/Keycloak.md) · [HTTPS 证书与回调](ops/HTTPS部署.md) |
| 什么时候占用主机，如何恢复？ | [主机状态和配额](architecture/主机交互架构.md) · [Broker](../apps/api/src/broker/README.md) | [Selenium 运行说明](../accept/dialogue-lifecycle-selenium/README.md) |
| 对话界面与沙箱各装什么？ | [请求路径](architecture/架构.md) · [运行时镜像](architecture/OpenCode运行时镜像.md) | [OpenCode 联调](ops/开发说明.md#agent-运行时opencode) · [镜像构建](../deploy/opencode-bio/README.md) |
| 沙箱如何访问外部服务？ | [沙箱密钥隔离](architecture/沙箱密钥隔离.md) | [SCP Hub 检查与采样明细](acceptance/SCP-Hub可用性明细.md) |
| 用户操作和 Agent 执行如何埋点？ | [埋点](architecture/埋点.md) | [启用与 CLS 看板](architecture/埋点.md#2-配置与使用) |
| 用量如何结算和核对？ | [计费规则](architecture/计费.md) | [数据库与迁移](ops/数据库.md) · [Daily 验收](acceptance/计费与Daily总验收.md) |
| 如何增开一套预发？ | [环境边界](ops/开发说明.md#环境对照) | [平行预发构建](ops/平行预发构建.md) |

## 维护约定

- `architecture/` 解释组件职责、数据归属和接口行为。模块内部配置放在对应源码目录的 README。
- `ops/` 记录前置条件、操作顺序、验证和恢复方法。启动与发布从[开发说明](ops/开发说明.md)进入。
- `acceptance/` 写可重复执行的场景、预期和证据要求。单次执行记录留在测试报告或 CI 任务中，带日期的采样只作对照。
- 新增专题时在本页补入口，从相关正文互链。命令以各包的 `package.json` 为准，变更约定见 [AGENTS.md](../AGENTS.md)。
