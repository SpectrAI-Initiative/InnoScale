# 邮箱续注册

适用于 Keycloak 26.8.2 的邮箱先验证注册流程。新邮箱沿用 Keycloak 默认注册。已有的本地启用身份只在未验证、没有凭证、同时等待邮箱验证和密码设置时恢复。续注册使用 Keycloak 原生 VERIFY_EMAIL 和 UPDATE_PASSWORD，重复提交同一身份有 60 秒冷却。

运行 `bash build.sh <已有输出目录>` 构建 JAR。将 JAR 挂载到 Keycloak 的 providers 目录并重新启动。使用 `configure.py` 的 `configure_flow` 复制现有默认注册流、替换注册用户创建动作，再绑定复制后的流程。回滚时将 realm 的 registrationFlow 改回原流程，再移除 provider。

该扩展依赖 Keycloak 注册表单 SPI。升级 Keycloak 时用隔离 Mailpit 验证新邮箱、未验证邮箱重发、已验证邮箱引导登录，以及从新链接进入单次密码设置。
