# 文档

| 谁看 | 文件 | 内容 |
|------|------|------|
| 人 | [开发说明.md](开发说明.md) | 本地容器开发、deps 镜像、线上 80 端口 gateway、COS 与 HTTPS、OpenCode 运行时冒烟 |
| 人 | [用户与部署说明.md](用户与部署说明.md) | 注册、数据隔离、对话回显、服务拓扑 |
| 人 | [keycloak-local.md](keycloak-local.md) | 云上 daily/prod Keycloak，同域 `/auth` |
| 人 | [计费与Daily总验收.md](计费与Daily总验收.md) | Credit 账本、TokenHub、OneID、计费 Daily 出门条 |
| 人 | [Agent-in-Sandbox与OpenCode脱Next总验收.md](Agent-in-Sandbox与OpenCode脱Next总验收.md) | **本版架构总验收**：沙箱 Agent、OpenCode 镜像、前端 SPA、清理遗留 Next |
| 人 | [InnoScale-OpenCode-Runtime改造需求.md](InnoScale-OpenCode-Runtime改造需求.md) | OpenCode Runtime / Gateway / 脱 Next / pin 架构合同 |
| 人 | [InnoScale-Sandbox弹性扩容需求.md](InnoScale-Sandbox弹性扩容需求.md) | Agent in Sandbox、Broker、L0–L3、限免配额 |
| 人 | [OpenCode-App构建物交接.md](OpenCode-App构建物交接.md) | 官方 App 构建物交付与挂载约定 |
| 人 | [ags-cold-start-2026-12.md](ags-cold-start-2026-12.md) | AGS / OpenCode 镜像冷启动实测 |
| 人 | [database.md](database.md) | MySQL / Drizzle |
| Cursor | [AGENTS.md](../AGENTS.md) | 改代码时的约定 |

`AGENTS.md` 放在仓库根目录。这是 Cursor 的约定，换位置或改文件名之后，它不会在每次改代码时自动读。
