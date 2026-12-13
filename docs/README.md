# 文档

先读 [架构.md](架构.md)（现行分层与 Compose），再按角色下钻。

| 谁看 | 文件 | 内容 |
|------|------|------|
| 人 | [架构.md](架构.md) | **现行**运行分层、请求路径、Sandbox Broker、代码模块、Compose 服务 |
| 人 | [开发说明.md](开发说明.md) | 从零起本地/线上栈、本地 HTTPS 自签证书（§6.1）、OpenCode、L1/I5/§7 脚本 |
| 人 | [HTTPS部署.md](HTTPS部署.md) | 线上 innoscale.cn HTTPS：证书下载、切换清单、身份迁移、故障对照（本地见开发说明 §6.1） |
| 人 | [用户与部署说明.md](用户与部署说明.md) | 注册、数据隔离、对话回显、部署拓扑 |
| 人 | [database.md](database.md) | MySQL / Drizzle 约定 |
| 人 | [keycloak-local.md](keycloak-local.md) | 云上 daily/prod Keycloak，同域 `/auth` |
| 人 | [计费与Daily总验收.md](计费与Daily总验收.md) | 计费设计与 Daily 验收权威 |
| 人 | [Agent-in-Sandbox与OpenCode脱Next总验收.md](Agent-in-Sandbox与OpenCode脱Next总验收.md) | 历史出门条（沙箱 + OpenCode + SPA；改造已完成，现行看架构.md） |
| 人 | [InnoScale-Sandbox弹性扩容需求.md](InnoScale-Sandbox弹性扩容需求.md) | 历史需求稿（实现以架构.md 为准） |
| 人 | [InnoScale-OpenCode-Runtime改造需求.md](InnoScale-OpenCode-Runtime改造需求.md) | 历史需求稿（实现以架构.md 为准） |
| Cursor | [AGENTS.md](../AGENTS.md) | 改代码约定 |

`AGENTS.md` 必须留在仓库根目录，否则 Cursor 不会每轮自动加载。
