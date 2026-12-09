# 文档

| 谁看 | 文件 | 内容 |
|------|------|------|
| 人 | [开发说明.md](开发说明.md) | 本地容器开发、deps 镜像、线上 gateway、COS 与 HTTPS 契约 |
| 人 | [HTTPS部署.md](HTTPS部署.md) | innoscale.cn HTTPS：证书、切换清单、身份迁移、故障对照 |
| 人 | [用户与部署说明.md](用户与部署说明.md) | 注册、数据隔离、对话回显、服务拓扑 |
| 人 | [keycloak-local.md](keycloak-local.md) | 云上 daily/prod Keycloak，同域 `/auth` |
| 人 | [计费与Daily总验收.md](计费与Daily总验收.md) | 计费设计、边界、契约与 Daily 人工验收的唯一权威文档 |
| 人 | [InnoScale-Sandbox弹性扩容需求.md](InnoScale-Sandbox弹性扩容需求.md) | Agent 执行面外置：Sandbox/云主机弹性扩容与隔离 |
| 人 | [InnoScale-OpenCode-Runtime改造需求.md](InnoScale-OpenCode-Runtime改造需求.md) | 沙箱内 OpenCode Runtime；控制面脱 Next；官方 App 嵌入；源码留存 `resource/opencode/`；删除 `plugins/` |
| Cursor | [AGENTS.md](../AGENTS.md) | 改代码时的约定 |

`AGENTS.md` 放在仓库根目录。这是 Cursor 的约定，换位置或改文件名之后，它不会在每次改代码时自动读。
