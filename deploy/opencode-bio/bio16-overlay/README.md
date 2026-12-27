# bio16-overlay 构建输入

本目录由[依赖层 Dockerfile](../Dockerfile.bio17)引用，包含依赖锁、兼容模块和技能检查脚本。它没有独立的发布流程。

镜像构建与验收见[上级手册](../README.md)。更新镜像时沿用目标环境现有的 AGS 工具，SCP Hub 凭据按[密钥隔离](../../../docs/architecture/沙箱密钥隔离.md)留在控制面。
