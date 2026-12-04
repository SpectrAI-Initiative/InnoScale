import fs from "node:fs";
import path from "node:path";
import { readJsonIfPresent } from "./pins.mjs";

/** Routes a Gateway must pass for chat, tools and permissions to work. */
const KEY_ROUTES = [
  ["GET", "/api/info"],
  ["GET", "/api/event"],
  ["POST", "/api/session"],
  ["GET", "/api/session/{sessionID}"],
  ["PATCH", "/api/session/{sessionID}"],
  ["DELETE", "/api/session/{sessionID}"],
  ["POST", "/api/session/{sessionID}/prompt"],
  ["POST", "/api/session/{sessionID}/interrupt"],
  ["GET", "/api/session/{sessionID}/permission"],
  ["POST", "/api/session/{sessionID}/permission/{requestID}/reply"],
  ["GET", "/api/session/{sessionID}/message"],
  ["GET", "/api/provider"],
  ["GET", "/api/model"],
  ["GET", "/api/config"],
  ["GET", "/api/agent"],
  ["GET", "/api/project"],
  ["GET", "/api/location"],
  ["POST", "/api/worktree"],
  ["GET", "/api/fs/list"],
  ["GET", "/api/fs/read/*"],
  ["GET", "/api/experimental/session/{sessionID}/export"],
];

/**
 * What the Gateway should refuse to forward: `[methods, path prefix, reason]`, where `methods` null means every
 * method under the prefix. Where only some methods are listed, the others are reads the App makes and are among
 * its ordinary routes.
 */
const BLOCKED = [
  [null, "/api/pair", "配对：用一次性码换会话令牌，等于绕过控制面发放的凭证。有围栏时运行时自己也答 `403`（见上）"],
  [null, "/auth/connect", "配对链接的落地页，同上"],
  [null, "/api/credential", "各模型厂商的凭证库"],
  [
    ["POST", "PUT", "PATCH", "DELETE"],
    "/api/integration",
    "连接厂商账号：用 key 或 OAuth 换令牌。只读的列表和详情是 App 的普通路由，它一加载就读",
  ],
  [null, "/api/experimental/integration", "同上，加 wellknown 集成"],
  [null, "/api/debug", "调试与性能剖析接口：heap dump 是服务进程的内存"],
  [null, "/api/experimental/machine", "把别的机器挂成执行节点"],
  [null, "/api/experimental/browser/tunnel", "浏览器隧道升级"],
  [null, "/api/experimental/push", "移动端推送订阅"],
  [null, "/api/experimental/space", "客户端之间经运行时同步的键值空间，为别的客户端准备的"],
];

/**
 * Routes that execute or configure outside the agent loop; forwarding them is a policy decision. Each is
 * `[methods, prefix, what it does]`: `methods` null means every method under the prefix. Only what acts is
 * here; the reads under the same prefixes that the App makes on loading are its ordinary routes.
 */
const PRIVILEGED = [
  [["POST", "DELETE"], "/api/shell", "起 shell 命令，不经模型、不触发审批（列表、详情和输出是只读的，列为普通路由）"],
  [["POST"], "/api/session/{sessionID}/shell", "在会话的目录里起 shell 命令，不经模型、不触发审批"],
  [
    ["PATCH"],
    "/api/project/{projectID}",
    "改项目的规范目录和启动脚本：脚本在下一次建 worktree 时以运行用户执行，不经模型、不触发审批",
  ],
  [["PATCH"], "/api/experimental/config", "改全局运行时配置：provider、审批规则都能改。provider 的地址也在其中，改了之后模型请求（带着 Relay 凭证）就发往别处"],
  [["PATCH", "DELETE"], "/api/permission/saved", "修改或删除持久化的放行规则"],
  [["POST"], "/api/plugin/check", "检查插件更新"],
  [["POST"], "/api/plugin/update", "更新插件包，更新后的插件会以代码运行"],
  [null, "/api/pty", "伪终端"],
  [null, "/api/experimental/persistent-pty", "持久伪终端"],
  [["POST", "DELETE"], "/api/experimental/session/{sessionID}/terminal", "在会话里起持久伪终端（列出和读取是只读的，列为普通路由）"],
  [null, "/api/experimental/client-mcp", "把浏览器一侧的 MCP 服务器接给 agent"],
  [null, "/api/experimental/mcp", "增删、连接 MCP 服务器：以运行用户起进程，或连到别处"],
  [
    ["POST", "DELETE"],
    "/api/experimental/automation",
    "定时或按事件执行提示词、代码或 shell 命令（列表和详情是只读的，列为普通路由）",
  ],
  [null, "/api/experimental/generate", "不经会话直接调用模型（文本、图片、视频、判断）：计入成本，不留会话记录"],
  [["POST"], "/api/session/{sessionID}/generate", "用会话的上下文直接调用模型生成一段文字，不计入会话历史"],
  [["POST"], "/api/websearch", "直接发起网页搜索"],
  [["POST"], "/api/experimental/voice/session", "用服务端的凭证建立语音会话"],
  [["PUT"], "/api/session/{sessionID}/environment", "替换会话里 shell 命令的环境变量"],
  [["POST"], "/api/location/reload", "重载配置"],
  [["POST"], "/api/vcs/init", "在工作区初始化版本库"],
];

function deref(openapi, schema, depth = 0) {
  if (!schema || typeof schema !== "object") return schema;
  if (schema.$ref) {
    const name = schema.$ref.split("/").at(-1);
    return depth > 12 ? { name } : deref(openapi, openapi.components?.schemas?.[name], depth + 1);
  }
  if (schema.anyOf) return schema.anyOf.map((item) => deref(openapi, item, depth + 1));
  return schema;
}

function identifier(schema) {
  const resolved = Array.isArray(schema) ? schema[0] : schema;
  return resolved?.$ref?.split("/").at(-1) ?? resolved?.identifier ?? resolved?.title;
}

/** Top-level request body fields, required ones marked. */
function bodyFields(openapi, operation) {
  const media = operation.requestBody?.content?.["application/json"];
  if (!media) return "";
  const schema = deref(openapi, media.schema);
  const properties = Object.keys(schema?.properties ?? {});
  const required = new Set(schema?.required ?? []);
  return properties.map((name) => (required.has(name) ? `**${name}**` : name)).join(", ") || "—";
}

function responseShape(openapi, operation) {
  const content = operation.responses?.["200"]?.content ?? {};
  const [type, media] = Object.entries(content)[0] ?? [];
  if (!media) return "—";
  if (type.includes("event-stream")) return "SSE";
  const direct = identifier(media.schema);
  if (direct) return direct;
  // Inline `{ data: … }` wrappers are named after what they wrap.
  const data = deref(openapi, media.schema)?.properties?.data;
  if (data?.items) return `[${identifier(data.items) ?? "item"}]`;
  return (data && identifier(data)) || type;
}

/** Routes equal to a prefix or below it; `{param}` segments match any single segment. */
function countRoutes(routes, prefix) {
  const pattern = new RegExp(
    `^${prefix
      .split("/")
      .map((segment) => (segment.startsWith("{") ? "[^/]+" : segment.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&")))
      .join("/")}(?:/|$)`,
  );
  return routes.filter(({ route }) => pattern.test(route)).length;
}

/** Whether an entry of BLOCKED or PRIVILEGED, `[methods, prefix, …]`, is about this method and route. */
function under([methods, prefix], { method, route }) {
  return (methods === null || methods.includes(method)) && countRoutes([{ route }], prefix) > 0;
}

function findOperation(openapi, method, route) {
  return openapi.paths?.[route]?.[method.toLowerCase()];
}

function eventTypes(openapi) {
  const parameter = findOperation(openapi, "GET", "/api/event")?.parameters?.find((item) => item.name === "types");
  return deref(openapi, parameter?.schema)[0]?.enum ?? [];
}

function allRoutes(openapi) {
  const routes = [];
  for (const [route, operations] of Object.entries(openapi.paths ?? {})) {
    for (const [method, operation] of Object.entries(operations)) {
      if (["get", "post", "put", "patch", "delete"].includes(method)) {
        routes.push({ method: method.toUpperCase(), route, id: operation.operationId, operation });
      }
    }
  }
  return routes.sort((a, b) => a.route.localeCompare(b.route) || a.method.localeCompare(b.method));
}

/** Routes whose operation text says they upgrade to WebSocket or a binary stream. */
function upgradeRoutes(openapi) {
  return allRoutes(openapi).filter(({ operation }) => /websocket|upgrade/i.test(JSON.stringify(operation)));
}

/**
 * Sorts every route of the API into the four things a Gateway can do with it: pass it (chat, tools and
 * permissions need it), refuse it, decide about it (it executes or configures outside the agent loop),
 * or pass it as an ordinary route of the App. A route is in exactly one list.
 */
export function classifyRoutes(openapi) {
  const classes = { key: [], blocked: [], privileged: [], rest: [] };
  for (const entry of allRoutes(openapi)) {
    const key = KEY_ROUTES.find(([method, route]) => method === entry.method && route === entry.route);
    const blocked = BLOCKED.find((rule) => under(rule, entry));
    const privileged = PRIVILEGED.find((rule) => under(rule, entry));
    if (key) classes.key.push({ ...entry, reason: "" });
    else if (blocked) classes.blocked.push({ ...entry, reason: blocked[2] });
    else if (privileged) classes.privileged.push({ ...entry, reason: privileged[2] });
    else classes.rest.push(entry);
  }
  return classes;
}

/**
 * Matches a concrete path of a declared route: `{param}` is one segment, a trailing `*` the rest of the path,
 * a line break included (a decoded `%0A` is part of a file name, and `.` alone matches none).
 */
function routePattern(declared) {
  const segments = declared
    .split("/")
    .map((segment) => (segment === "*" ? "[\\s\\S]+" : segment.startsWith("{") ? "[^/]+" : segment.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  return new RegExp(`^${segments.join("/")}/?$`);
}

/**
 * A request path as this runtime reads it: split on `/`, every segment decoded once, repeated and trailing
 * slashes ignored, `.` and `..` not resolved and a decoded slash not a separator. Case is kept, although
 * the runtime ignores it under `/api/`: a Gateway is to match what this returns as written, exactly, and
 * to forward nothing else, which is stricter than the runtime and so cannot be talked past. A Gateway that
 * matched routes on the path as written but refused only what it knew would be: `//api/%63redential` and
 * `/api/CREDENTIAL` all reach the handler of `/api/credential`.
 *
 * Returns `{ segments, pathname, search }`: the decoded segments; `pathname`, them joined again with a
 * decoded slash inside a segment kept as `%2F`, which is the form to match declared routes against; and the
 * query with its `?`. Undefined for a path the runtime would not read as a route: a segment that is `.` or
 * `..`, or percent-encoding that does not decode.
 */
export function readPath(route) {
  const cut = route.indexOf("?");
  const segments = [];
  for (const raw of (cut === -1 ? route : route.slice(0, cut)).split("/")) {
    if (raw === "") continue;
    let segment;
    try {
      segment = decodeURIComponent(raw);
    } catch {
      return undefined;
    }
    if (segment === "." || segment === "..") return undefined;
    segments.push(segment);
  }
  return {
    segments,
    pathname: `/${segments.map((segment) => segment.replaceAll("/", "%2F")).join("/")}`,
    search: cut === -1 ? "" : route.slice(cut),
  };
}

/**
 * The entry of the four lists a concrete request is on, or undefined for a path the API does not declare
 * or does not read as one of its routes. `route` is the runtime's own path, without the Gateway's prefix,
 * query included or not, and is read as the runtime reads it (`readPath`).
 */
export function classifyEntry(classes, method, route) {
  const path = readPath(route);
  if (!path) return undefined;
  // The most specific declaration wins: `/api/session/active` is not `/api/session/{sessionID}`.
  const literals = (declared) => declared.split("/").filter((segment) => segment !== "*" && !segment.startsWith("{")).length;
  return Object.values(classes)
    .flat()
    .filter((candidate) => candidate.method === method && routePattern(candidate.route).test(path.pathname))
    .sort((a, b) => literals(b.route) - literals(a.route) || b.route.length - a.route.length)[0];
}

/** Which of the four lists a concrete request is on; `outside` for a path the API does not declare. */
export function classifyRequest(classes, method, route) {
  const entry = classifyEntry(classes, method, route);
  if (!entry) return "outside";
  return ["key", "blocked", "privileged", "rest"].find((name) => classes[name].includes(entry));
}

/** Renders `pins/<pinId>/protocol.md`: the pin's declared protocol plus what a smoke run observed. */
export function renderProtocol({ pin, version, openapi, smoke, generatedAt = new Date().toISOString() }) {
  const declared = eventTypes(openapi);
  const observed = new Set(smoke?.eventTypes ?? []);
  const samples = smoke?.samples ?? {};
  const routes = allRoutes(openapi);
  const lines = [];
  const push = (line = "") => lines.push(line);

  push(`# OpenCode 协议清单：${pin.pinId}`);
  push();
  push("> 由 `node resource/opencode/tools/pin.mjs protocol` 生成，请勿手改。");
  push("> 声明部分来自该 pin 自带的 `packages/protocol/openapi.json`，实测部分来自 `smoke` 命令的报告。");
  push();
  push("| 项 | 值 |");
  push("|---|---|");
  push(`| pin | ${pin.pinId} |`);
  push(`| 上游 | ${pin.upstream.tag} @ ${pin.upstream.commit.slice(0, 12)} |`);
  push(`| OpenCode 版本 | ${version}（runtime 的 \`/api/info\` 与 App 构建物都报告这个值） |`);
  push(`| 补丁系列 | ${pin.patchesSeries === "none" ? "无" : pin.patchesSeries.slice(0, 12)} |`);
  push(`| 实测 | ${smoke ? `${observed.size} / ${declared.length} 种事件被触发，共 ${smoke.eventCount} 条；${smoke.checks.filter((check) => check.ok).length}/${smoke.checks.length} 项检查通过` : "尚未在本机冒烟，只有声明部分"} |`);
  push(`| 生成时间 | ${generatedAt} |`);
  push();

  push("## 1. 基本约定");
  push();
  push("- **前缀**：所有 HTTP 接口都在 `/api/*` 下；静态 App 在 `/`。");
  push("- **鉴权**：两种凭证。上游的是 `Authorization: Basic base64(opencode:<服务密码>)`；这个 pin 另加 `Authorization: Bearer <Runtime Ticket>`（需求 §6.4 第 2 条，Ed25519 签名的 JWT，声明 `sandboxId`、`opencodeSessionId`、`userId`、`exp`）。两种都不带或带错一律 `401`，响应体 `{\"_tag\":\"UnauthorizedError\",\"message\":\"Authentication required\"}`。镜像建议 Broker 不传服务密码：上游在没有密码时自己随机生成一个，只留在服务进程的内存里（pin 的补丁让它不进日志），Gateway 的 Ticket 就是唯一的入口（见 §6）。");
  push("- **Ticket 的有效期**：运行时对 `exp` 留 5 秒时钟偏差，并且**拒收 `exp` 在一小时之后的票**，和拒收过期的票一样答 `401`（pin 的补丁）：票是发给携带它的那一个请求的，在 Gateway 与沙箱之间它就是一份在外的凭证，控制面签票时 TTL 写错了也不能变成一张长期的票。控制面签票的 TTL 应当是秒级（本仓库的参考实现默认 30 秒，见 `tools/lib/ticket.mjs`）。");
  push("- **错误体**：统一形如 `{\"_tag\":\"<错误名>\",\"message\":\"…\"}`。");
  push("- **SSE**：`GET /api/event`，可选 `?types=a,b` 过滤类型。每一帧只有一行 `data:`，内容是一个 JSON 信封，**没有 `event:` 行**，类型在信封的 `type` 字段：");
  push();
  push("```json");
  push(JSON.stringify(samples["session.text.delta"] ?? { id: "evt_…", created: 0, type: "session.text.delta", location: { directory: "…" }, data: {} }, null, 2));
  push("```");
  push();
  push("  `data` 是事件自己的字段，几乎所有会话事件都带 `sessionID`。带 `durable` 的事件有单调递增的 `seq`。");
  push("- **流是易失的，也没有游标**：`GET /api/event` 只有 `types` 一个参数，没有 `after`、`cursor`，事件信封里也没有可以让客户端带回来的事件 ID；慢消费者会溢出，断开期间的事件不会补发。重新订阅就是一个新的订阅，从那一刻起的事件才会到达。一条连接收到的是运行时的**全部**事件：`types` 只按类型过滤，没有按会话或目录过滤的参数。Gateway 按浏览器的连接一一透传即可，不必为每个会话各开一条上游连接；一个浏览器连接对应一条上游连接，连接数随标签页数走，这是验收表里「单会话事件不得拖死控制面」在这条运行时上的事实依据。");
  push("- **断线之后怎么补**：靠各资源自己的接口，它们才带游标。会话的消息用 `GET /api/session/{id}/message`（`cursor` 翻页，`order=asc` 从头拉）读全量，这是补齐一页界面的正路；会话日志用 `GET /api/experimental/session/{id}/log?after=`；后台 shell 的输出用 `GET /api/shell/{id}/output?cursor=`；仍在等待的审批用 `GET /api/session/{id}/permission` 列出。官方 App 自己就是这样恢复的（`e2e` 里的刷新与断线重连）。");
  push("- **会话 ID** 形如 `ses_…`，消息 `msg_…`，权限请求 `per_…`，工具调用由模型给出（如 `call_…`）。");
  push();
  push("模型调用失败时，运行时把 Relay 的答复告诉客户端，但不带它自己出示的凭证（`smoke` 每次复核：失败回合的事件、消息、导出、会话信息里都没有 Relay 凭证）：");
  push();
  push("- Relay 答鉴权错误（实测 `401`）：回合立刻以 `session.execution.failed` 结束，先有 `session.step.failed`。错误对象是 `{\"type\":\"provider.auth\",\"message\":…,\"status\":401,\"response\":{\"body\":…}}`，进事件、也进会话消息（那条消息 `outcome` 为 `failed`），浏览器看得到。**所以 Relay 的错误正文里不能带凭证**：它原样到达浏览器。");
  push("- Relay 答 `5xx`、断开连接，或声明是事件流却发了别的内容：运行时当作一时的故障，自动重试 10 次（实测三种情况都是约 85–90 秒，间隔从 2 秒逐次加长到 12 秒），每次重试发一条 `session.retry.scheduled`（带第几次尝试），其间会话保持忙碌；10 次都失败后回合以 `session.execution.failed` 结束，错误类型依次是 `provider.internal`、`provider.transport`、`provider.invalid-output`。控制面的 Relay 应当只对真正一时的故障答 `5xx`，其余答明确的 `4xx`，用户才不必等上这一分半钟。");
  push();

  push("## 2. 经 Gateway 的路径映射");
  push();
  push("官方 App 构建物的服务地址是同源 `/api/opencode`，SDK 在其后拼接 `api/<路由>`，所以浏览器实际发出的是：");
  push();
  push("```text");
  push("浏览器  GET /api/opencode/api/event");
  push("Gateway 剥掉 /api/opencode  →  沙箱 GET /api/event");
  push("```");
  push();
  push("即 **原样保留 `/api/…`，只去掉 `/api/opencode` 前缀**。SSE 需要流式透传；§5 的路由需要 WebSocket 升级；§6 的路由不应转发。");
  push();
  push("运行时读路径比看上去宽松，Gateway 匹配时必须至少和它一样宽，否则拦不住：");
  push();
  push("- 以字面的 `/api/` 开头才算接口（这一段原样比较），其余路径都不是接口（`GET` 得到的是 App 的页面）；");
  push("- `/api/` 之后每段百分号解码一次，连续的和末尾的 `/` 不计，**不分大小写**；`.` 和 `..` 段不解析（答 `404`），解码出来的 `/` 也只是一段里的一个字符。");
  push();
  push("所以 `/api/%63redential`、`/api//credential`、`/api/CREDENTIAL` 到了运行时都是 `/api/credential`，`POST /api/PAIR` 就是配对。拿原样去匹配、只按拒绝名单拦的 Gateway，会被换个写法绕过。");
  push();
  push("因此 Gateway 剥掉前缀后这样匹配：以 `/` 分段，每段解码一次，空段去掉，`{param}` 是一段、`*` 是余下的路径，然后**按原样、区分大小写**地与本 pin 声明的接口逐字比对。只有规范化之后恰好是声明过的某个接口（§4 与 §6 的四张表，附录列全）才转发，并且转发规范化后的那个路径，运行时读到的才是 Gateway 匹配过的；其余路径一律不转发。声明的接口没有两个只差大小写，所以逐字比对放行的那一个，就是运行时执行的这一个。");
  push();
  push("本仓库的模拟 Gateway（`tools/lib/gateway.mjs`）就是这么做的：`e2e` 命令据此证明官方 App 不需要声明之外的任何路径，`smoke` 每次用上面几种写法复核它。");
  push();
  push("请求里的 `location[directory]` 查询参数（或 `x-opencode-directory` 头）指定工作目录。Gateway 原样转发即可：镜像里它只能是沙箱的工作区、App 在数据目录里建的 worktree，或二者之下的目录，别的目录与不存在的目录一样得到 `404 LocationNotFoundError`（pin 补丁，见 §6）。请求里以路径指到文件的参数（`fs/list`、`fs/write` 的 `path`）和提示词附带的文件（`files[].uri`）同理。");
  push();
  push("`GET /api/info` 只返回版本、pid、临时目录和能力，不带运行时自己的主机名和监听地址（pin 补丁，见 §6）。");
  push();

  push(`## 3. 事件类型（声明 ${declared.length} 种${smoke ? `，实测 ${observed.size} 种` : ""}）`);
  push();
  push("| 事件 | 实测到的 `data` 字段 | 冒烟中出现 |");
  push("|---|---|---|");
  for (const type of declared) {
    const keys = samples[type]?.data && typeof samples[type].data === "object" ? Object.keys(samples[type].data).join(", ") : "";
    push(`| \`${type}\` | ${keys} | ${observed.has(type) ? "是" : ""} |`);
  }
  push();
  push("一轮普通回复依次出现：`session.inbox.enqueued` → `session.execution.started` → `session.inbox.delivered` → `session.step.started` → `session.step.first-token` → `session.text.started` → `session.text.delta`×N → `session.text.ended` → `session.step.ended` → `session.usage.updated` → `session.execution.succeeded`。");
  push("需要审批的工具在 `session.tool.called` 之后发出 `permission.asked`，回复后是 `permission.replied`。拒绝一次审批的回合以 `session.execution.interrupted` 收尾。");
  push();
  push("`question` 工具向用户提问时不发 `permission.asked`，而是发 `form.created`：表单列在 `GET /api/session/{id}/form`（`metadata.kind` 为 `question`，字段的键是 `q0`、`q1`…），客户端用 `POST /api/session/{id}/form/{formID}/reply` 回答，请求体 `{\"answer\":{\"q0\":\"<选项>\"}}`，答 `204`，随后是 `form.replied`，答案回到模型。`websearch` 第一次用时也以一个表单问用户是否允许网页搜索（`metadata.kind` 为 `websearch.provider`）。这几条表单路由是 App 的普通路由，Gateway 照常转发。");
  push();

  push("## 4. 关键路由");
  push();
  push("请求体字段加粗的为必填。");
  push();
  push("| 方法 | 路径 | operationId | 请求体 | 200 响应 |");
  push("|---|---|---|---|---|");
  for (const [method, route] of KEY_ROUTES) {
    const operation = findOperation(openapi, method, route);
    if (!operation) {
      push(`| ${method} | \`${route}\` | _该 pin 没有这条路由_ | | |`);
      continue;
    }
    push(`| ${method} | \`${route}\` | ${operation.operationId} | ${bodyFields(openapi, operation)} | ${responseShape(openapi, operation)} |`);
  }
  push();
  push("建立会话时就可以带上审批规则，例如只要 shell 需要审批：`{\"location\":{\"directory\":\"<工作区>\"},\"model\":{\"providerID\":\"innoscale\",\"id\":\"<模型>\"},\"permissions\":[{\"action\":\"shell\",\"resource\":\"*\",\"effect\":\"ask\"}]}`。回复审批的请求体是 `{\"decision\":\"once|always|reject\"}`。");
  push();
  push("`GET /api/config`、`/api/provider`、`/api/provider/{id}`、`/api/model`、`/api/model/default` 返回的 provider 设置里，这个 pin 去掉了 `apiKey` 和 `tls`（pin 补丁，见 §6）：其余字段原样保留，官方 App、TUI 和 SDK 都不读这两项。");
  push();
  push("`GET /api/model` 只提供 Relay 的那一个模型（`innoscale/<模型 ID>`，默认 `innoscale-relay`），`/api/model/default` 就是它，带写明的上下文和输出上限：OpenCode 自带的 provider 在镜像的配置里被策略关掉，会话选不到它们的模型（选了答 404，或落回默认模型）。运行时启动后的一两秒内目录还在装载，这两个接口可能先答空、或短暂列出别的模型名，客户端等 Relay 的模型出现再读。");
  push();
  push("内置工具名：`read`、`write`、`edit`、`glob`、`grep`、`shell`、`webfetch`、`websearch`、`question`、`skill`、`subagent`、`execute`（审批规则里的 `action` 用这些名字；v1 的 `bash`、`list` 在这个 pin 里不存在）。");
  push();

  const upgrades = upgradeRoutes(openapi);
  const sessionRoutes = routes.filter(({ route }) => route.includes("{sessionID}")).length;
  push("## 5. 需要 WebSocket 或二进制流升级的路由");
  push();
  push("| 方法 | 路径 | operationId | 说明 |");
  push("|---|---|---|---|");
  for (const { method, route, id, operation } of upgrades) {
    push(`| ${method} | \`${route}\` | ${id} | ${(operation.summary ?? "").replaceAll("|", "\\|")} |`);
  }
  push();
  push("官方 App 的内置终端依赖 PTY 的 WebSocket；Gateway 不升级这些连接时终端不可用，其余功能不受影响。");
  push();

  push("## 6. Gateway 不应转发的路由");
  push();
  push("### 运行时自己挡住的");
  push();
  push("下面几条是这个 pin 的补丁和镜像做到的，Gateway 原样转发也绕不过去；`smoke` 每次都会逐条复核。围栏外会话的那几行，冒烟先让一个不带围栏的运行时把会话存进数据目录，再在带围栏的运行时上复核；补丁自带的测试 `packages/server/test/perimeter.test.ts`（路径里的、查询串和请求体里的会话、配对、worktree 的名字和项目的规范目录都在里面）构建镜像时逐条跑。");
  push();
  push("| 什么 | 结果 |");
  push("|---|---|");
  push("| `GET /api/config`、`/api/provider*`、`/api/model*` | provider 设置里没有 `apiKey`、`tls`。上游原样返回沙箱的 Relay 凭证，而官方 App 一加载就会请求这三组路由 |");
  push("| `location[directory]`、`x-opencode-directory` 指向工作区之外 | `404 LocationNotFoundError`，与不存在的目录一样。上游允许任何目录，文件路由（`/api/fs/read/*` 等）便成了运行用户可读文件的读取器，密码文件、配置文件都在其中 |");
  push("| 指向工作区内的符号链接，目标在外面 | 同上 `404`：两侧都先解析真实路径 |");
  push("| `POST /api/session`、`POST /api/experimental/session/import` 请求体里的 `location.directory`，`POST /api/session/{id}/move` 请求体里的 `directory` 指向外面 | `404 LocationNotFoundError`（这三条路由原先不声明它；补丁把它加进了声明，上文的 OpenAPI 表仍来自上游原文件）。会话路由的目录取自请求体，不经过上面那条检查 |");
  push("| `POST /api/worktree` 把新 worktree 的父目录指到外面 | `WorktreeError: Invalid worktree directory`。按解析符号链接后的真实路径判断 |");
  push("| `POST /api/worktree` 的 `name` 带 `..` | 同上 `WorktreeError`。上游把 name 原样接到父目录后面，带 `../..` 就把项目的一份检出写到运行用户能写的任何地方，越过围栏；现在 worktree 只建在它的父目录之下，有没有围栏都一样 |");
  push("| `PATCH /api/project/{id}` 把项目的规范目录（worktree 从它检出）改到工作区之外 | `404 ProjectNotFoundError`，与不存在的项目一样 |");
  push("| `POST /api/pair`、`/auth/connect/{code}`（配对） | `403 ForbiddenError`，不发配对码，也就换不到令牌。上游用一次性码换出的会话令牌有效 30 天、用服务密码签名，而服务进程运行期间密码不换：拿着几秒钟 Ticket 的客户端等于换到了一个月的凭证 |");
  push("| `GET /api/fs/list` 的 `path` 指向工作区之外 | `404 FileNotFoundError`。上游不约束这个参数，请求能列出运行用户可读的任何目录 |");
  push("| `POST /api/experimental/fs/write` 的 `path` 指向工作区之外 | `404 FileNotFoundError`。上游有意不约束它，请求能改写运行时自己的配置；现在只能写进工作区和运行时的临时目录，App 把用户附带的文件暂存在那里（这个 `404` 只写在 pin 自己的 OpenAPI 文件里，本文的表来自上游原文件） |");
  push("| 提示词的 `files[].uri` 指向工作区之外的 `file:` URL | `400 InvalidRequestError`，`Unable to read attachment`。上游由服务端读出这个文件发给模型，附上配置文件就把 Relay 凭证发给了模型，也写进了会话历史 |");
  push(`| 位置在围栏之外的会话 | 凡路径里带会话 ID 的路由（该 pin 的 API 里共 ${sessionRoutes} 个）一概 \`404 LocationNotFoundError\`，也不能以它为父新建子会话：它的消息、上下文、导出、日志、终端、删除，都一样。这样的会话只可能来自加围栏之前保存的数据 |`);
  push("| 用查询串或请求体指名围栏外的会话：`GET /api/experimental/artifacts?sessionID=`（和创建路由的请求体）、`POST /api/experimental/automation`，以及自动化的列表和管理路由 | 一律答「不存在」（`404`），和路径里指名它一样；不带会话也不带目录的自动化请求 `400 InvalidRequestError`（上游会在家目录里跑它）。上游这几处不问围栏（补丁 0010） |");
  push("| `GET /api/experimental/session/stats` | 只统计围栏之内的会话。上游把库里的每个会话都算进去，加围栏之前保存在别处的也在内（补丁 0010） |");
  push("| `POST /api/session` 不带目录、不带父会话，而服务进程的工作目录在围栏之外 | `404 LocationNotFoundError`。上游把会话建在服务的工作目录里，不问围栏；镜像在 `/workspace` 里启动服务，所以只有宿主自己在别处启动它才遇得到（补丁 0010） |");
  push("| `GET /api/info` | 不带 `hostname` 和 `urls`，路由就绪之前的 `503` 应答里也不带。上游在这里返回运行时自己的主机名和监听地址，而浏览器是必须拿到这条路由的 |");
  push("| `POST /api/debug/heap-dump?directory=<工作区>` | heap dump 是服务进程的内存，里面有 Relay 凭证；写进工作区就能经文件路由读回。有围栏时它固定写日志目录 |");
  push("| 不传服务密码 | 上游随机生成一个，只留在服务进程的内存里；上游原本还把它打印到标准输出，pin 的补丁去掉了这一行，读沙箱日志的人也就拿不到。沙箱里的一切都以同一个用户运行，Broker 传入的密码（文件或变量）agent 工具和终端都读得到；不传就没有可读的 |");
  push();
  push("围栏的根是 `INNOSCALE_WORKSPACE_DIR`（镜像默认 `/workspace`）和 `<数据目录>/worktree`。App 在 git 项目上新建会话时默认建 worktree，就在后一个根下。凡是按路径判断的地方（文件路由、写入、附件、新 worktree 的父目录），工作区内的符号链接按它指向的真实位置算：指向外面的，就是外面。");
  push();
  push("镜像还做一件事：挂进来的工作区通常不归运行用户所有（在宿主机上克隆后交过来），git 会因此拒绝工作。入口脚本让 git 信任所有目录，否则运行时把检出当成普通目录，App 新建会话时的 worktree 流程会失败，agent 跑的每一条 git 命令也一样。");
  push();

  const classes = classifyRoutes(openapi);
  push(`### 不应转发`);
  push();
  push(`该 pin 的 API 共 ${routes.length} 个接口，下面把它们分完：要么是 §4 的关键路由，要么在下面三张表里，每个接口只在一处。`);
  push();
  push("这些要么能绕开控制面的凭证，要么会把沙箱连到别处。是否放行由控制面决定，这里只列出事实。同一个前缀下只读的接口（方法一栏为「全部」时没有例外）不在此列，在下面的普通路由里。写别的路径到同一个接口是到不了的（§2）：按规范化后的路径匹配，不在下表路径上的请求不转发。");
  push();
  push("| 前缀 | 拦截的方法 | 原因 | 接口 |");
  push("|---|---|---|---|");
  for (const [methods, prefix, reason] of BLOCKED) {
    const matched = classes.blocked.filter((entry) => under([methods, prefix], entry));
    push(`| \`${prefix}\` | ${methods === null ? "全部" : methods.join(", ")} | ${reason} | ${matched.map((entry) => entry.method).join(", ")} (${matched.length}) |`);
  }
  push();
  push("### 转发前需要控制面决定");
  push();
  push("这些能在 agent 循环之外执行、起进程或改配置。官方 App 的部分功能会用到其中一些（终端、后台 shell 命令），转发前需要控制面逐条决定；它一加载就会调用的那些只读接口（集成列表、shell 列表、自动化列表、会话的终端列表、会话目标）不在这里，在普通路由里。");
  push();
  push("| 接口 | 能做什么 |");
  push("|---|---|");
  for (const entry of classes.privileged) push(`| \`${entry.method} ${entry.route}\` | ${entry.reason} |`);
  push();
  push("### 其余：App 的普通路由");
  push();
  const shorthand = { GET: "G", POST: "P", PUT: "U", DELETE: "D", PATCH: "A" };
  const grouped = new Map();
  for (const entry of classes.rest) grouped.set(entry.route, [...(grouped.get(entry.route) ?? []), entry]);
  push(`共 ${classes.rest.length} 个接口，按路径分组，方法缩写 G/P/U/D/A 对应 GET/POST/PUT/DELETE/PATCH。运行时的围栏对它们同样生效。`);
  push();
  push("| 路径 | 方法 | operationId |");
  push("|---|---|---|");
  for (const [route, entries] of grouped) {
    push(`| \`${route}\` | ${entries.map((entry) => shorthand[entry.method]).join(" ")} | ${entries.map((entry) => entry.id).join("<br>")} |`);
  }
  push();
  push("`POST /api/rpc/{rpcID}/{method}` 调的是插件登记的 RPC。这个镜像里只有内置的 `opencode.goal` 登记了一个（`get`，读一个会话的目标），官方 App 每个会话页都会调，所以按普通路由列在这里。控制面经托管文档（`/etc/opencode/opencode.json`）给沙箱加了插件之后，插件登记的 RPC 也就经这条路由调用，届时是否继续放行由控制面决定。");
  push();

  push("## 7. 与需求文档措辞的差异");
  push();
  push("- 需求文档写「SSE 出现 `message.part.*`」。在这个 pin 里 `message.part.updated/removed/delta` 只是 schema 里保留的 legacy 定义；冒烟的一整轮对话里**一条都没有出现**，原生的流式事件是 `session.text.delta`、`session.reasoning.delta`、`session.tool.*`、`session.step.*`。验收 I1 建议按这些事件名来判。");
  push(`- \`session.status\`、\`session.idle\` 在这个 pin 里仍然存在，但冒烟的 ${smoke ? smoke.eventCount : "—"} 条事件里没有出现；回合生命周期以 \`session.execution.started/succeeded/failed/interrupted\` 为准。`);
  push("- `permission.asked`、`permission.replied` 与文档一致，且已实测闭环。");
  push("- 拒绝一次审批会让该回合以 `session.execution.interrupted` 结束，而不是 `failed`。");
  push("- 需求文档写「浏览器看不到沙箱 OpenCode 地址或密码」。镜像的做法更进一步：Broker 可以根本不设这个密码（§6），浏览器也就无从看到；地址靠 Gateway 同源映射藏住（§2），运行时的 `GET /api/info` 也不再报告它（§6）。");
  push("- 需求 §4.3 要 Gateway「支持 `after`/`cursor` 续订」。这个 pin 的事件流没有这两个参数，事件信封里也没有游标（§1），所以续订做不成「从断线处继续收事件」：Gateway 能做、也应当做的是原样透传每一次重新订阅，并让 §1 列出的那几条带游标的资源接口照常可达，由客户端用它们补齐断线期间的变化。官方 App 就是这样工作的；控制面若在 Gateway 之上另有自己的事件通道，`after`/`cursor` 要由那条通道自己实现。");
  push();

  push(`## 附录：全部 ${routes.length} 条路由`);
  push();
  push("| 方法 | 路径 | operationId |");
  push("|---|---|---|");
  for (const { method, route, id } of routes) push(`| ${method} | \`${route}\` | ${id} |`);
  push();
  return `${lines.join("\n")}`;
}

/** The newest smoke report under `.build/smoke/`, if any. */
export function latestSmokeReport(ctx) {
  const dir = path.join(ctx.buildDir, "smoke");
  if (!fs.existsSync(dir)) return undefined;
  const newest = fs
    .readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .at(-1);
  return newest ? readJsonIfPresent(path.join(dir, newest)) : undefined;
}

export function writeProtocol(ctx, { pin, version, openapi, smoke, generatedAt }) {
  const file = path.join(ctx.pinsDir, pin.pinId, "protocol.md");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, renderProtocol({ pin, version, openapi, smoke, generatedAt }));
  return file;
}
