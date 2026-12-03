# @innoscale/api

InnoScale 的控制面：在**前端不变**的前提下，把 Agent 对话的执行引擎换成 OpenCode 2.1.4。独立进程，不依赖 Next.js，复用仓库 `src/lib` 里不依赖 Next 的模块。

> **当前状态（2026-12-03）**：桥接（`src/bridge/`）只在测试里的假 OpenCode 上通过，**尚不能在真实的 `opencode serve` 上使用**——它依赖的按会话日志流在真实运行时上是空的。鉴权、会话映射、模型中转不受影响。原因和实测记录见 `docs/开发说明.md` 的「Agent 运行时：OpenCode」一节。

## 结构

| 目录 | 作用 | 去留 |
|------|------|------|
| `src/relay/` | OpenAI 兼容的模型中转 `/relay/v1/chat/completions`：模型主密钥只在这里 | 长期 |
| `src/opencode/` | OpenCode 2.1.4 的薄客户端、SSE 解析、全局事件读取 | 长期 |
| `src/runtime-sessions.ts` | 会话映射表 `agent_runtime_sessions` 的读写 | 长期 |
| `src/bridge/session.ts` | 确保运行时会话与界面历史一致（创建、导入、并发串行） | 长期 |
| `src/bridge/translator.ts` | OpenCode 事件 → 前端现有的流格式 | **临时**，官方 App 接入后删除 |
| `src/bridge/plugin.ts` | `POST /bridge/agent`：由 Next 的 `/api/agent` 转交过来 | 临时 |

Next 侧：`src/lib/agent-runtime.ts`（开关 `AGENT_RUNTIME`）、`src/lib/agent/agent-bridge-handoff.ts`（转交）。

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
| `AGENT_RUNTIME` | 否 | `legacy`（默认）或 `opencode`；为 `opencode` 时才注册桥接路由 |
| `OPENCODE_BASE_URL` | 否 | 默认 `http://opencode:4096` |
| `OPENCODE_PASSWORD` | opencode 时 | sidecar 的 Basic 密码（用户名固定 `opencode`） |
| `RELAY_KEY` | opencode 时 | sidecar 访问中转时出示的密钥 |
| `DEEPSEEK_API_KEY` / `DEEPSEEK_BASE_URL` | opencode 时 | 中转的上游，沿用应用已有的变量名；留空等于未设置，默认打 TokenHub |
| `RELAY_MODEL_MAP` | 否 | 转发前改写模型名，格式 `原名=上游名,原名=上游名`。中转打 DeepSeek 官方接口时写 `deepseek-v4.1-flash=deepseek-flash` |
| `OPENCODE_RUNTIME_ID` / `OPENCODE_RUNTIME_PIN` | 否 | 写进映射表，默认 `sidecar-local` / `2.1.4` |
| `OPENCODE_PROVIDER_ID` | 否 | `opencode.json` 里的 provider id，默认 `innoscale` |
| `PORT` / `HOST` / `LOG_LEVEL` | 否 | 默认 `8787` / `0.0.0.0` / `info` |

接口事实、启用步骤和第一版的限制见 `docs/开发说明.md` 的「Agent 运行时：OpenCode」一节。
