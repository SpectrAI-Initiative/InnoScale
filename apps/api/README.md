# @innoscale/api

InnoScale 的控制面：Agent 会话运行在 OpenCode 2.1.4 上时，由这里提供模型中转和会话映射。独立进程，不依赖 Next.js，复用仓库 `src/lib` 里不依赖 Next 的模块。

OpenCode 的事件不做翻译：需求文档要求原样转发。曾经存在的翻译桥接已删除，原因见 `docs/开发说明.md` 的「Agent 运行时：OpenCode」一节。

## 结构

| 目录 | 作用 |
|------|------|
| `src/relay/` | OpenAI 兼容的模型中转 `/relay/v1/chat/completions`：模型主密钥只在这里 |
| `src/runtime-sessions.ts` | 会话映射表 `agent_runtime_sessions` 的读写 |

Next 侧：`src/lib/agent-runtime.ts`（开关 `AGENT_RUNTIME`）。开关为 `opencode` 时，旧的 `POST /api/agent` 返回 501。

## 命令

```bash
npm ci                      # 在本目录
npm run typecheck
npm test
npm run build               # tsup → dist/
npm start                   # node dist/index.js
npm run dev                 # tsx watch，开发用
```

## 环境变量

| 变量 | 必需 | 说明 |
|------|------|------|
| `DATABASE_URL` | 是 | 与应用相同的 MySQL 连接串 |
| `AGENT_RUNTIME` | 否 | `legacy`（默认）或 `opencode` |
| `OPENCODE_BASE_URL` | 否 | 默认 `http://opencode:4096` |
| `OPENCODE_PASSWORD` | opencode 时 | sidecar 的 Basic 密码（用户名固定 `opencode`） |
| `RELAY_KEY` | opencode 时 | sidecar 访问中转时出示的密钥 |
| `DEEPSEEK_API_KEY` / `DEEPSEEK_BASE_URL` | opencode 时 | 中转的上游，沿用应用已有的变量名；留空等于未设置，默认打 TokenHub |
| `RELAY_MODEL_MAP` | 否 | 转发前改写模型名，格式 `原名=上游名,原名=上游名`。中转打 DeepSeek 官方接口时写 `deepseek-v4.1-flash=deepseek-flash` |
| `OPENCODE_RUNTIME_ID` / `OPENCODE_RUNTIME_PIN` | 否 | 写进映射表，默认 `sidecar-local` / `2.1.4` |
| `PORT` / `HOST` / `LOG_LEVEL` | 否 | 默认 `8787` / `0.0.0.0` / `info` |

接口事实、启用步骤和已知限制见 `docs/开发说明.md` 的「Agent 运行时：OpenCode」一节。
