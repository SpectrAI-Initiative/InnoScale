# pin `v2.4.3`：镜像合同

这是沙箱分配（Broker）和控制面（Gateway）对接这个 pin 所需的全部信息。接口改了就改这个文件，并通知另外两条线。

| 项 | 值 |
|---|---|
| 镜像 | `innoscale-opencode-runtime:v2.4.3`，linux/amd64（腾讯云 AGS 自定义镜像只接受 amd64，所以不构建 arm64） |
| 用户 | 镜像默认以 root 启动。以 root 时入口脚本只做四件事就把自己换成 `opencode`（uid/gid 1000）重新执行：确认能把服务换成 uid 1000（不能就拒绝启动并说明）、按要求启动 AGS 的管理进程、在 `/etc/opencode` 里留下一份属于 root 的配置文档（只启用 Relay 一个 provider、Broker 的强制拒绝、关闭分享；服务以 uid 1000 运行之后改不了它，见「只启用 Relay 这一个 provider」）、把刚挂进来的空 root 属目录交给 uid 1000（数据目录下属于服务自己的目录也在内）。此后 OpenCode 服务和它起的每个进程都以 uid 1000 运行，以 root 留着的只有 PID 1 的 `tini`（和 AGS 的管理进程，见下一行）。`--user 1000:1000` 启动也可以，那时容器里没有 root，也就没有那份属于 root 的文档 |
| 腾讯云 AGS | 镜像里有 AGS 的管理进程 envd v0.5.14（腾讯发布的原样二进制）。`INNOSCALE_ENVD=on` 时入口脚本在 OpenCode 服务就绪后以 root 启动它（启动前清掉服务密码和 Relay 的变量，它拿不到），监听 49983、`GET /health` 答 204。只在 AGS 上开；怎么配置见 [delivery.md](./delivery.md) 第 4 节 |
| 上游 | `anomalyco/opencode` v2.4.3，commit `4e517ca4987f` |
| OpenCode 版本 | `2.4.3`（`GET /api/info` 的 `version`，也是 App 构建物里的版本） |
| 补丁系列 | `2ebb9f6498f7`，10 个补丁（见下） |
| 协议 | [protocol.md](./protocol.md)：路由、事件名、Gateway 映射、不该转发的路由、运行时自己挡住的东西 |

| 补丁 | 作用 |
|---|---|
| `0001-app-allow-a-build-to-name-its-server-URL.patch` | 官方 App 构建时可以用 `VITE_OPENCODE_SERVER_URL` 指定服务地址。否则 App 只能请求它自己静态前缀下的 API，没法把静态页放 `/opencode-app/<pin>/` 而 API 走 `/api/opencode` |
| `0002-serve-keep-the-server-password-out-of-the-environmen.patch` | 服务端读完密码后把它从自己的环境变量里删掉。上游只在 stdio 模式这么做；默认模式下 agent 起的 shell 用 `env` 就能读到 Gateway 使用的密码 |
| `0003-serve-accept-the-Gateway-s-Ed25519-signed-tickets.patch` | 运行时除 Basic 密码外，还接受 Gateway 用 Ed25519 签名的 Runtime Ticket（`Authorization: Bearer <JWT>`）。验票放在 `authorizedRequest()` 里，所以应用前面的 `dispatch()` 和路由层两道检查都认它 |
| `0004-serve-keep-provider-credentials-out-of-the-API-s-lis.patch` | `GET /api/config`、`/api/provider`、`/api/model` 的返回里去掉 provider 设置中的 `apiKey` 和 `tls`。上游原样返回沙箱的 Relay 凭证，而官方 App 一加载就请求这几条路由；没有任何客户端读这两项（App、TUI、SDK 连 provider 都走 auth 路由） |
| `0005-serve-keep-requests-inside-the-InnoScale-workspace.patch` | 设了 `INNOSCALE_WORKSPACE_DIR` 时，请求里的 `location[directory]`（或 `x-opencode-directory` 头）、会话 `create` / `import` / `move` 请求体里的目录，只能是工作区、App 建在数据目录下的 worktree，或二者之下的目录，其余一律 `404 LocationNotFoundError`，符号链接两侧都先解析真实路径；新 worktree 的父目录也只能在里面；heap dump 固定写日志目录而不是请求指定的目录。上游允许请求指到任何目录，文件路由便成了运行用户可读文件的读取器 |
| `0006-serve-keep-file-paths-attachments-and-sessions-insid.patch` | 把围栏补到 0005 没盖住的几处：请求目录在工作区内、`path` 却指到外面的 `fs/list` 和 `fs/write`（上游不约束这两个参数，`write` 能改写运行时自己的配置；现在只能写工作区和运行时的临时目录，App 把用户附带的文件暂存在那里）；提示词附件的 `files[].uri`（上游由服务端替模型读这个文件，附上配置文件就把 Relay 凭证发给了模型）；`GET /api/info` 里的 `hostname` 和 `urls`；位置在围栏之外的会话（带会话 ID 的 50 条路由一概 `404`，会话列表和项目列表里也没有）。围栏的实现移到 `core/src/perimeter.ts`，补丁自带测试 `packages/server/test/perimeter.test.ts`，构建镜像时运行 |
| `0007-serve-keep-a-made-up-server-password-out-of-the-log.patch` | 不传服务密码时，上游把自己随机生成的密码打印到标准输出（`server password …`），读得到沙箱日志的人就拿到了绕过 Gateway 的入口。有围栏时不再打印 |
| `0008-serve-keep-a-ticket-a-worktree-s-name-and-a-project-.patch` | 三处。一是有围栏时 `POST /api/pair` 答 `403 ForbiddenError`（该路由的声明里加上了这个错误）：上游对任何通过鉴权的客户端都发配对码，带 Ticket 的也算，而 `GET /auth/connect/<code>` 不带任何凭证就把码换成会话令牌——有效 30 天、用服务密码签名，服务进程运行期间密码不换。一张 30 秒的 Ticket 由此换成一个月的凭证。二是 `POST /api/worktree` 的 `name` 只能落在 worktree 的父目录之下：上游把 name 原样接在父目录后面，带 `../..` 就把项目的一份检出到运行用户能写的任何地方（修复前实测越过了围栏的根；`..` 的层数够多就能写出 `/data/opencode`）；有没有围栏都一样。三是 `PATCH /api/project/{id}` 的规范目录在工作区之外时 `404`。补丁自带测试 `packages/server/test/perimeter.test.ts`，构建镜像时运行 |
| `0009-serve-refuse-a-ticket-made-to-outlive-its-request.patch` | 运行时拒收 `exp` 在自己时钟一小时之后的 Ticket，和拒收过期的票一样落到密码校验、再 `401`。此前只看 `exp` 有没有过：签成一个月的票就被接受一个月。Ticket 在 Gateway 与沙箱之间就是在外的凭证，控制面把 TTL 写错了，也不能变成一张长期的票。验票本身此前没有单元测试，补丁补上了 `packages/server/test/auth.test.ts`（过期、超过一小时、另一把钥匙签、签名对不上内容、换了算法、格式不对、另一个沙箱、每个 claim 缺失或为空、公钥的两种写法），构建镜像时和围栏的测试一起运行。只改服务端，不改 App 的内容 |
| `0010-serve-close-the-ways-round-the-perimeter-a-query-or-.patch` | 围栏补到「请求用查询串或请求体指名一个会话或目录」的几处，此前这些地方不问围栏。`GET /api/experimental/artifacts?sessionID=`（和创建路由的请求体）对围栏外的会话答「存在」（在的答 403、不在的答 404）；`POST /api/experimental/automation` 能给围栏外的会话建自动化、到期去提示它，列表和管理路由对它照常，既不带会话也不带目录时上游在家目录里跑；`GET /api/experimental/session/stats` 把库里每个会话都算进去；`POST /api/session` 不带目录也不带父会话时，会话建在服务进程自己的工作目录里而不问围栏（镜像在 `/workspace` 里启动服务，但宿主不保证沿用）；`holds` 对「拼写在围栏内、经符号链接通到外面」的目录，链接在时按它通到哪里算，链接没了才按拼写算；路由就绪之前 `/api/info` 的 503 应答里带着服务自己的地址（就绪之后本就不带）。现在围栏外的会话在查询串和请求体里也答「不存在」，自动化不能建、建过的不列不管，不带会话也不带目录的请求被拒，统计只算围栏之内的，不带目录的会话只能建在「按名字指过去也放行」的目录里，没就绪的应答里没有地址。另外 `INNOSCALE_TICKET_PUBLIC_KEY` 给的是别的算法的 PEM 时，服务启动时就拒绝并写明必须是 Ed25519（此前接受，而一张票也验不过）。补丁自带测试 `packages/server/test/perimeter.test.ts`、`auth.test.ts` 和 `packages/core/test/session-stats.test.ts`，构建镜像时运行。只改服务端，不改 App 的内容 |

## 状态

| 项 | 状态 |
|---|---|
| 源码 | 在 `resource/opencode/` 下（`upstream/`、`patches/`、`overlays/`、`tools/`），`verify --patches` 通过；overlays 和补丁不引用 `resource/opencode` 之外的任何东西（`verify` 会检查）。业务代码不得 `import` 上游源码树这一条，根目录的 ESLint 配置有规则把关（`src/**`、`apps/**`、`scripts/**` 里任何形式的引入都报错） |
| 官方 App（`dist-app/v2.4.3/`） | 从镜像的同一次构建导出（`build-image --with-app`）：5,894 个文件、240MB，内容哈希 `084fb7e4…`（`innoscale-app.json`，其中记着补丁系列 `2ebb9f6498f7`）。根目录是独立 App（给 iframe 兜底），`embed/` 是同一个 App 的库构建（给同页挂载）。`index.html` 带 `<meta name="innoscale-pin" content="v2.4.3">`。已打包为 tar.gz（80.8MiB，84,696,861 字节，sha256 `01093e2d…`；tar.gz 自身的哈希可能随打包变化，以内容哈希为准）。App 里内嵌了协议的端点声明，所以动了协议的补丁也会改 App：加补丁 0008 之后内容哈希从 `32beeab9…` 变成 `084fb7e4…`；0009、0010 只改服务端，内容哈希不变，清单里的补丁系列跟着变 |
| **Docker 镜像** | **已构建**（第十四轮）：`sha256:9c4b79b89a8a…`，731MB，linux/amd64，Docker Desktop 4.101 / Engine 29.10.1；`/usr/local/bin/opencode` 的 sha256 为 `7c057926…`（第十三轮起没有变：这一轮改的是入口脚本和健康检查，补丁没有动）；带着 AGS 的管理进程 envd v0.5.14（sha256 `5e4d3de9…`）。交付文件是 `dist-image/innoscale-opencode-runtime-v2.4.3.tar.gz`（202MiB，211,768,859 字节，sha256 `5cf92138…`，附 `.sha256` 和清单 `.json`，打包时逐个数据块核对过哈希）：把标签删掉、只从这个文件 `docker load` 回来的镜像 ID 与清单一致，加载回来的镜像再冒烟 91/91；从本机的镜像仓库拉回来的那一份也冒烟 90/90（`--no-egress`）。2026-12-04 又推到了团队腾讯云账号的个人版镜像仓库：`ccr.ccs.tencentyun.com/innoscale/innoscale-opencode-runtime:v2.4.3`，仓库登记的摘要就是 `imageId`，拉回来核对过、冒烟 90/90（`--no-egress`）（[delivery.md](./delivery.md) 4.1）。在两台全新的引擎上（Docker-in-Docker，Engine 24.0.9 和 28.5.2）照沙箱同学的路从这份文件走了一遍（加载、推仓库、拉回来、按工具配置启动、envd、断网加 Ticket），每台 21 项都通过，记在 [delivery.md](./delivery.md) 第 7 节。`smoke --image` 通过，四种凭证方式各跑一遍：不传密码 + 文件 90/90（推荐）、不传密码 + 凭证经 `-e` 89/89、密码经文件 91/91、密码经 `-e` 89/89（比文件方式少两项，都是关于带回车的凭证文件的）；`--no-egress`（沙箱只挂在一个出不去的网络上）是 90/90 和 89/89，两种方式——多一项 `network`，少一项「PORT、监听地址、CORS」的启动检查（它要发布端口）。在另外两台引擎上（Docker-in-Docker，Engine 24.0.9 和 28.5.2）把交付文件加载、在完全没有网络的容器里启动：`/api/info` 不带凭证 401、envd 的 `/health` 204、containerd 自己（v1.7.13 和 v1.7.28）导入同一份文件并运行 `opencode --version` 是 `v2.4.3`。反例（拿修复之前的镜像跑同一套冒烟，必须恰好挂在那一轮补的项上），第十四轮有两份：拿这一轮最后一处改动之前的镜像（`659d3878e594…`，下面九项里的前八项都修完之后的那一份）跑是 90/91，挂的一项正是为那次改动新加的——每一份模型列表里都不该有 OpenCode 自带的模型；拿第十三轮的镜像（`567aedc790be…`）跑是 82/91，挂的 9 项——`startup` 3 项（规则形状不对时没有拒绝、交接用的变量从环境传入时启动那一行说错、带回车的密码文件让健康检查一直答不上）、`config` 5 项（读写目录里 Broker 的文档被入口脚本替换、两个名字都挂了时启动那一行只写一个目录，以及入口脚本的文档里带着 Relay 凭证的三项）、`models` 1 项（模型列表里出现了 OpenCode 自带的免密钥模型）。第十三轮拿第十二轮的镜像（`5432d52cabd5…`，九个补丁，入口脚本还没有属于 root 的文档）是 65/83，挂的 18 项——`build` 1 项、`startup` 10 项、`config` 4 项、`perimeter` 2 项、`address` 1 项。`build` 是补丁系列不同；`startup` 是两行的启动日志里没有「只启用 Relay」写在哪的那一段、以 uid 1000 启动而数据目录下挂了卷（旧镜像打印完那一行就以一段堆栈退出）、空的 Relay 凭证的措辞、读不到的凭证文件、附加的参数、不带协议的 Relay 地址（旧镜像这三种都照常启动）、数据目录在工作区里面、PORT 和 CORS、只读工作区配克隆；`config` 是没有属于 root 的文档、改写被读到之后 11 个免密钥模型回来了、不挂 Broker 文档时没有入口脚本的文档、没有那句警告；`perimeter` 两项和 `address` 一项是补丁 0010。第九轮的镜像（`9aa0674bc7fc…`，那一轮的五处修复都还没有）是 56/62，挂的 6 项正是那一轮补的；只差「启动 envd 前清掉 Relay 变量」这一处的镜像（`59989f494eb6…`）是 61/62，挂的一项正是读 envd 环境变量的那一项。更早几轮的反例：`6a06c7fd3735…` 是 51/54（入口脚本还没有「只启用 Relay 一个 provider」和两个模型上限变量：模型列表里多出 11 个、模型上限变量不生效、不是正整数也不拒绝）；`6bdddd0c…` 是 49/51（入口脚本还没有工作区可写检查和 git 身份） |
| **离线构建** | **已验证**（需求 F2）：`prefetch` 保存 4.6 GiB 的包（`images.tar` 4,934,330,368 字节，sha256 `3ce97105…`），`build-image --offline --with-app` 在 `--network=none` 下构建，得到的 `opencode` 可执行文件与在线构建逐字节相同（sha256 `7c057926…`，包的 manifest 记着在线构建的哈希，构建时核对），导出的官方 App 内容哈希也与在线构建相同（`084fb7e4…`）；镜像 ID 不同（本机离线构建得到 `2f2a4525e2ac…`），原因见下。离线构建的镜像同样冒烟 89/89 和 91/91（两种凭证方式）、浏览器端到端 16/16。第十三轮、第十四轮又在两台全新的引擎上（Docker-in-Docker，Engine 24.0.9 和 28.5.2，没有任何镜像和构建缓存，`--network=none`）各用这个包构建了一次：都成功，可执行文件和入口脚本的哈希都与本机相同 |
| 浏览器端到端 | `pin.mjs e2e` 驱动无头 Chrome 走官方 App：16/16 通过（挂载、无密码/配对墙、流式、审批卡三键、停止、刷新后恢复、被 Relay 拒绝的回复、`basePath`、iframe、Gateway、App 拿到的模型列表里只有 Relay 的模型、浏览器收发的所有内容里没有沙箱地址、Relay 凭证和服务密码）；`--no-egress` 是 17/17。交付镜像、断网的沙箱、离线构建的镜像各跑一遍：经 Gateway 的 244 / 253 / 261 个请求全部是声明过的接口，没有一条在该拒绝的名单上，也没有一条在声明之外（浏览器在运行时应答之前就离开的请求由 Gateway 主动放下，记作 499，三次分别是 9 / 4 / 6 个，不计在内） |
| 本机可执行文件 | `build-cli` 产物（Windows，2026-12-04 09:30 构建，sha256 `195bb3d0…`，补丁自那以后没有动过）`smoke --binary` 43/43 通过：围栏在 Windows 路径上同样生效，包括 `fs/list`、`fs/write` 的 `path`、提示词附件和 `/api/info`；它渲染的配置也带着只启用 Relay 一个 provider 的两条语句（`models` 项）。可执行文件自身不带补丁系列的标记，也没有入口脚本和健康检查，所以这一路没有镜像的这 47 项：容器健康检查 1 项、`git` 1 项、`startup` 27 项、`ags` 2 项、`config` 7 项，以及 `build` 里属于镜像的 1 项、`policy` 里属于镜像的 3 项、`models` 里属于镜像的 2 项、`perimeter` 里属于镜像的 2 项、`address` 里属于镜像的 1 项；改了补丁要重跑 `build-cli`——拿加补丁 0008 之前构建的可执行文件跑同一套冒烟是 37/39，挂的两项是 Ticket 换配对码和 worktree 的名字 |
| curl 一轮 | `pin.mjs demo` 打印三条 curl（建会话 → 发提示 → 读消息），经 mock Gateway 跑完一轮读文件（需求 §7.1）、一轮 `write` / `edit` / `glob` / `grep`，以及 6 种换写法的路径不被转发 |
| 仓库根目录的检查 | `eslint`、`tsc`、`next build` 都通过（根目录的 `eslint` 报 25 条警告、0 条错误，都在 `src/` 里，第十二轮也是这 25 条）；`npm test` 808 通过、33 跳过、2 失败。失败的两项是 `src/app/api/git/clone/route.test.ts` 和 `src/app/api/terminal/exec/route.test.ts` 的路由测试，测试和被测代码都在 `src/` 里，这条线没有改过它们。这条线加的是工具的单测（105 项；根目录的 `npm test` 和工具自己的 vitest 都会跑它们），这一轮新加的逐项核对过「把修复撤掉，对应的测试就挂」 |

以上数字来自 2026-12-02 到 12-04 的十四轮完整流程，记录在 `pins/history.jsonl`。每一轮审计之后都重建镜像并从头跑一遍：`verify --patches` → `build-image --with-app` → 冒烟（四种凭证方式、`--no-egress`）→ `build-image --offline` 与离线镜像的冒烟 → 拿修复之前的镜像跑同一套冒烟（反例，必须恰好挂在那一轮补的项上）→ `e2e`（含 `--no-egress`）→ `pack-app`、`pack-image` → 把标签删掉、只从交付文件加载回来再冒烟 → 在另外两台引擎上加载并启动，在全新的引擎上离线构建 → 推到本机的镜像仓库再拉回来 → 一轮 curl → `protocol` → `activate`，再加上补丁自带的测试（构建镜像时运行：围栏 6 项、验票 5 项、会话统计 4 项）、工具自身的单测，和根目录的 lint、test、tsc、build。上游服务端的全部测试（235 项，62 个文件：234 通过、1 项跳过）在第十三轮补丁最后一次改动之后在 builder 镜像里跑过，protocol 包的 17 项也通过。core 的测试有 16 项失败，把 core 和 protocol 的源文件换回没打补丁的原样后，失败的还是这 16 项（测试要联网下载 ripgrep、要写 home 和 XDG 目录、容器里没有 `sh`），不是补丁造成的；App 包的测试在这台机器上因为环境原因跑不起来，没有作为证据。

各轮流程里有过几处失败，都已处理，没有一处出在现在这份镜像上。**第十四轮（最后一轮）**：对着需求文档把入口脚本、Dockerfile、健康检查和当时全部 83 项冒烟从头再读一遍，文档里的每句「实测」都追到它的检查。镜像里先后查出六处真缺陷，都修了。(1) Broker 把自己的文档挂在一个读写挂载的目录里（挂的是 `/etc/opencode` 这个目录）时，入口脚本把 Broker 的文档整个替换了——Broker 的策略没了，Relay 的凭证还写进了 Broker 的目录。第十三轮的检查只试了挂单个文件（那种挂法下替换不了，所以入口脚本的去了另一个名字），没有试挂目录。现在入口脚本的文档遇到 Broker 的一律写到另一个名字下，Broker 的一个字节不动。(2) 入口脚本自己写的文档（属于 root 的那份，和写到另一个名字下的那份）带着 Relay 的凭证。现在只写 Relay 的地址，凭证只在运行时自己的配置里（0600）。(3) 镜像的健康检查读密码文件时保留行尾的回车：Windows 行尾的密码文件服务照常认（入口脚本去掉了回车），健康检查却一直答不上，容器被判成 `unhealthy`。(4) 入口脚本以 root 启动时把自己换成 uid 1000 再执行一遍，交接用的三个内部变量谁都能从环境里传进来；传了，启动那一行会说有一份属于 root 的文档（其实没有）、说 envd 在跑（其实没有）。现在只有带着入口脚本记号的第二遍才读它们。(5) 两个规则变量只检查「是数组、每项有这三个键」，`effect` 是 null、`action` 是数字这样的规则照样收下，而上游把这种规则悄悄丢掉、一声不吭——控制面以为设了强制拒绝，其实没有。现在启动时就拒绝并写明。另外 `INNOSCALE_PERMISSIONS` 此前只验证过启动时收下、没验证过生效：实测规则加在每个智能体自己的规则之后、会话的规则之前（后匹配的赢），加了检查。(6) **每一份模型列表都先于策略生效**（这一处是整套流程第三遍里一次浏览器端到端失败追出来的，见下）：一个目录第一次被问到之后的半秒钟里，`/api/model` 先答空，再把 OpenCode 自带的 11 个免密钥模型列出约五分之一秒，策略才生效——启动时如此，此后每个新目录（新会话的 worktree）也如此，十次里十次。官方 App 恰在那一刻问到，就把默认模型定在其中一个上（`opencode/big-pickle`），此后一直报「Model unavailable」，直到重新加载页面；会话选了这种模型时回合直接失败，请求不出沙箱。此前的文档只写到「启动后一两秒内会短暂列出别的模型」，对应的冒烟检查等列表稳定了才读，所以每次读到的都是「只剩 Relay 的」。入口脚本现在默认设上游自己的开关 `OPENCODE_DISABLE_FREE_MODELS=1`，把这批模型从目录里拿掉（启动 4 次、新目录 6 次实测不再出现），冒烟加了一项从服务启动前起连续地读列表。冒烟脚本自己查出三处，前两处是拿第十三轮的镜像跑同一套冒烟（反例）才露出来的：(7) 第十三轮加的「密码文件带回车」「公钥文件带回车」两项在任何镜像上都通过——前一项把文件写进了另一个运行时的密钥目录，后一项的条件要 PEM 而冒烟传的是 base64url，从来没有运行过；现在两项都先核对容器确实拿到了带回车的文件，公钥由冒烟自己的密钥现导出。旧镜像上前一项挂（健康检查答不上），后一项照旧过（入口脚本本来就认带回车的 PEM）。(8) 「项目配置不加载」那一项的对照（绕过入口脚本起服务，四样都应列出来）二十五次里有一次失败：服务开始应答后约一秒才装载项目配置，读得太早四个列表是空的。对照现在等到四样都列出来为止并记下所花时间，入口脚本这一边至少再等三秒。(9) 「入口脚本的文档不带凭证」这一句第一版只在一个检查里搜过；现在三种排布下（Broker 的文档只读挂载、不挂、挂在 `.jsonc`）各搜一次，这三项在旧镜像上随之挂。(10) 浏览器端到端那一次的页面空白本身是另一回事：无头 Chrome 偶尔（十六次里两次）把它起来后的第一次导航请求扣住不发——到网关的连接根本没有建立，等多久页面都是空的，再导航一次立刻就好，和镜像无关。浏览器驱动现在等页面真正切过去，十五秒没切就再发一次（最多三次）。最后一处是流程上的：这一轮的整套流程跑了四遍。第一遍停下来改冒烟脚本时，停掉的只是外层的 shell，脚本本身还在跑，而我又改了正在运行的脚本文件（sh 是边读边执行的），于是同一份脚本的两份拷贝同时跑同样的步骤、写同样的日志；第二遍开在第一遍还没死的时候，头两步的日志也被写花了。这两遍都不算证据。第三遍加了锁（同一时间只能有一份在跑），从冒烟起干净地跑到推仓库那一步——反例挂的正是该挂的八项，八次冒烟全过——直到那次浏览器端到端失败，追出了第 (6)、(10) 两处。因为第 (6) 处改了镜像，整套流程又跑了第四遍（同样带着锁），上面和「状态」里的数字都出自它；两份反例也都跑了：第十三轮的镜像挂八项，第 (6) 处修复之前的镜像只挂为它新加的那一项。另外有一处出在冒烟工具自己身上，不在镜像里：(11) 第三遍之后，整套流程里先后有三次冒烟各挂了一项，报的都是同一句——「事件流在回合结束之前就结束了」，分别在规则什么都没设的沙箱里、设了规则的沙箱里、挂着 Broker 目录的沙箱里，都是刚起来的服务里的第一个回合。把那一项的场景单独跑六十遍、整套冒烟从头跑八遍，都没有再出现；沙箱的日志在进程被停掉之前有一秒多没落到文件里，事后看不到当时发生了什么。后来在沙箱前面接了一个逐字节记账的中转，又给客户端的每一个套接字记下是谁、带着什么调用栈把它关掉的，才抓到：服务端把第一帧（`server.connected`）都发出去了，流是客户端自己取消的。冒烟工具订阅事件流时，到「第一次读事件」才去取流的读端，而一个回合是先发提示词、等它应答、再读事件，当中隔着大半秒；Node 自带的 HTTP 客户端库（undici）有一条规矩——一个应答对象如果在正文既没被锁住也没被读的时候被垃圾回收，就把正文取消掉，它给的理由是「Response object has been garbage collected」。垃圾回收恰好落在这大半秒里（大约二十个沙箱里有一次），流就空着结束了。现在订阅时立刻取读端；单测加了两项（订阅一返回流就是锁着的；答的不是事件流就拒绝）。验证的办法是在提示词还没应答时强制回收一次：旧代码九个沙箱九个丢流，改完之后三十个一个不丢。这一处只影响冒烟工具，镜像不涉及；官方 App 在浏览器里走的是浏览器自己的 fetch，没有这条规矩。冒烟工具另外改了几处，都不改变任何一项的判定：「流提前结束」的失败写明流上读到了什么；第二台容器里的检查失败时等两秒，把运行时日志的最后几行附在后面（旧镜像上的九项反例现在都带着各自运行时的原话）；主运行时的事件流若在流程中途就断了，后面等事件的那一项当场报出原因，而不是九十秒后超时。最后一处是流程上的：这一轮的整套流程跑了六遍。第一遍停下来改冒烟脚本时，停掉的只是外层的 shell，脚本本身还在跑，而我又改了正在运行的脚本文件（sh 是边读边执行的），于是同一份脚本的两份拷贝同时跑同样的步骤、写同样的日志；第二遍开在第一遍还没死的时候，头两步的日志也被写花了。这两遍都不算证据。第三遍加了锁（同一时间只能有一份在跑），从冒烟起干净地跑到推仓库那一步——反例挂的正是该挂的八项，八次冒烟全过——直到那次浏览器端到端失败，追出了第 (6)、(10) 两处。因为第 (6) 处改了镜像，整套流程又跑了第四遍（同样带着锁）：离线镜像、App 和交付文件在这一遍里重新打好，之后没有再变；两份反例各挂在该挂的九项和一项上，可是接着的两次冒烟里各挂了一项——就是第 (11) 处，当时还不知道，这一遍到此停下。第五遍从反例重跑，又一次冒烟挂了同一项，也停下。第 (11) 处修好之后跑了第六遍（带着锁），从两份反例一路到激活，上面和「状态」里的数字出自它，每一遍冒烟都全过。这一遍里有三步报了失败，都不在镜像上，是我自己的两份脚本写错了：推仓库之后的那次冒烟，是我放在仓库外的演练脚本把通过数目写死成了上一轮的 83（冒烟本身 90/90 全过）；本机可执行文件的两步，是流程脚本到仓库的 `.build/` 下找它，而这一轮的 `build-cli` 把它建在仓库外的一个目录里。两处改对之后这三步重跑通过，最后又跑了一遍冒烟和激活。**第十三轮**：查出的问题多半在冒烟脚本和它的替身自己身上，都是对着文档里的某句话追到底才露出来的。(1) 「agent 改写自己的配置」的两项检查一直是空的：数据目录从宿主机挂进来时（Windows 上的 Docker Desktop），服务的文件监听看不到配置被改写——七种改法实测都看不到——服务读到的还是旧文档，第十二轮的旧镜像于是也「通过」；现在这两项在数据目录挂着 Docker 自己的卷的专门容器里跑，并等到服务列出改写时定义的那个 agent 才断言，旧镜像随之挂在「11 个免密钥模型回来了」上。(2) 「项目配置不加载」那一项种的 MCP 写在 `mcpServers` 里，这个 pin 的上游读的是 `mcp`，那一半一直什么都没证明；改成 `mcp`，并加了对照（绕过入口脚本起服务，四样都在列表里）。(3) mock Gateway 把浏览器在运行时应答之前放弃的每个请求（页面重载时 App 还在加载）都记成 502「到不了运行时」，三次浏览器端到端的 `gateway` 项全挂在它上；现在这类请求记作 499，补了单测，并核对过「撤掉修复测试就挂」。(4) 属于 root 的文档那一项在 `--no-egress` 下拿宿主机的 Relay 地址去比，而那种排布下沙箱拿到的是中转容器的地址；改了。(5) 只读工作区配克隆的检查第一版配方写错（只读检出先被解析时 `POST /api/worktree` 只带 `projectID` 答 400），实测上游怎样识别项目之后重写；正是这个检查暴露了一个真缺陷——数据目录下挂卷时挂载点上层的目录属于 root，服务起来就退出——入口脚本现在把那些目录交给 uid 1000，并以 uid 1000 启动时拒绝、克隆不可写时警告。(6) 入口脚本重写时把 Broker 经变量传的策略从运行时自己的文档里丢了（挂了 Broker 文档的排布下），冒烟原有的「控制面拒绝的命令」那一项当场挂了，随即修复。(7) mock Gateway 对不带会话的 `POST /api/session` 签错了票、答了 500，流水线第一次运行时整套冒烟全挂在这一处；修了并补了单测。(8) 工具单测第一遍 5 处失败，都是测试自己写错；修了。(9) 补丁 0010 的反例第一版把语法改坏了，换了一种改法之后测试因正确的原因失败（预期 404，实际 200）。(10) `restore` 项有一次报「命令没有运行」，加上等待标记文件可见之后没有复现，检查里保留了出问题时的事件证据。(11) 浏览器端到端的 `stream` 项时有时无地挂（8 次里 5 次）：检查在草稿的输入框一出现就输入并回车，撞上了上游 App 的一处竞态——发得太早的第一条提示被扣住之后，以「请选择智能体和模型」的提示退回，没有发出（实测记在「官方 App 怎么嵌」）。检查现在等 provider、模型、智能体三个列表到了再发（之后 14 次 0 次挂），失败时报告页面在哪、去过哪；上游的这一处没有改。因为第 (1)–(5)、(11) 处，整套流程从头跑了四遍，浏览器端到端又单独跑了第五遍。**第十二轮**：新加的冒烟检查有两处自己写错了（读会话所在目录时少算了一层；「工作区不可写」那一项用的空目录，正是入口脚本现在要接手交给 uid 1000 的那一种，改成放了一个文件的 root 属卷）；读 envd 环境变量的那一项第一版什么也读不出（envd 执行过一条命令之后，它的环境变量连 root 也读不了），改成在它执行任何命令之前读；`e2e --no-egress` 第一次运行时本机的 Chrome 在打开调试端口之前崩了（退出码 `0xC0000005`），一项检查都没跑，原样重跑 17/17。**第八轮**：`pack-image` 第一次把镜像 ID 读成了配置块的摘要，而这台机器的 Docker 用 containerd 镜像存储，镜像 ID 是 manifest 的摘要——改成两种都认，补了单测；新加的「模型上限」冒烟检查有一版在运行时刚启动、模型目录还没装载完时读到了别的模型（上游先装目录、一两秒后才应用配置里的策略）——改成等到 Relay 的模型出现、列表稳定了再比对，同样的等待也用在了「模型清单」那一项上；`e2e` 的 `stream` 项有一次 90 秒内回复没有完成，那一轮在重建后的镜像上跑的 6 次 `e2e` 里（交付镜像 4 次、离线镜像 2 次）只有这 1 次，重跑通过，当时没有查明原因（记在本段第十三轮的第 (11) 条：上游 App 的那处竞态）。**更早几轮**：`e2e` 有一回浏览器没起来（Chrome 没在 30 秒内打开调试端口，一项检查都没跑；工具现在等 60 秒，浏览器提前退出时连它的报错一起说出来）；冒烟有过两回真失败，都是新加的检查自己写错了（先是工具链没有从提示词接到、Gateway 的策略没有传下去；后是 `question` 项的断言少算了一层引号）；`recover` 项第一版按页面上可见的回复条数断言，而 App 对长列表做了虚拟化，改成读 App 重新拉取的会话消息；一轮 curl 有过一回，是 mock Relay 数错了链条里的工具结果。都已修并补了单测，之后通过。

```bash
node resource/opencode/tools/pin.mjs build-image --pin v2.4.3 --with-app
node resource/opencode/tools/pin.mjs smoke --pin v2.4.3 --image innoscale-opencode-runtime:v2.4.3              # 不传密码（推荐）
node resource/opencode/tools/pin.mjs smoke --pin v2.4.3 --image innoscale-opencode-runtime:v2.4.3 --password  # 也验证 Broker 传密码的情形
node resource/opencode/tools/pin.mjs e2e   --pin v2.4.3          # 需要本机有 Chrome 或 Edge
node resource/opencode/tools/pin.mjs demo  --pin v2.4.3          # 浏览器里试用，打印本地 URL 和一轮 curl
```

### 离线构建（需求 F2）

```bash
# 有网的机器：把这一版构建所需的全部东西存成一个包
node resource/opencode/tools/pin.mjs prefetch --pin v2.4.3 --out <目录>
# 把 <目录>（images.tar 4.6 GiB + offline-bundle.json）和仓库一起带到没网的机器
node resource/opencode/tools/pin.mjs build-image --pin v2.4.3 --offline <目录> --with-app
```

包里是三个镜像：`innoscale-opencode-builder:<pin>`（Dockerfile 的 `offline-builder` 阶段：构建工具、装好的全部依赖（17 GB 解压后），以及 Bun 为目标平台准备的那个可执行文件，见下）、`innoscale-opencode-runtime-base:<pin>`（装好运行时软件包的 Ubuntu）和 `innoscale-opencode-envd:<pin>`（腾讯的 envd 镜像）。离线构建把它们当作基础镜像，apt 和 `bun install` 两步都跳过，每一步都在 `--network=none` 下运行。`--lean` 让包更小（不装其他平台的原生包），但那样离线得到的可执行文件和默认的在线构建不是同一份字节，功能相同。

**第十轮发现并修掉的一个隐藏依赖。** Bun 为不是自己的平台编译时——builder 里的 Bun 是普通的 linux-x64 版，目标是 baseline 版——会去下载它这个版本的 baseline 可执行文件，放进自己的安装缓存；在构建里那是 BuildKit 的缓存挂载，不属于任何镜像，BuildKit 需要空间时就回收。此前离线构建能通过，是因为这台机器的缓存挂载里一直留着这个文件；换一台真正没网的机器，或者缓存被回收之后，`bun run build` 那一步就失败（`Failed to download 'bun-linux-x64-baseline-v1.4.4'`，第十轮在这台机器上遇到了）。所以之前「离线构建已验证」的说法只对这台机器成立。现在 `prefetch` 存的是 `offline-builder` 阶段，它把这个文件拷进了镜像（`/opt/innoscale/bun-cache/`），清单里记着它的路径和哈希；`build-image --offline` 先核对它在包里的 builder 镜像中，再把它所在的目录作为 `BUN_CACHE_DIR` 传给 Dockerfile，离线构建时 Bun 就从那里取。第十轮之前存的包没有这一项，`build-image --offline` 会直接报错，让人重新 `prefetch`。修完之后在一台全新的 Docker 24 引擎里（Docker-in-Docker，构建缓存是空的，`--network=none`）用这个包离线构建了一次，见下面的实测结论。

实测结论：离线构建的 `opencode` 可执行文件与在线构建**逐字节相同**（sha256 `7c057926…`，第十三轮、第十四轮的镜像里是同一个；第十二轮是 `76f5aa34…`），入口脚本相同，`--with-app` 导出的官方 App 内容哈希也相同（`084fb7e4…`）；**镜像 ID 不同，而且每一次构建都不同**：镜像的层里记着构建那一刻的时间（往一个目录里放进文件，这个目录的修改时间就是构建的时刻），第十二轮逐项比对本机的在线构建和离线构建，基础的两层（Ubuntu、apt）摘要相同，入口脚本和健康检查脚本两层的文件内容、修改时间都相同，只有 `usr/local/bin/` 这一项的修改时间差了两分钟，摘要就不同了。所以镜像 ID 只在复用同一份构建缓存时才相同，换一次构建、换一台机器都不保证，不能拿它核对离线构建；验收以可执行文件的哈希为准（`prefetch` 写进 manifest，`build-image --offline` 构建后核对，不一致且补丁系列没变就直接报错），交付出去的是打包好的镜像文件，对方核对的是文件的哈希。第十二轮还在两台全新的引擎上（Docker-in-Docker，Engine 24.0.9 和 28.5.2，没有任何镜像和构建缓存，`--network=none`）各用同一个包离线构建了一次：都成功，可执行文件和入口脚本的哈希都与本机相同，层摘要和镜像 ID 与本机的离线镜像不同；第十三轮、第十四轮又各做了一次，结果相同。

## 怎么拉起

推荐的做法：**不传服务密码**，只给 Ticket 公钥。

```bash
docker run --rm -d --name opencode-<会话> \
  -e INNOSCALE_RELAY_BASE_URL='http://<Relay 内网地址>/v1' \
  -e INNOSCALE_RELAY_API_KEY='<该沙箱的短时凭证>' \
  -e INNOSCALE_TICKET_PUBLIC_KEY='<控制面签名公钥>' \
  -e INNOSCALE_SANDBOX_ID='<沙箱 ID>' \
  -e INNOSCALE_PERMISSIONS='<可选：起始审批规则，JSON 数组>' \
  -e INNOSCALE_POLICIES='<可选：强制拒绝，JSON 数组>' \
  -v <L0 工作区目录>:/workspace \
  -v <L2 数据目录>:/data/opencode \
  -v <可选：控制面策略文档>:/etc/opencode/opencode.json:ro \
  innoscale-opencode-runtime:v2.4.3
```

密码和公钥二者至少给一个，否则入口脚本以退出码 64 退出。不传密码时上游自己随机生成一个，它只在服务进程的内存里，补丁 0007 之后也不打进容器的日志。沙箱里的一切都以同一个用户运行，Broker 传入的密码（无论 `-e` 还是挂载文件）agent 的 shell 工具和 App 的终端都读得到，不传就没有可读的；Gateway 的 Ticket 是唯一的入口，运行时对任何 Basic 密码都答 `401`。Broker 若仍要传 `-e OPENCODE_SERVER_PASSWORD`（或 `_FILE`），运行时照常认它，见「凭证边界」。

- **入口**：`tini` → `/usr/local/bin/innoscale-opencode-entrypoint` → 以 `opencode` 重新执行自己 → 在 `/workspace` 目录里 `opencode serve --hostname 0.0.0.0 --port 4096`。**不要附加命令**：入口脚本不接受任何参数，给了就以退出码 64 退出，日志写明它收到了什么（此前参数被静默忽略，接入方会以为生效了）。服务在哪个目录里启动由入口脚本自己决定，不靠镜像的工作目录设置：OpenCode 把服务进程自己的工作目录当作「请求没指明目录」时的目录，也当作不带目录新建的会话的目录，而围栏只认 `/workspace`，宿主若在别处启动它（AGS 自己执行启动命令，不保证沿用镜像的设置），不带目录的请求会被当成越界拒掉（实测 404；补丁 0010 之后不带目录新建的会话同样拒掉），所以入口脚本先进工作区再启动服务（冒烟以 `--workdir /` 启动实测）。启动日志里入口脚本的那一行形如 `innoscale-opencode: pin v2.4.3, OpenCode 2.4.3, listening on 0.0.0.0:4096, workspace /workspace, Relay <地址>, tickets accepted, password made up by the server, model innoscale-relay with a context of 200000 tokens and an output limit of 32000, provider lockdown in /etc/opencode/opencode.json, root's, and in the runtime user's own configuration, CORS origins 0, server user opencode (uid 1000), envd off`，末尾是运行时实际采用的模型 ID 和它的两个上限、「只启用 Relay」这条限制写在哪几份文档里（见「只启用 Relay 这一个 provider」）、放行了几个 CORS 来源、服务以哪个用户运行、AGS 的管理进程开没开。监听地址是 IPv6 时写成方括号（`[::]:4096`）。**这一行之后服务才启动**：它在日志里出现不代表已经在应答，就绪判定以下面的 Ticket 请求为准
- **端口**：容器内 `4096/tcp`。不需要映射到宿主机，Broker 交出的内网地址是 `http://<容器地址>:4096`，只有 Gateway 需要访问它。`INNOSCALE_ENVD=on` 时还有 49983（AGS 的管理进程），只有 AGS 自己访问它。端口和监听地址可以用 `PORT`、`INNOSCALE_HOSTNAME` 改（冒烟实测 `PORT=5096`、`INNOSCALE_HOSTNAME=::`：监听 `[::]:5096`，经 `127.0.0.1` 也连得上）。
- **用户**：镜像默认以 root 启动；入口脚本立即把自己换成 uid 1000（`opencode`）再执行，OpenCode 服务和它起的每个进程都是 uid 1000，以 root 留着的只有 PID 1 的 `tini`。原因在 AGS：它的管理进程 envd 只有以 root 运行才能执行命令（以别的用户运行时每条命令都报 `operation not permitted`，特权容器也一样，实测），而镜像的默认用户决定它以谁运行。要容器里完全没有 root 的主机用 `--user 1000:1000` 启动，入口脚本原样工作（冒烟两种都跑）。去掉全部 capability 的主机必须同时给 `--user 1000:1000`：root 没有设置所属组的能力时，入口脚本拒绝启动并写明这一点，而不是让服务带着 root 的组运行。以 root 启动时入口脚本还会把空的、属于 root 的工作区和数据目录交给 uid 1000（下一条）。
- **AGS 的管理进程**（`INNOSCALE_ENVD=on`）：腾讯云 AGS 经 envd 管理自定义镜像——健康检查、登录沙箱、SDK 的命令和文件接口——镜像里必须带着它并运行着。入口脚本等 OpenCode 服务应答后才启动它（最多等 10 秒），所以 AGS 把沙箱判为就绪时运行时也在应答。它以 root 运行（原因见上一条），入口脚本在启动它之前把服务密码和 Relay 两类变量逐个清掉，它拿不到（冒烟读它的环境变量核对）。经 AGS 进沙箱的命令默认以 root 运行（在 `/root` 里），写进 `/workspace` 的文件归 root，服务改不了；要以 `opencode` 的身份执行或事后 `chown -R 1000:1000 /workspace`。点名用户只能点 `root` 或 `opencode`（E2B 习惯里的 `user` 镜像里没有，点名它的命令起不来），点名目录只能点存在的目录（`/home/user` 镜像里没有）。E2B 兼容的 SDK 对着这一版 envd 不点名用户和目录，默认用法照常；细则和实测在 [delivery.md](./delivery.md) 的 4.3。平台初始化（`/init`）之前，到得了 49983 的都能经它执行命令，所以别的主机上不要开。完整的配置步骤见 [delivery.md](./delivery.md) 第 4 节。
- **工作区必须对 uid 1000 可写**：agent 的文件工具和 shell 命令都写在 `/workspace`。不可写的工作区（例如宿主机上 root 属主的绑定挂载）入口脚本会拒绝启动（退出码 64，日志写明 `/workspace is not writable by uid 1000`）：这样的沙箱本来能启动、能通过健康检查，却干不了活。有一个例外是替平台处理掉的：以 root 启动（镜像的默认）时，入口脚本在降权之前先把**空的、属于 root 的** `/workspace` 和数据目录交给 uid 1000——刚挂进来的空数据盘就是这样的目录，这样它挂上就能用，不用谁先进去改属主。目录里已经有东西就不动它（那是别人放的文件），照上面的规则办。以 `--user 1000:1000` 启动时没有 root 可用，空目录也一样拒绝。
- **只读的工作区**（`INNOSCALE_WORKSPACE_READ_ONLY=1`）：工作区是有意只读挂载的，入口脚本不动它、也不检查它可不可写。这时能做什么、不能做什么（第十三轮逐项实测，冒烟每次复核）：工作区里的会话照常建、照常对话；文件写不进去（文件系统是只读的）；App 新建会话时要在工作区检出一份 worktree，git 要往仓库的 `.git/worktrees/` 里写，所以 `POST /api/worktree` 答 400 `WorktreeError`（`Read-only file system`）。要让会话在可写的检出里工作，Broker 再挂一份可写的克隆到数据目录下的 worktree 根（`/data/opencode/data/opencode/worktree/<名字>`，围栏认这个目录；属主要要是 uid 1000，不是的话入口脚本启动时警告）。**要注意上游把同一个仓库的克隆算成同一个项目，项目的主目录是最先解析到的那个检出**（`packages/core/src/project.ts`：Clones share a project ID; only replace a canonical directory that is gone）。所以：克隆先被解析（沙箱起来后先在克隆里建一个会话），`POST /api/worktree` 只带 `projectID` 就从克隆检出（实测 200，worktree 建在数据目录下，会话在里面跑完一轮提示，uid 1000 写得进去）；只读检出先被解析，只带 `projectID` 的请求就还是从只读检出检出、照样 400，这时请求体里带上 `"from": "<克隆的容器内路径>"` 指明从克隆检出（实测 200）。官方 App 的新建会话流程只带 `projectID`，所以走只读工作区的 Broker 要么保证克隆先被解析，要么自己发带 `from` 的请求。**最省事的做法仍然是给一个可写的工作区。**
- **git 身份**：agent 在仓库里提交时 git 需要身份，镜像默认设为 `InnoScale Sandbox <sandbox@innoscale.invalid>`。Broker 可以用 `INNOSCALE_GIT_USER_NAME`、`INNOSCALE_GIT_USER_EMAIL` 换成沙箱所属用户。
- **只启用 Relay 这一个 provider**：OpenCode 自带一批 provider，其中 `opencode` 这个 provider 有一批**不需要任何密钥**的模型，从公网地址提供。上游不加处理时，运行时启动一两秒后把它们和 Relay 的模型一起列给客户端（实测 12 个，11 个是 `opencode/seaglass-alpha-free` 这样的），App 的模型列表里能选到，会话选了之后对话就绕过 Relay 发往 opencode.ai。入口脚本因此在配置里写入两条策略：除 `innoscale` 之外的 provider 一律拒用（`{"action":"provider.use","resource":"*","effect":"deny"}`，再 `allow` `innoscale`）。之后客户端只被提供 Relay 的那一个模型，硬选其余的答 404。

  **策略之外，免密钥模型本身也关掉了（第十四轮）。** 策略是在每一份模型列表生成之后才生效的：一个目录第一次被问到之后的半秒钟里，`/api/model` 先答一个空列表，再把 OpenCode 自带的 11 个免密钥模型列出来（约五分之一秒），然后才只剩 Relay 的那一个——启动时如此，此后每个新目录（新会话的 worktree）第一次被问到时也如此，十次里十次。官方 App 恰在那一刻问到，就把默认模型定在其中一个上（实测是 `opencode/big-pickle`），此后一直报「Model unavailable」，直到重新加载页面。会话选了这种模型时回合直接失败，请求不出沙箱（所以不违反「模型请求必须打 Relay」），代价是用户的消息发不出去。入口脚本因此默认设 `OPENCODE_DISABLE_FREE_MODELS=1`（上游自己的开关，把这批模型从目录里拿掉）：此后任何时刻的列表里都没有它们（启动 4 次、新目录 6 次实测；冒烟每次复核）。别改回。

  **这两条写在两份文档里（第十三轮加的）。** 服务以 uid 1000 运行，agent 也是 uid 1000，运行时自己的配置文件（`config/opencode/opencode.json`）agent 改得动，服务几秒内就重新加载（实测：把它改成别的 provider、去掉策略之后，12 个模型里不要密钥的 11 个又回来了）。所以以 root 启动时入口脚本另外写一份属于 root 的：`/etc/opencode/opencode.json`（`root:opencode`，0640），只放 Relay 的 provider、这两条策略、关闭分享，以及 Broker 经 `INNOSCALE_POLICIES` 传的强制拒绝（Broker 没有挂自己的文档时；挂了见下表）；每次启动重写，说的是这次启动的环境。上游把 `/etc/opencode` 下的文档读在所有其他文档**之后**，所以它的设置压过运行时自己的；uid 1000 改不了、删不了、挪不走它（实测）。启动日志那一行里的 `provider lockdown in …` 说的就是这条限制写在哪几份文档里。**这两类文档（属于 root 的那份，和下表里入口脚本写在另一个名字下的那份）只写 Relay 的地址，不写 Relay 的凭证**：凭证只在运行时自己的配置里（0600）。第十四轮之前入口脚本的文档里也带着凭证——它可能落在 Broker 挂进来的目录里（下表第四行），那里的权限归 Broker。按 Broker 的启动方式分：

  | Broker 怎么启动 | 属于 root 的那份 | 「只启用 Relay」在哪 |
  |---|---|---|
  | 以 root（镜像的默认），不挂自己的文档 | `/etc/opencode/opencode.json` | 两份都有，agent 解除不了；Broker 经 `INNOSCALE_POLICIES` 传的强制拒绝也在属于 root 的那份里 |
  | 以 root，Broker 把自己的文档只读挂载在 `/etc/opencode/opencode.json` | 入口脚本的写在另一个名字 `opencode.jsonc`，只放 Relay 的 provider（地址）、这两条策略和关闭分享（**不放** Broker 的强制拒绝，免得压过 Broker 文档里的策略；它们只在运行时自己的配置里） | 两份都有，agent 解除不了。两个名字上游都读，**后读的 `opencode.jsonc` 压过 `opencode.json`**：Broker 的文档若放开了别的 provider，会被入口脚本的压住（实测：Broker 的文档写 `provider.use * allow`，模型列表里仍只有 Relay 的）。启动那一行写 `… beside a document of the host's in /etc/opencode/opencode.json` |
  | 以 root，Broker 把自己的文档挂载在 `/etc/opencode/opencode.jsonc` | 入口脚本的写在 `opencode.json` | 入口脚本的被 Broker 的文档压住（上游后读 `.jsonc`，实测：Broker 的文档放开全部 provider 时，不要密钥的模型又回来了）。这是控制面自己的决定，镜像不替它拦，但启动时打一条警告，启动那一行写 `… beside a document of the host's in /etc/opencode/opencode.jsonc, which outranks both`。**要保留这条限制，Broker 的文档挂在 `opencode.json`，不要挂在 `.jsonc`** |
  | 以 root，Broker 把自己的文档只读挂载在 `/etc/opencode/opencode.json`，而这个文件在一个读写挂载的目录里（挂的是 `/etc/opencode` 这个目录） | 入口脚本的写在同一目录的 `opencode.jsonc`，内容同上一行 | 同上一行。**Broker 的文档原样不动**（冒烟逐字节比对，Broker 文档里的强制拒绝照样生效）。第十四轮之前入口脚本把它整个替换掉了——Broker 的策略没了，Relay 的凭证还写进了 Broker 的目录；旧镜像上这一项失败 |
  | 以 root，两个名字都挂了 Broker 的文档 | 没有 | 只在运行时自己的配置里，**agent 改得动**；启动时打一条警告，启动那一行写 `provider lockdown in the runtime user's own configuration only, which the agent can rewrite, beside documents of the host's in /etc/opencode/opencode.json and /etc/opencode/opencode.jsonc, the latter outranks both`（第十四轮起两个名字都写上，之前只写一个） |
  | `--user 1000:1000` | 没有（容器里没有 root） | 只在运行时自己的配置里，**agent 改得动**；启动那一行写 `provider lockdown in the runtime user's own configuration only, which the agent can rewrite` |

入口脚本自己写的那份文档（上表第二到第四行）都**只带 Relay 的地址**（`baseURL`），不带 `apiKey`（第十四轮起；冒烟对每一份都搜过）。另外，启动那一行里「属于 root 的文档」「Broker 的文档」这两个名字只认入口脚本自己第一次运行时看到的：以 root 启动时它把自己换成 uid 1000 再执行一遍，交接用的三个内部变量只在这第二遍里读，从环境里传进来不改变启动那一行说的是什么（第十四轮之前环境里带的值会让那一行说错；冒烟以 root 和 `--user 1000:1000` 各核对一次）。

  `INNOSCALE_POLICIES` 传的强制拒绝同理：没挂 Broker 的文档时写在属于 root 的那份里，agent 解除不了；挂了的时候只写在运行时自己的配置里，agent 改写自己的配置就解除得了——这一条正是 Broker 该把文档挂进 `/etc/opencode/opencode.json` 的理由（冒烟的 `models` 和 `config` 七项每次复核）。
- **模型的上下文和输出上限**：运行时按「上下文窗口」安排每次请求（提示词放得进窗口，接近窗口时自动摘要较早的对话），按「输出上限」限制要多长的回复。两者由 `INNOSCALE_RELAY_CONTEXT`（默认 200000）和 `INNOSCALE_RELAY_OUTPUT`（默认 32000）给出，默认值就是 OpenCode 对一个它不认识的模型的默认值。Relay 后面的真实模型窗口不是 200k 时必须照实填：写得比真实的大，长对话进行到某一轮时模型就会拒绝请求。
- **网络**：启动不需要网络（实测在完全没有网络的容器里 0.7 秒内开始监听）；对话和工具只访问 Relay，别的都不访问（冒烟的 `--no-egress` 把沙箱放在一个出不去的 Docker 网络里跑完整套流程，每次复核）。所以沙箱只需要能到 Relay 的内网地址。`webfetch`、`websearch` 两个工具要出外网才用得了，允不允许是平台的事（见「镜像里有什么」）。
- **时钟**：Ticket 校验留 5 秒时钟偏差。沙箱时钟与控制面相差超过 Ticket 的时长（参考实现是 30 秒）时所有请求都是 `401`；落后超过 59 分钟则被当作签得太久而拒收。云主机的时钟要同步。
- **就绪判定**：Broker 用私钥签一张 Ticket，`curl -fsS -H 'Authorization: Bearer <ticket>' http://<容器地址>:4096/api/info` 返回 200。传了密码的也可以用 `curl -fsS -u "opencode:$OPENCODE_SERVER_PASSWORD" …/api/info`。镜像里定义的 `HEALTHCHECK` 没有私钥：有密码时要求 200，没有时把 `/api/info` 的任何 HTTP 应答（即 `401`）当作「服务已在应答」。本机实测从容器启动到应答约 1 秒（冒烟的 `health` 项记录），健康检查在启动后数秒内变为 `healthy`。`/api/model` 第一次被问到时先答一个空列表，半秒后才只剩 Relay 的那一个模型（见「只启用 Relay 这一个 provider」）：就绪判定不必等它，官方 App 自己会再问。
- **停止**：`SIGTERM`。进行中的回合会收到 `session.execution.interrupted`（`reason: "shutdown"`）。停掉之后再对 `/data/opencode` 整目录做 checkpoint。

## 环境变量

| 变量 | 必需 | 说明 |
|---|---|---|
| `OPENCODE_SERVER_PASSWORD` | 否（或用 `_FILE`） | 服务密码，建议**不传**。不传时上游随机生成一个，谁都拿不到，Ticket 是唯一入口。传了则运行时也认 `Authorization: Basic base64(opencode:<密码>)`；但沙箱里的一切都是同一个用户，传入的密码 agent 的 shell 和 App 的终端读得到（见「凭证边界」）。密码和 `INNOSCALE_TICKET_PUBLIC_KEY` 至少给一个 |
| `INNOSCALE_RELAY_BASE_URL` | 是 | 控制面 Relay 的地址，OpenAI 兼容，**包含 `/v1`**。运行时只请求 `<它>/chat/completions` |
| `INNOSCALE_RELAY_API_KEY` | 是（或用 `_FILE`） | 该沙箱的 Relay 凭证，以 `Authorization: Bearer <值>` 发出。应当短时有效 |
| `INNOSCALE_TICKET_PUBLIC_KEY` | 否（或用 `_FILE`） | 控制面签 Runtime Ticket 用的 Ed25519 公钥：PEM，或 32 字节原始公钥的 base64url。不是 Ed25519 的值在启动时就被拒绝（退出码 64）。不设则运行时拒绝一切 Ticket，只认密码 |
| `INNOSCALE_SANDBOX_ID` | 设了公钥就必需 | 这台沙箱自己的 ID。每张 Ticket 的 `sandboxId` 必须等于它，否则拒绝 |
| `INNOSCALE_RELAY_MODEL` | 否 | 模型 ID，默认 `innoscale-relay`。Relay 按它路由到真实模型 |
| `INNOSCALE_RELAY_CONTEXT` | 否 | Relay 后面那个模型的上下文窗口，单位 token，正整数，默认 `200000`。照真实模型填（见「怎么拉起」）。不是正整数时启动即被拒绝（退出码 64） |
| `INNOSCALE_RELAY_OUTPUT` | 否 | Relay 后面那个模型一次最多能输出多少 token，正整数，默认 `32000`。同上 |
| `PORT` | 否 | 监听端口，默认 `4096`（冒烟实测改成 `5096`） |
| `INNOSCALE_HOSTNAME` | 否 | 监听地址，默认 `0.0.0.0`（冒烟实测改成 `::`；启动那一行里写成 `[::]:4096`） |
| `INNOSCALE_WORKSPACE_DIR` | 否 | 工作区，默认 `/workspace`。新会话默认在这里。它同时是请求围栏的根：请求只能指到它、`<数据目录>/worktree` 或二者之下（补丁 0005） |
| `INNOSCALE_DATA_DIR` | 否 | 可写数据根，默认 `/data/opencode`。config、cache、data、state 四个子目录都在它下面 |
| `INNOSCALE_WORKSPACE_READ_ONLY` | 否 | 设为 `1` 表示工作区是有意只读挂载的：入口脚本不动它、不检查它可不可写。不设时，工作区对 uid 1000 不可写就拒绝启动。只读工作区下能做什么、worktree 怎么建，见「怎么拉起」的「只读的工作区」 |
| `INNOSCALE_GIT_USER_NAME`、`INNOSCALE_GIT_USER_EMAIL` | 否 | 沙箱里 `git commit` 用的身份，默认 `InnoScale Sandbox` / `sandbox@innoscale.invalid`。Broker 可以传沙箱所属用户的 |
| `INNOSCALE_ENVD` | 否 | 只在腾讯云 AGS 上设为 `on`：入口脚本在 OpenCode 服务就绪后启动 AGS 的管理进程 envd（49983，`GET /health`）。别的值和不设一样不启动。镜像里没有 envd 的构建上设了它，启动即被拒绝（退出码 64）。见「怎么拉起」和 [delivery.md](./delivery.md) 第 4 节 |
| `INNOSCALE_CORS_ORIGINS` | 否 | 允许跨域访问运行时的来源，**可以写多个**，用逗号或空格分开（第十三轮之前只能写一个：上游的 `--cors` 每次带一个来源，把逗号分隔的一串交给它，一个都不放行；现在入口脚本拆开逐个传）。设了的来源会得到 `Access-Control-Allow-Origin`，别的来源照样得到应答，只是不带这个头，浏览器便读不到。启动那一行里 `CORS origins N` 是放行的个数。经 Gateway 同源访问时不需要 |
| `INNOSCALE_PERMISSIONS` | 否 | 控制面给这个沙箱的每个智能体设的审批规则：JSON 数组 `[{"action","resource","effect"}]`，三个字段都得是字符串，`effect` 只认 `allow`、`ask`、`deny`（形状不对的启动即被拒绝，见下）。排在智能体自己的规则之后、会话的 `permissions` 之前，同一处后匹配的赢，所以会话自己的规则可以收紧也可以放宽。例：`[{"action":"shell","resource":"*","effect":"ask"}]` 让每条 shell 命令都先问；`[{"action":"shell","resource":"*","effect":"ask"},{"action":"shell","resource":"echo *","effect":"allow"}]` 让 `echo` 开头的不问、其余都问（第十四轮实测，冒烟每次复核；此前这个变量只验证过启动时收下，没验证过生效） |
| `INNOSCALE_POLICIES` | 否 | 控制面的强制拒绝：同样形状的数组，`action` 用 `tool.use`，`resource` 形如 `"<工具名>:<匹配>"`。在所有规则和已保存的审批之后判定，会话和用户都解除不了。例：`[{"action":"tool.use","resource":"shell:rm -rf *","effect":"deny"}]`。镜像自己还会在它后面追加两条「除 `innoscale` 外一律不用别的 provider」的语句（见「怎么拉起」） |
| `OPENCODE_DISABLE_FREE_MODELS` | 否 | 入口脚本默认设为 `1`（上游自己的开关）：把 OpenCode 自带的那批免密钥模型从模型目录里拿掉。**不要改回**——原因见「只启用 Relay 这一个 provider」（每一份模型列表都先于策略生效，官方 App 恰在那一刻问到就会把默认模型定在其中一个上）。策略照旧禁用它们的 provider，所以改回也不会让模型请求出了沙箱，只是把那个竞态放回来 |

Relay 凭证和公钥（以及密码，如果传）都可以用 `INNOSCALE_RELAY_API_KEY_FILE`、`INNOSCALE_TICKET_PUBLIC_KEY_FILE`、`OPENCODE_SERVER_PASSWORD_FILE` 指向挂载进来的文件。用 `-e` 传入的凭证会留在容器配置里（`docker inspect` 可见），挂载文件不会；公钥不是秘密，两种方式都行。变量优先：变量有值时不再去读文件。文件读的是全部内容，末尾的换行和 CR 都去掉（Windows 行尾的文件也能用）；Relay 凭证和 Ticket 公钥还去掉前后的空白，公钥按 base64url 给出时中间的换行也去掉（Docker `secret` 里有折行的一样能用）。`_FILE` 指向的文件读不到（没挂进来，或运行用户没有权限）时入口脚本以退出码 64 退出并写明是哪个文件——否则运行时会通过健康检查，却对每个请求都答不出模型。镜像的 `HEALTHCHECK` 同样支持密码的两种方式，读密码文件时同样去掉末尾的换行和 CR（第十四轮之前它保留 CR：Windows 行尾的密码文件服务照常认，健康检查却一直答不上，容器被判成 `unhealthy`；冒烟用带回车的密码文件核对服务和健康检查两处）；没有密码时它把 `/api/info` 的任何 HTTP 应答（`401`）当作「服务已在应答」。

以下情形入口脚本都以退出码 64 退出，并在日志里指出是哪个变量、哪里不对（冒烟逐项复核）：必需变量缺失（Relay 地址、Relay 凭证为空或只有空白）；密码和公钥都没有；Relay 地址不带 `http://` 或 `https://`；两个规则变量不是 JSON 数组、或元素不是 `{ action, resource, effect }`——三个字段缺一个、有一个不是字符串、`effect` 不是 `allow` / `ask` / `deny` 之一都算（第十四轮加的：上游把形状不对的规则悄悄丢掉、一声不吭，控制面以为设上了，其实没有）；两个上限不是正整数；公钥不是 Ed25519；`_FILE` 指向的文件读不到；启动命令后面附加了参数（入口脚本不接参数）。都是服务启动**之前**拦下的。

### Relay 要满足什么

`POST <INNOSCALE_RELAY_BASE_URL>/chat/completions`，OpenAI Chat Completions 格式，需要支持**流式**（`stream: true`，SSE 增量）和**工具调用**（请求里有 `tools`，响应里是 `tool_calls`）。请求头带 `Authorization: Bearer <INNOSCALE_RELAY_API_KEY>`。`tools/lib/relay.mjs` 是一个参考实现（约 260 行，大半是冒烟用的脚本化应答），冒烟和 `demo` 用的就是它。

Relay 之外运行时不需要访问外网：模型目录已内嵌，分享已关闭。模型请求只有 Relay 这一个去处：配置里只启用了 `innoscale` 一个 provider，OpenCode 自带的那些 provider——包括不需要密钥的 `opencode`——一概被策略关掉（见「怎么拉起」）。agent 自己的工具（如 `webfetch`）能不能出网由 Broker 的网络策略决定。

Relay 出错时运行时怎么对待（实测，`smoke` 每次复核第一种）：

| Relay 的答复 | 运行时的反应 |
|---|---|
| 鉴权错误（实测 `401`） | 回合立刻以 `session.execution.failed` 结束，错误类型 `provider.auth`，Relay 的状态码和**响应正文**原样进入会话消息和事件，浏览器看得到。所以 Relay 的错误正文里不能带凭证 |
| `5xx`、断开连接、声明是事件流却发了别的内容 | 当作一时的故障，自动重试 10 次（约 85–90 秒，间隔从 2 秒逐次加长到 12 秒），其间会话保持忙碌；都失败后回合以 `session.execution.failed` 结束（`provider.internal`、`provider.transport`、`provider.invalid-output`）。只对真正一时的故障答 `5xx`，其余答明确的 `4xx` |

无论哪种失败，运行时出示的 Relay 凭证都不在它报告的内容里：失败回合的事件、消息、导出、会话信息，以及整条事件流，冒烟都逐处搜过。

## Runtime Ticket（需求 §6.4 第 2 条）

Gateway 到运行时的每一次请求都可以用 Ticket 代替密码。合同如下，参考实现在 `tools/lib/ticket.mjs`（`createTicketIssuer()` 对应控制面的密钥服务，`signTicket()` 对应 Gateway 每次请求做的事），三十多行。

| 项 | 约定 |
|---|---|
| 格式 | 标准 JWT，`alg` 必须是 `EdDSA`（Ed25519），放在 `Authorization: Bearer <jwt>` |
| 必需 claim | `sandboxId`（等于这台沙箱的 `INNOSCALE_SANDBOX_ID`）、`opencodeSessionId`（这次请求所属的 OpenCode 会话；不属于某个会话的请求如 `/api/info`、`/api/event` 用一个固定值）、`userId`（InnoScale 用户 ID）。三个都必须是非空字符串 |
| 有效期 | `exp`，Unix 秒。运行时允许 5 秒时钟偏差，并且**拒收 `exp` 在一小时之后的票**，和拒收过期的票一样答 `401`（补丁 0009）：Ticket 在 Gateway 与沙箱之间就是在外的凭证，控制面把 TTL 写错了，也不能变成一张长期的票。参考实现默认 30 秒：Ticket 在请求到达时校验，之后的流式响应不再校验，所以 30 秒足够 |
| 密钥 | 控制面持私钥，Broker 给运行时的只有公钥（`INNOSCALE_TICKET_PUBLIC_KEY`）。沙箱内没有任何东西能签出 Ticket |
| 撤销 | 两级：单张 Ticket 到 `exp` 自然失效；轮换密钥对则让所有旧 Ticket 立即失效（给新沙箱新公钥即可，旧沙箱随 Ticket 过期） |
| 买不到更久的东西 | 配对（`POST /api/pair` 领一个码，`GET /auth/connect/<code>` 不带任何凭证把码换成会话令牌）在有围栏的运行时上一律 `403 ForbiddenError`，链接页答 `401`（补丁 0008）。上游的会话令牌有效 30 天、用服务密码签名，而服务进程运行期间密码不换：不挡的话，拿着一张 30 秒 Ticket 的客户端就换到了一个月的凭证 |
| 校验位置 | `authorizedRequest()`，即运行时所有鉴权检查的入口；验签失败、过期、claim 缺失、沙箱不匹配一律落到密码校验，再失败就是 `401` |
| 不做的事 | 运行时**不**按路由校验 `opencodeSessionId`（一张 Ticket 能访问同沙箱的任意会话）。会话级的访问控制由 Gateway 做：它只代理路径里的会话与 Ticket 一致的请求 |

冒烟里的八项检查覆盖：合法 Ticket 通过、一张 Ticket 换不到配对码、过期拒绝、签得太久（一小时零一分钟、一天、三十天）拒绝而三十分钟通过、另一把钥匙拒绝、另一个沙箱拒绝、缺 claim / 换算法 / 未签名拒绝、只用 Ticket（不用密码）跑完一个会话。Ticket 的时长由签名的一方决定，运行时核对 `exp` 的两头。验票本身另有单元测试 `packages/server/test/auth.test.ts`（过期、超过一小时、另一把钥匙签、签名对不上内容、换了算法、格式不对、另一个沙箱、每个 claim 缺失或为空），构建镜像时和围栏的测试一起运行。

## 挂载与数据

| 挂载点 | 内容 | 谁负责 |
|---|---|---|
| `/workspace` | L0 工作区，agent 的读写和 shell 都落在这里 | Broker 挂载 |
| `/data/opencode` | L2：`data/opencode/opencode.db`（SQLite）、配置、缓存、状态 | Broker 挂载；回收前整目录做 checkpoint |
| `/etc/opencode/opencode.json` | 可选，只读：控制面自己的文档。`{"policies":[…]}` 是强制拒绝（见「审批与控制面的规则」）。这是 OpenCode 的「系统配置目录」，其中的 `policies` 排在一切之上；其他键也生效，例如 `"instructions": ["/workspace/AGENTS.md"]` 让工作区的项目指令进模型上下文（工作区自己的配置层默认是关掉的，见「镜像里有什么」）。目录属于 root，沙箱自己的用户改不了。**挂在 `opencode.json`，不要挂在 `opencode.jsonc`**：上游后读 `.jsonc`，挂在 `.jsonc` 的文档会压过入口脚本自己的那份，「只启用 Relay」就由它说了算（见「只启用 Relay 这一个 provider」里的表）。不挂时入口脚本在这里写自己的一份。也可以挂一个目录到 `/etc/opencode`（里面是 Broker 的 `opencode.json`）：Broker 的那份不动，入口脚本的写在同一目录的 `opencode.jsonc`，结果同上（第十四轮实测，冒烟每次复核） | Broker 挂载（`:ro`） |

SQLite 路径固定是 `<INNOSCALE_DATA_DIR>/data/opencode/opencode.db`（这个 pin 的频道是 `latest`，所以文件名不带频道后缀）。库里是这个沙箱的全部执行现场：会话（`session_v2`）、消息（`session_message`）、消息的分片（`session_part`）、用户点「始终允许」保存下来的审批（`permission`）、项目（`project`）。`tools/lib/checkpoint.mjs` 能在不改动文件的前提下读出这些表的行数。

冒烟验证了 checkpoint 的语义：停掉运行时、原样保留数据目录、再在同一目录上启动，之前的会话和消息都读得回来，「始终允许」的审批也仍然生效。所以 **checkpoint = 停机后对 `/data/opencode` 整目录打快照**，AGS 和 CVM 做法相同。对话的回显仍然只认 COS，这个库只是执行现场。

两个挂载目录必须对 uid 1000 可写（都用 root 属主的卷实测过）：数据目录不可写时，入口脚本在创建它的子目录时以退出码 64 退出；工作区目录在但不可写时，入口脚本同样以 64 退出并写明原因——没有这一步时沙箱会正常启动、健康检查通过、能聊天，只是 agent 写不了文件。以 root 启动时，空的 root 属目录由入口脚本交给 uid 1000（冒烟用 `--tmpfs /workspace:mode=0755` 实测；挂在 `/data` 上的空盘也实测过，数据目录是入口脚本建出来再交出去的），有内容的目录不动，以 uid 1000 启动时空的也拒绝。Linux 宿主机上的绑定挂载目录要事先 `chown 1000:1000`；空的新命名卷会自动继承镜像里目录的属主，不需要处理。

**数据目录下再挂卷**（例如只读工作区配的那份克隆，挂在 `/data/opencode/data/opencode/worktree/<名字>`）：容器运行时会替这个挂载点把它上面的各级目录建出来，建出来的是 root 的、`0755`，数据目录于是不再为空。第十三轮之前入口脚本因此不再把数据目录交出去，服务以 uid 1000 起来后连自己的日志目录都建不了，**打印完「listening on …」那一行就退出**（实测：`PermissionDenied: FileSystem.makeDirectory (/data/opencode/data/opencode/log)`，健康检查永远不过，日志里只有那一行和一段堆栈）。现在以 root 启动时，数据目录本身和它下面属于服务自己的那几层（`data`、`data/opencode`、`data/opencode/worktree`、`config`、`config/opencode`、`cache`、`state`），只要是 root 的、uid 1000 又写不了，就交给 uid 1000，空不空都交；只交目录本身，不动里面的文件，工作区不在此列。挂在 worktree 根下的那份克隆本身要由 Broker 保证归 uid 1000 可写，不是的话入口脚本启动时打一条警告（上级目录是 root 的情形冒烟每次复核；克隆本身归不归 uid 1000 的两种情形用命名卷实测过）。

工作区里的文件不必都归 uid 1000。Broker 通常在宿主机上克隆后把目录交过来，其中的 `.git` 仍是别人的属主，git 对此一律拒绝工作（`dubious ownership`），运行时就把检出当成普通目录：App 新建会话时的 worktree 流程会失败，agent 跑的每一条 git 命令也一样。入口脚本因此让 git 信任所有目录（`git config --global --add safe.directory '*'`）。冒烟的工作区正是这样挂进来的，`worktree` 项在新镜像上通过，在入口脚本还没有这一步的旧镜像上失败（实测）。

## 会话导出（需求 §7.3，L1 形状）

控制面往 COS 写的「L1」就是一次会话的 JSON 快照，读法在 `tools/lib/export.mjs`（`exportSession(client, sessionID)`），和官方 App 自己的「导出会话」命令完全一致：

1. `GET /api/session/<id>` 取会话信息；
2. `GET /api/session/<id>/message?limit=200&order=asc` 取第一页，跟着 `cursor.next` 翻页（带 `cursor` 时不能再带 `order`，否则 400），直到没有 `next`。

结果形如 `{ exportedAt, session, messages }`，消息保持 API 原样：这个 pin 里用户消息的文本在 `text`，助手消息的分片在 `content`（工具调用及其输出都在里面），`idle`、`shell` 等类型的消息两者都没有。`messageParts(message)` 兼容旧 pin 的 `parts` 字段。上游另有 `GET /api/experimental/session/<id>/export` 返回同样的 `{ info, messages }`，以及对应的 `POST /api/experimental/session/import` 可以把快照导回去，但路径标着 experimental，所以参考实现用的是稳定路由。

## 凭证边界

有两条。一条在浏览器和运行时的 API 之间：Gateway 用 Ticket 放行浏览器、原样转发它的请求，所以是运行时自己不能把凭证交出去。另一条在沙箱内部：agent 的 `shell` 工具是服务端的子进程，和服务端、和 App 的终端是同一个用户（uid 1000）。

### 浏览器一侧：API 不交出任何凭证

上游假设「能调用这个 API 的就可以知道一切」，因为它有服务密码守着。InnoScale 的运行时多了一种客户端：拿着 Gateway 签发的 Ticket 的浏览器，它发什么请求 Gateway 就转什么。下面是这个 pin 在运行时里挡住的东西，`smoke` 每次逐条复核；围栏外会话的那几行，冒烟先让一个不带围栏的运行时把会话存进数据目录，再在带围栏的运行时上复核，补丁自带的测试也逐条跑。

| 上游的行为 | 这个 pin | 冒烟项 |
|---|---|---|
| `GET /api/config`、`/api/provider`、`/api/model` 原样返回 provider 设置里的 `apiKey`，即沙箱的 Relay 凭证；官方 App 一加载就请求这三组路由 | 返回同样的对象，只去掉 `apiKey` 和 `tls`。没有任何客户端读这两项（App、TUI、SDK 连 provider 都走 auth 路由） | `listings` 两项（补丁 0004） |
| 请求里的 `location[directory]`、`x-opencode-directory`、会话 `create` / `import` / `move` 请求体里的目录可以是任何目录，文件路由（`/api/fs/read/*` 等）于是成了运行用户可读文件的读取器：`/run/secrets` 下的密码文件、带 Relay 凭证的配置文件都在内 | 只能是工作区、`<数据目录>/worktree` 或二者之下；其余 `404`。符号链接两侧都先解析真实路径；新 worktree 的父目录同样受限 | `perimeter`、`worktree`（补丁 0005） |
| 请求目录在工作区内，`GET /api/fs/list` 的 `path` 却指到别的目录：上游不约束这个参数，请求能列出运行用户可读的任何目录 | `404 FileNotFoundError`，与不存在的路径一样 | `paths`（补丁 0006） |
| `POST /api/experimental/fs/write` 的 `path` 同样不受约束（上游有意如此，让客户端把文件暂存到临时目录），请求能改写运行时自己的配置 | 只能写进工作区和运行时的临时目录（App 把用户附带的文件暂存在那里），其余 `404`。工作区里的符号链接按它指向的真实位置算 | `paths`（补丁 0006） |
| 提示词的 `files[]` 可以带任何 `file:` URL，服务端读出这个文件发给模型，也写进会话历史：附上配置文件，Relay 凭证就到了模型那里，再经消息路由回到浏览器 | 围栏之外的文件 `400 Unable to read attachment`，没有任何东西发给模型；工作区里的文件和暂存在临时目录里的上传照常能附 | `attachments`、`model`（补丁 0006） |
| `GET /api/info` 返回运行时自己的主机名和监听地址，而官方 App 一加载就请求它 | 不带 `hostname` 和 `urls` | `address`（补丁 0006） |
| `POST /api/debug/heap-dump?directory=/workspace` 把服务进程的内存（含 Relay 凭证）写进工作区，再经文件路由读回 | 有围栏时 heap dump 固定写日志目录，请求指不到可读的地方 | `debug`（补丁 0005） |
| 围栏之外的会话（只可能来自加围栏之前保存的数据）：它的消息、上下文、导出、日志、终端都照常可用，还能以它为父建子会话，会话列表和项目列表里也有它 | 带会话 ID 的 50 条路由一概 `404 LocationNotFoundError`，两个列表里都没有它 | 补丁自带的 `packages/server/test/perimeter.test.ts`，构建镜像时逐条跑（补丁 0006） |
| 用查询串或请求体指名一个会话的路由不问围栏：`GET /api/experimental/artifacts?sessionID=`（和创建路由的请求体）对围栏外的会话答「在」，`POST /api/experimental/automation` 能给它建自动化、列表里看得到、管理路由能操作，不带会话也不带目录时在家目录里跑；`GET /api/experimental/session/stats` 把它也算进去（补丁 0010） | 和路径里指名它一样答「不存在」：artifacts 404，自动化建不了、列不出、管不了（404），不带会话也不带目录的请求 400，统计只算围栏之内的会话 | `perimeter`（围栏外会话的那一项）；补丁自带的 `packages/server/test/perimeter.test.ts` |
| `POST /api/session` 不带目录时把会话建在服务进程自己的工作目录里，不问围栏；`/api/info` 在路由就绪之前的 503 应答里带着服务自己的地址（补丁 0010） | 工作目录在围栏之外时 404 `LocationNotFoundError`（镜像在 `/workspace` 里启动服务，所以只有宿主自己在别处启动它才遇得到）；没就绪的应答里没有地址 | `startup`（以 `--workdir /` 启动的一项）、`address`（就绪之前的应答）；补丁自带的测试 |
| 不传服务密码时，上游把自己编的密码打印到标准输出，读得到沙箱日志的人就有了绕过 Gateway 的入口 | 有围栏时不打印 | `log`（补丁 0007） |
| `POST /api/pair` 对任何通过了鉴权的客户端（带 Ticket 的也算）发配对码，`GET /auth/connect/<code>` 不需要任何凭证就把码换成会话令牌（或写进 cookie）。令牌有效 30 天、用服务密码签名，哪里都当密码用：一张 30 秒的 Ticket 由此换成一个月的凭证 | 有围栏时 `POST /api/pair` 答 `403 ForbiddenError`，不发码；链接页答 `401`。用 Ticket 和用密码问都是 403 | `ticket`（补丁 0008） |
| `POST /api/worktree` 把请求给的 `name` 原样接到 worktree 的父目录后面，`name` 里带 `../..` 就把项目的一份检出写到运行用户能写的任何地方（修复前实测越过了围栏的根；`..` 的层数够多就能写出 `/data/opencode`），越过围栏 | worktree 只建在它的父目录之下；带 `..` 的名字答 `WorktreeError: Invalid worktree directory`，有没有围栏都一样 | `worktree`（补丁 0008） |
| `PATCH /api/project/{id}` 能把项目的规范目录（worktree 从它检出）改到任何目录 | 规范目录在工作区之外时 `404 ProjectNotFoundError` | `worktree`（补丁 0008） |
| OpenCode 自带一批 provider；其中 `opencode` 这个 provider 有一批不需要任何密钥的模型，从公网地址提供。上游不加处理时，运行时启动一两秒后把它们和 Relay 的模型一起列给客户端（实测 12 个），会话选了之后，模型请求就绕过 Relay 发往 opencode.ai——需求 §2.3 要求模型请求必须打控制面 Relay | 配置里写入两条策略：除 `innoscale` 之外一律 `provider.use` deny。客户端只被提供 Relay 的那一个模型，硬选其余的答 404。以 root 启动时这两条还在一份属于 root 的文档里，agent 改自己的配置也解除不了（第十三轮；此前改回去 11 个模型就回来了，实测）；第十四轮起入口脚本另设 `OPENCODE_DISABLE_FREE_MODELS=1`，免密钥模型不进模型目录——每一份模型列表在策略生效之前有约五分之一秒会把它们列出来（见「只启用 Relay 这一个 provider」） | `models`、`config` 四项（入口脚本的配置，不是补丁） |
| — | 用 Ticket 把这个 pin 的全部可读 API（84 个操作）问一遍，每个应答里搜 Relay 凭证、服务密码和运行时自己的地址 | `every route`：758 次请求，0 泄露。没应答的 25 个操作逐个列在报告里（都要一个真实的 ID，或被策略关闭） |

浏览器端到端的 `f5` 项从另一个方向看同一件事：读真实浏览器收到的每一个 API 应答（187 个），里面没有 Relay 凭证，没有服务密码，也没有运行时自己的地址。用同一套冒烟去跑之前几轮审计的镜像，上表里 0006、0007 的几行各自失败，「只启用 Relay」那一行在第八轮修复之前的镜像上失败——所以这不是理论上的风险。

### 沙箱一侧：同一个用户能主动去读什么

| 同用户进程从哪里读 | 服务密码 | Relay 凭证 | Ticket 公钥 |
|---|---|---|---|
| 工具进程自己的环境变量（`env`） | 不能 | 不能 | 能（不是秘密） |
| 服务进程的 `/proc/<pid>/environ` | Broker 传了密码时**能** | 不能 | 能 |
| PID 1（`tini`）的 `/proc/1/environ`（凭证用 `-e` 传入时） | 以 `--user 1000:1000` 启动时传了**能**；按镜像默认以 root 启动时不能——`tini` 是 root，别的用户读不了它的环境（实测 `Permission denied`） | 以 `--user 1000:1000` 启动时**能**；按镜像默认启动时不能（同左） | 能 |
| `/run/secrets/` 下挂载的密钥文件（凭证用 `_FILE` 传入时） | 传了**能** | **能** | — |
| `config/opencode/opencode.json`（0600） | 不含 | **能** | 不含 |

第一行是这个 pin 做到的：工具进程不会从环境变量里**继承**到任何凭证——补丁 0002 让服务端读完密码就删掉该变量，入口脚本把 Relay 配置写进只有本用户可读的文件并丢弃 `INNOSCALE_RELAY_*`。

加粗的几处是同一用户的进程可以**主动**去读的，镜像挡不住。对服务密码的回答是**不传**：Broker 不给密码，上游就随机生成一个，上表里服务密码那一列就整个不存在了，Gateway 的 Ticket 是唯一的入口（上一轮审计之前镜像要求必传，那是 agent 的 `shell` 工具和 App 内置终端读到密码的一条路）。Relay 凭证没有这个办法——运行时要用它调模型——所以它必须短时有效、按沙箱签发。`_FILE` 方式的作用只是不让凭证出现在 `docker inspect` 里，对 agent 没有额外的保护。

**读到的 agent 能把 Relay 凭证带出沙箱**（实测）：默认的 `build` 智能体用 `read` 读工作区之外的文件不弹审批，读到的内容进了会话的消息，`GET /api/session/{id}/message` 就把它给了浏览器，会话导出（L1 的形状）里也有它。冒烟的 `every route` 和浏览器端到端的 `f5` 证明的是 **API 自己不交出凭证**，不是对话内容里不会有。这个 pin 没有对工具的输出做脱敏：做了也挡不住有意绕过的 agent（编码一下就过了），只能防误泄，所以没有做。因此 Relay 凭证的时限要短到泄露也不值得；往 COS 写 L1 的一方签发过这个值，导出时可以把它替换掉。

要彻底隔开，需要 Broker 让工具进程以不同的 uid 运行，或者让服务进程在加载凭证后对同用户进程不可读；都不在这个镜像的范围内。

**AGS 的管理进程是第三个身份。** `INNOSCALE_ENVD=on` 时 envd 以 root 运行（为什么只能是 root 见「怎么拉起」）：持有 AGS 访问令牌的一方能经它以 root 在沙箱里执行命令，上表里加粗的几处它都读得到。这不改变上面的结论——Relay 凭证仍然必须短时有效、按沙箱签发——但 AGS 访问令牌的保管和 49983 的可达范围是平台的责任：49983 只经 AGS 带令牌的入口访问，不映射到别处、不转发给浏览器。冒烟的 `ags` 项每次复核 envd 的环境变量里没有服务密码和 Relay 变量。

## 鉴权与 Gateway

- 运行时认两种凭证：Basic 密码（Broker 传了才有），和上文的 Runtime Ticket。都不带或都无效一律 `401`。
- 浏览器的请求经 Gateway 到达运行时的路径是 `/api/opencode/api/<路由>` 去掉 `/api/opencode`，详见 [protocol.md](./protocol.md) 第 2 节。那里还列了需要 WebSocket 升级的路由、运行时自己挡住的东西、建议不转发的路由和高权限路由。`tools/lib/gateway.mjs` 是 Gateway 这一段的参考实现（约 240 行，含演示页面）：收掉浏览器的 `cookie`，每请求签一张新 Ticket，SSE 原样透传。
- **路径怎么匹配**（[protocol.md](./protocol.md) 第 2 节）：运行时读路径比看上去宽松——以字面的 `/api/` 开头才算接口；之下每段百分号解码一次，连续的和末尾的 `/` 不计，并且不分大小写。实测 `/api/%63credential`、`/api//credential`、`/api/CREDENTIAL` 到了运行时都是 `/api/credential`，`POST /api/PAIR` 就是配对。拿原样匹配、只按拒绝名单拦的 Gateway 会被换个写法绕过。Gateway 应当先按同样的规则把路径规范化，再与声明的接口按原样、区分大小写地逐字比对：恰好是声明接口的才转发（转发规范化后的那个路径），其余一律不转发。声明的接口没有两个只差大小写，所以逐字比对放行的那一个就是运行时执行的那一个。mock Gateway 这么做，`smoke` 每次用这几种写法复核。
- Gateway 需要决定的事少了两类：provider 列表里有没有凭证、请求能不能指到工作区之外，运行时已经挡住（见「凭证边界」）。Gateway 仍要决定的是 [protocol.md](./protocol.md) 第 6 节后半的高权限路由（终端、`/api/shell`、改配置等）转不转。那一节把 pin 的全部 195 个接口分完：21 个关键路由、37 个不应转发、47 个转发前要控制面决定、90 个普通路由，每个接口只在一处。
- 官方 App 收到 `401` 会弹出它自己的「连接服务器」页面。登录态失效时 Gateway 应返回能让前端跳回登录页的响应，而不是把 `401` 原样透给 App（需求 E1）。
- **断线续订怎么做**（需求 §4.3 要 Gateway「支持 `after`/`cursor` 续订」，措辞与这个 pin 有出入）：`GET /api/event` 只有 `types` 一个参数，没有游标，重新订阅只是一个新的订阅。恢复靠各资源自己的接口——会话消息 `GET /api/session/{id}/message`（`cursor` 翻页）、会话日志 `log?after=`、后台 shell 的输出 `output?cursor=`、等待中的审批 `GET /api/session/{id}/permission`。Gateway 把这些接口照常放行、把每次重新订阅原样透传即可；官方 App 自己就是这样恢复的（`e2e` 的 `recover` 项）。控制面若在 Gateway 之上另有自己的事件通道，`after`/`cursor` 要由那条通道实现。
- **一条事件连接收到运行时的全部事件**：`types` 只按类型过滤，没有按会话或目录过滤的参数。Gateway 按浏览器的连接一一透传即可，不必为每个会话各开一条上游连接。

## 官方 App 怎么嵌（需求 §6.3.1）

前端放 `dist-app/v2.4.3/` 整个目录，路径前缀保持 `/opencode-app/v2.4.3/`（`_assets/`、`assets/` 都要能按这个前缀取到），`innoscale-app.json` 记着 `base`、`serverUrl` 和 `embed` 两个入口。

**默认：同页 DOM 挂载。** 页面里放一个容器，引入库和样式，调用 `mount()`：

```html
<link rel="stylesheet" href="/opencode-app/v2.4.3/embed/opencode-app.css" />
<div id="opencode-slot" style="height: 100vh"></div>
<script type="module">
  import { mount, version, pinId } from "/opencode-app/v2.4.3/embed/opencode-app.js";
  const app = await mount(document.getElementById("opencode-slot"), {
    serverUrl: "/api/opencode",        // Agent Gateway；App 会请求 <它>/api/<路由>
    basePath: "/sandbox/42",           // 可选：App 自己的路由挂在页面 URL 的这个前缀下
    onThemeApplied: (mode) => document.documentElement.dataset.theme = mode,
  });
  console.log(app.version, app.pinId);  // 和 /api/info 的 version 对照
</script>
```

- `mount()` 返回 `{ unmount, serverUrl, version, pinId, basePath }`。`unmount()` 把 App 从页面上摘掉。同一个容器只能挂一次。
- `basePath` 默认 `/`，App 接管页面 URL 的根（`/new-session`、`/server/<key>/session/<id>`）。页面自己有路由时传一个前缀，App 就在前缀之下导航，页面需要对这些路径也返回同一份 HTML。一个页面只能挂一个 App（前缀在加载时读一次）。
- App 的路由会写进 `history`：新建会话进 `/new-session?draftId=…`，发出第一条消息后进 `/server/<serverKey>/session/<id>`。刷新页面后重新 `mount()`，App 按当前 URL 回到同一个会话。
- **新建会话后立刻发送，可能提示「请选择智能体和模型」而没有发出（上游 v2.4.3 自己的一处竞态，第十三轮查明）。** 草稿页要向运行时问到这个位置的 provider、模型和智能体，才发得出第一条消息；在那之前按回车，App 先把提示扣住，等模型列表一到就重发——而这一刻草稿默认的智能体还没定下来，于是弹一条提示「请选择智能体和模型：发送提示前请先选择智能体和模型」，消息留在输入框里，没有发出。再按一次回车就发出去了，不丢字。本机实测（mock Gateway，全在本机）：点「新建会话」后约 0.2 秒内回车，5 次 5 次如此；端到端里「输入框一出现就输入并回车」，8 次里 5 次；等 provider、模型、智能体三个列表都到了再发（点下去约 0.3 秒后），14 次里 0 次。经真实的 Gateway 和沙箱网络时列表到得更晚，窗口也更长，粘贴一段提示词马上回车的人会碰到。这是上游 App 的行为（`packages/app/src/composer/submit.ts` 里扣住提示、`selection.ts` 里判定就绪的那两处），不是镜像或补丁引入的，这一轮没有改它——要改就是再加一个动 App 的补丁。`e2e` 的 `stream` 项现在等那三个列表到了再发。
- 页面上任何地方都**没有**服务密码。凭证是页面在 Gateway 那边的登录态（cookie），Gateway 负责换成 Ticket。
- 库是在上游 `src/entry.tsx` 的基础上去掉 service worker、PWA 路由持久化和 Sentry；源码在 `overlays/tree/packages/app/innoscale/`，构建配置 `vite.innoscale.config.ts`。它额外做了两件应用构建有而库构建没有的事：替换 `process.env.NODE_ENV`（TanStack Query 运行时要读），把 `import.meta.env.BASE_URL` 换成读 `mount()` 设的前缀。

**兜底：同源 iframe。** `<iframe src="/opencode-app/v2.4.3/">`。独立 App 构建时就指向 `/api/opencode`，不需要任何参数。

**审批。** App 的审批卡片有「拒绝 / 始终允许 / 允许一次」三个按钮，对应 API 的 `reject / always / once`，详见下一节。

`pin.mjs demo` 起的就是这样一套：mock Relay、带 Ticket 公钥的运行时、一个挂载了 App 的页面和一个代理 `/api/opencode` 的 mock Gateway，打印 URL 和一轮 curl 的命令后在浏览器里打开即可。`pin.mjs e2e` 用无头浏览器把下面「冒烟清单」里的浏览器项自动跑一遍。

## 审批与控制面的规则（需求 F7）

**默认行为是 OpenCode 官方的。** 需求要求的是：需要审批的操作在官方 App 里弹卡片，用户用「允许一次 / 始终允许 / 拒绝」回答，控制面仍可强制 deny；并没有要求每条命令都问。所以镜像不替用户做决定：

| 谁 | 怎么定 | 效果 |
|---|---|---|
| OpenCode 自带 | 默认的 `build` 智能体对 `shell`、`read`、`write`、`edit`、`glob`、`grep`、`webfetch` 都不弹审批；`websearch` 也不弹审批，只是第一次用先弹一个同意用的表单（实测，这是上游的选择）；没有被任何规则覆盖的操作默认是「问」（上游 `permission/policy.ts`） | 用户什么都不设时，文件工具、命令和联网抓取直接执行 |
| 建会话的一方（Gateway） | `POST /api/session` 的 `permissions`，如 `[{ action: "shell", resource: "*", effect: "ask" }]` | 这个会话的每条 shell 命令先弹卡片 |
| 控制面给沙箱的默认 | 环境变量 `INNOSCALE_PERMISSIONS` | 这个沙箱所有会话的起始规则；排在智能体自己的规则之后、会话自己的规则之前，会话的规则排在后面，可以覆盖（第十四轮实测生效：规则允许的命令不问就跑，别的命令照常问） |
| 控制面的强制拒绝 | 环境变量 `INNOSCALE_POLICIES` | 在以上所有规则和已保存的审批**之后**判定，谁也解除不了 |

判定顺序（上游 `packages/core/src/permission.ts`）：智能体的规则 → 会话的规则（后匹配的赢）→ 已保存的「始终允许」只用来把「问」变成「允许」→ 最后 `policies` 里的 deny 一律改判为拒绝，工具收到的错误是 `Blocked by configuration policy`。

**「始终允许」按项目保存进 L2**，匹配的是命令的**第一个词**（对 `echo innoscale-smoke` 保存的规则是 `echo *`，实测），所以同一工作区的其他会话、以及从 checkpoint 恢复之后都不再问同类的命令。

**强制 deny 的写法**：`{"action":"tool.use","resource":"<工具名>:<匹配>"}`，匹配对 `"<工具名>:<命令或资源>"` 做 `*` 通配。例：禁止删库 `shell:rm -rf *`，禁止联网抓取 `webfetch:*`、`websearch:*`。它不是按路由限制——一张 Ticket 能访问同沙箱的任意会话，会话级访问控制仍是 Gateway 的事。

**要不可更改的强制 deny。** `INNOSCALE_POLICIES` 写在哪份文档里，取决于 Broker 怎么启动（表见「只启用 Relay 这一个 provider」）。以 root 启动（镜像的默认）且 Broker 没挂自己的文档时，它写在属于 root 的 `/etc/opencode/opencode.json` 里，agent 解除不了（第十三轮实测：agent 把自己的配置里的策略清空之后，被拒绝的命令照样被拒绝、没有弹审批）。另外两种情形下它只落在运行时自己的 `config/opencode/opencode.json`（0600）里，agent 的 `shell` 和服务是同一个用户（uid 1000），agent 能改这个文件、服务几秒后重新加载：以 `--user 1000:1000` 启动（容器里没有 root），或者 Broker 在 `/etc/opencode` 挂了自己的文档（入口脚本的那份这时不带 Broker 经环境变量传的策略，免得压过挂载文档里的）。这两种情形下，真正挡住 agent 的是把规则写进只读挂载的策略文档：

```bash
docker run … -v /path/policy.json:/etc/opencode/opencode.json:ro innoscale-opencode-runtime:v2.4.3
# policy.json：{"policies":[{"action":"tool.use","resource":"webfetch:*","effect":"deny"}]}
```

`/etc/opencode` 是上游的「系统配置目录」（`packages/core/src/config/discovery.ts`），其中的 `policies` 按上游的加载顺序排在最前，所有其他文档之后；目录属于 root，uid 1000 既不能改文件也不能新建这个目录。Docker 会在挂载时自动创建它。两种方式都满足 F7 的字面要求；区别在于前者能被 agent 自己绕过，后者不能。

冒烟里的四个 `policy` 项就是这几条：沙箱经 `INNOSCALE_POLICIES` 设了 `shell:printf*` 的 deny，默认不询问的 `build` 智能体发出 `printf …` 时没有弹审批、命令没有执行；沙箱自己的规则允许 `webfetch:*`，而 Broker 挂载的文档禁止它，结果是禁止（`Blocked by configuration policy`）；`websearch` 不需要任何凭证、默认也不询问，挂载的文档说 deny，调用在它问用户的表单弹出之前就被拦下；`INNOSCALE_PERMISSIONS` 是每个会话的起始规则——什么都不设时默认的 `build` 智能体跑 `echo`、`printf` 都不问，设了 `shell * ask` 再 `shell "echo *" allow` 之后 `echo` 开头的不问就跑、`printf` 问了一次（第十四轮加的：这个变量此前只验证过启动时收下）。浏览器端到端则走完卡片的三种回答。

## 冒烟清单（需求 §8.3）

每次升 pin 都要跑；镜像冒烟 `smoke` 91 项（不传密码时 90 项：有一项要 Broker 传的密码；凭证经 `-e` 传时再少一项，是带回车的公钥文件那一项；加 `--no-egress` 时换一项：多 `network`，少要发布端口的「PORT、监听地址、CORS」那一项，数目不变）、浏览器端到端 `e2e` 16 项（加 `--no-egress` 是 17 项），报告分别在 `.build/smoke/` 和 `.build/e2e/`。会话流程全部经 mock Gateway（模拟沙箱 + Relay + Gateway），浏览器端用无头 Chrome 驱动真实 App。冒烟的工作区是一个 git 仓库，和 Broker 的检出一样。

| §8.3 | 验证方式 |
|---|---|
| 1 构建镜像与官方 App | `build-image --with-app`；离线再构建一次，可执行文件和 App 的内容哈希都一致。冒烟里镜像和 App 各有一项 `build`，核对它们确实是这个 pin 当前补丁系列的构建 |
| 2 mock 沙箱 + Relay + Gateway | `smoke`：`gateway` 两项（全部请求经 Gateway 带 Ticket，无一被拒；换写法的路径——百分号编码、重复斜杠、不分大小写——不被转发，没声明的路径也不转发） |
| 3 官方 App 经 Gateway 完成一轮流式回复 | `e2e`：`stream` 项，页面文字分二十多个长度逐步增长 |
| 4 读文件与 shell | `smoke`：`tool`（read 读到文件内容）、`tools`（`write`、`edit`、`glob`、`grep` 依次执行：磁盘上的文件是改过的内容，glob 和 grep 的结果回到了模型）、`tools`（`question` 经表单路由提问并收到回答，答案回到模型）、`permission`（shell 真的写了标记文件） |
| 5 打断后状态收敛 | `smoke`：`interrupt` 两项（打断后不再有文字到达，新提示照常完成）；`e2e`：停止按钮 |
| 断线后的恢复（需求 §4.3 的续订，见「鉴权与 Gateway」） | `e2e`：`recover` 项。刷新页面后 App 重新读会话的消息（读到的内容里较早的几轮都在），最后一条回复回到页面上，事件流重新订阅，新提示照常流式到达。运行时的事件流没有游标，恢复靠的就是这几条带游标的资源接口 |
| 6 权限 ask / reply | `smoke`：once / reject / always；`e2e`：卡片三键 + 「始终允许」后不再问 |
| 7 L1 与 checkpoint 非空 | `smoke`：`export`（4 条消息 2 个分片）、`checkpoint`（15 个会话 69 条消息 31 个分片 1 条已保存审批）、重启后 `restore` 两项 |
| 8 构建物不依赖已删除的 `plugins/` | `verify`：扫描 overlays 和补丁，不引用 `innoscale-cli`、`plugins/` 或树外路径；构建上下文只有暂存树 |
| 强制 deny（F7） | `smoke`：`policy` 四项（沙箱自己设的 deny；Broker 挂载的文档压过沙箱自己的规则；挂载文档里的 deny 在表单弹出之前拦下不需要凭证的 `websearch`；`INNOSCALE_PERMISSIONS` 的起始规则生效） |
| App 与镜像同一 pin（I3） | `smoke`：两个 `build` 项。镜像标签里的上游 commit 和补丁系列等于 pin 记录；App 清单（`innoscale-app.json`）里的也是，并且 pin 和版本等于运行时的 `/api/info`。补丁系列比对是后加的：同一个 pin 下补丁可以变，之前只比 pin 和版本，结果一份补丁系列落后的 App 通过了冒烟；现在拿旧 App 或旧标签的镜像去跑，各自只挂这一项。`e2e`：`mount`（App 清单的补丁系列 = pin 记录；App 报的版本 = 运行时版本） |
| Ticket（§6.4 第 2 条） | `smoke`：八项（有效、换不到配对码、过期、签得太久——三十分钟通过，一小时零一分钟、一天、三十天都被拒、错钥匙、错沙箱、缺 claim / 换算法 / 未签名、只用 Ticket 跑完一会话）；`auth`（不传密码时任何密码都是 401；传了则只有它通过）。验票的单元测试见「围栏之外的会话」一行 |
| 无密码墙（E1） | `e2e`：`e1` 两项（流程开始前和结束后，页面都没有「连接服务器 / 配对」界面） |
| 浏览器拿不到凭证（F5、§2.3） | `smoke`：`listings` 两项、`perimeter` 三项、`paths`、`attachments`、`model`、`address` 两项、`debug`、`every route`（758 次请求 0 泄露，也没有运行时自己的地址）、`secrets`、`relay`、`log`；`e2e`：`f5`（浏览器发出的 1,190 个请求全部指向 Gateway 的源，收到的 215 个 API 应答里没有运行时自己的地址和 Relay 凭证，也没有服务密码存在） |
| 围栏之外的会话 | 构建镜像时运行补丁自带的 `packages/server/test/perimeter.test.ts`：pin 的 API 里 50 条带会话 ID 的路由，对一个保存在围栏外的会话都答 404，对工作区里的会话照常；会话列表、项目列表里没有它，也不能以它为父建子会话。同一处还跑 `auth.test.ts`，验票的每一种拒绝，和 `packages/core/test/session-stats.test.ts`（统计只算给定目录里的会话）。冒烟的 `perimeter`（围栏外会话的那一项）先让一个不带围栏的运行时把一个会话和一条自动化存进数据目录，再在带围栏的运行时上复核：路径里、artifacts 的查询串里、自动化的请求体里指名它都是 404，存过的自动化列不出、管不了，不带会话也不带目录的自动化请求 400，统计只算围栏之内（补丁 0010） |
| App 的 worktree 流程 | `smoke`：`worktree`（App 在数据目录下建的 worktree 里能跑完一轮提示，之后删得掉；把父目录指到外面被拒，经工作区里的符号链接指到外面也被拒） |
| 启动校验与用户 | `smoke`：`startup` 二十八项（不传密码时二十七项）。十五项是被拒绝的情形，都是退出码 64、日志指出原因——否则服务会对所有请求回 500，起一个谁都连不上的服务，或者起来、健康、却干不了活：不是 Ed25519 的 Ticket 公钥（base64url 的，和别的算法的 PEM）在启动时被拒绝；密码和公钥都没给；工作区对 uid 1000 不可写（用「属于 root、里面放了文件」的卷实测，卷原样不动），设了 `INNOSCALE_WORKSPACE_READ_ONLY=1` 时这样的工作区放行；空的 root 属工作区以 `--user 1000:1000` 启动时被拒绝（没有 root 能把它交给运行用户）；以 root 启动而 root 没有设置所属组的能力时（`--cap-drop=ALL`）被拒绝并写明改用 `--user 1000:1000`；上限不是正整数；Relay 凭证是空的或只有空白；`_FILE` 指向的文件读不到；启动命令后面附加了参数；Relay 地址不带 `http://` 或 `https://`；规则不是 `{ action, resource, effect }` 的数组；规则的三个字段不都是字符串，或 `effect` 不是 `allow` / `ask` / `deny` 之一（第十四轮加的：上游把这种规则悄悄丢掉，控制面以为设上了；`INNOSCALE_POLICIES` 里 action 是数字、effect 不在三值之内，`INNOSCALE_PERMISSIONS` 里 effect 是 null，三种各试一次）；以 `--user 1000:1000` 启动、数据目录下面又挂了卷（挂载点上面的目录是容器运行时建的、属于 root，没有 root 能交出去）——这一种在第十三轮之前不是拒绝，而是打印完「listening on …」那一行就以一段堆栈退出。十三项是被采用的情形：Broker 说的模型上限原样出现在服务提供的模型里和启动日志里；按镜像默认（root）启动的容器里服务和除 `tini` 外的每个进程都是 uid 1000，启动那一行写明「只启用 Relay」写在属于 root 的文档里；按 `--user 1000:1000` 启动的容器里没有任何 root 进程，那一行写明它只在运行时自己的配置里；以 `--workdir /` 启动时服务仍在 `/workspace` 里运行，不带目录的请求和新建的会话都落在 `/workspace`；以 root 启动、工作区处是空的 root 属目录时，目录被交给 uid 1000；数据目录处是空的 root 属卷时同样，数据目录在工作区里面时两个都交；`PORT`、`INNOSCALE_HOSTNAME`、`INNOSCALE_CORS_ORIGINS` 照 Broker 给的生效（另一个端口、`[::]`、两个来源各得 `Access-Control-Allow-Origin`、别的来源没有）；git 身份照 Broker 给的；只读工作区（`INNOSCALE_WORKSPACE_READ_ONLY=1`）照常起来；Ticket 公钥是带回车的 PEM 文件时，用它签的票照常被接受；密码文件带回车时服务和镜像的健康检查都认它（第十四轮之前健康检查保留回车，容器一直 `unhealthy`）；从环境里传进入口脚本交接给自己第二遍运行的三个内部变量，启动那一行说的不变（以 root 和 `--user 1000:1000` 各一次）。拿第十二轮的镜像跑这套冒烟（当时 `startup` 是二十四项）挂十项：两行的启动日志里没有「只启用 Relay」写在哪的那一段；以 uid 1000 启动而数据目录下挂了卷（旧镜像是打印完那一行就以一段堆栈退出）；空的 Relay 凭证的措辞；读不到的凭证文件、附加的参数、不带协议的 Relay 地址（旧镜像这三种都照常启动）；数据目录在工作区里面；PORT 和 CORS；只读工作区配克隆（见「状态」里的反例） |
| 腾讯云 AGS（交付） | `smoke`：`ags` 两项。不传 `INNOSCALE_ENVD` 时 49983 上没有任何应答，启动日志说 `envd off`。传 `INNOSCALE_ENVD=on` 时：envd 在服务就绪后才出现，是 root，`GET /health` 答 204；它刚起来、还没执行过命令时读它的环境变量，没有 `OPENCODE_SERVER_PASSWORD*`、`INNOSCALE_RELAY_*`（读出 14 个变量）；按 SDK 的方式经它起一条命令，在平台初始化之前以 root 运行；做了平台初始化时做的事（`POST /init`，带访问令牌、把默认用户设成 `opencode`）之后，不带令牌的命令被拒（401）、`/health` 仍答 204、带令牌的命令以 uid 1000 运行。两个反例：第九轮的镜像（envd 以 `opencode` 运行）上这一项失败（起不了命令）；修正之前的入口脚本上这一项也失败（envd 的环境变量里有 `INNOSCALE_RELAY_*`：原来那一行 `unset` 用通配符写变量名，bash 5.2 不报错也不生效，是第十二轮复查时读它的环境变量才发现的）。顺带实测到 envd 的一个行为：它以默认用户执行过一条命令之后，环境变量连 root 也读不了（要 `CAP_SYS_PTRACE`），所以这一项在初始化之前读。AGS 实机上的事见 [delivery.md](./delivery.md) 第 4 节 |
| 只提供 Relay 的模型（§2.3：模型请求必须打 Relay） | `smoke`：`models` 三项（问运行时有哪些模型，等列表稳定后只有 `innoscale/<模型>` 一个，上限是 200000 / 32000；硬选别的 provider 的模型开会话，回合以 `provider.no-route` 失败，Relay 什么也没收到；从服务启动前起连续地读 `/api/model`，再到一个从未被问过的目录第一次被问到，每一份列表里都没有 OpenCode 自带的模型——第十四轮加的，拿这一处修复之前的镜像跑，它报 `opencode (11 model(s))`）。拿第八轮修复之前的镜像跑，第一项报「also offered: opencode/seaglass-alpha-free, …」共 11 个。`e2e`：`models` 项（官方 App 自己拉取的模型列表里都只有 Relay 的模型） |
| 运行时自己的配置 agent 改得动（第十三轮查出） | `smoke`：`config` 七项。**（一）**以 root 启动时入口脚本在 `/etc/opencode` 留一份属于 root 的文档（`root:opencode`，0640），上游读在运行时自己的配置之后，uid 1000 改不了、删不了、挪不走。**（二）**agent 把自己的配置改成另一个 provider、Relay 指到别处、策略清空，服务读到改写之后的文档（证据：改写时顺手定义的一个 agent 出现在 agent 列表里），模型列表里仍然只有 Relay 的，新一轮对话照常打到 Relay。**（三）**不挂 Broker 文档时 `INNOSCALE_POLICIES` 传的规则写在入口脚本那份里：同样被改写、同样被读到之后，被控制面拒绝的命令照样被拒绝，什么都没问。**（四）**挂了 Broker 文档时它在 `/etc/opencode/opencode.json`，入口脚本的在 `opencode.jsonc`，压过一份「全部放开」的 Broker 文档；Broker 的文档挂在 `opencode.jsonc` 时反过来它压过入口脚本的，启动时打一条警告、启动那一行写明，这是控制面自己的决定。**（五）**工作区里的项目配置（agent、MCP、skill、command）不加载：四样种进工作区，四个列表里都没有；作为对照，绕过入口脚本用同一个工作区起服务，四样都在列表里（否则「没有」说明不了什么）；对照那一边等到四样都列出来为止，并记下用了多久（服务开始应答后约一秒才装载项目配置），入口脚本这一边等模型列表稳定之后再等至少三秒（对照所花时间的两倍）才读——读得太早，任何镜像上四个列表都是空的（第十四轮修的）。**（六）**Broker 把自己的文档挂在一个读写挂载的目录里（`/etc/opencode/opencode.json`，挂的是 `/etc/opencode` 这个目录）：Broker 的文档一个字节都没变、里面的强制拒绝照样生效，入口脚本的写进同一目录的 `opencode.jsonc`，里面没有 Relay 的凭证（第十四轮之前入口脚本把 Broker 的文档整个替换了：Broker 的策略没了，Relay 的凭证还写进了 Broker 的目录）。**（七）**Broker 的文档挂在两个名字上：没有入口脚本的，启动那一行把两个名字都写上、说后一个压过一切，另有一条关于 `.jsonc` 的警告（第十四轮之前那一行只写 `/etc/opencode`）。第二、三项各在一个专门的容器里跑，数据目录挂在 Docker 自己的卷上：数据目录从宿主机挂进来时（Windows 上的 Docker Desktop），服务的文件监听根本看不到配置被改写——七种改法（改名覆盖、原地写、复制覆盖、删了再改名进来等）实测都看不到——服务读到的还是旧文档，这两项于是「通过」得毫无内容，第十二轮的镜像也是这么通过的。卷上实测：改写后一秒之内服务就读到，新镜像模型仍只有 Relay 的，旧镜像 11 个免密钥模型立刻回来。第五项在第十二轮之前种的是 `mcpServers`，这个 pin 的上游读的键是 `mcp`，MCP 那一半一直什么都没证明；现在种 `mcp`，并加了上面那个对照。拿第十二轮的镜像跑，前五项里挂四项（没有属于 root 的文档，也没有那句说明；改写被读到之后 `opencode/seaglass-alpha-free` 等 11 个模型回来了；没有入口脚本的文档；没有那句警告），第五项过（项目配置那时也不加载）；拿第十三轮的镜像跑，七项里挂两项（第六、第七项）。另见「只读的工作区」和「挂载与数据」，冒烟的 `startup` 项用命名卷复核了那两种排布 |
| 只读工作区配可写克隆（第十三轮量清） | `smoke`：`startup`（只读工作区那一项，两个容器）。只读检出里的会话照常对话、worktree 答 400；克隆先被解析时 `POST /api/worktree` 只带 `projectID` 就从克隆检出，worktree 里跑完一轮提示、uid 1000 写得进去；只读检出先被解析时只带 `projectID` 照样 400，带 `from` 指明克隆就检出。挂载点上面属于 root 的目录由入口脚本交给 uid 1000（第十二轮的镜像在这种排布下服务起来就退出） |
| 沙箱里的 git | `smoke`：`git` 项（在沙箱里 `git init` 再 `git commit` 成功，作者是镜像设的默认身份 `InnoScale Sandbox <sandbox@innoscale.invalid>`）；`worktree` 项（入口脚本让 git 信任挂进来的检出之后，App 的 worktree 流程可用） |
| 镜像只需要 Relay（交付） | `smoke --no-egress`：`network` 项。沙箱容器只挂在一个标了 internal 的 Docker 网络上，经同一镜像起的中转容器访问 Relay；整套流程照常跑完，再从沙箱内部实测 `1.1.1.1`、`223.5.5.5`、`example.com` 和宿主机自己的 Relay 端口都到不了。`e2e --no-egress` 对官方 App 做同样的事 |
| 热 prompt 受理 ≤ 500ms（§8.2） | `smoke`：`prompt`（实测 25–34 ms，经 mock Gateway 到本机容器；本机可执行文件 10 ms）；运行时就绪 0.8–1.5 s（`health`） |
| 首 token 基线（§8.2） | 本机用 mock Relay 实测（镜像）：冷启动后第一条提示受理约 0.95 s、首 token 约 2.2 s（含 provider 初始化）；热会话受理 27–39 ms，`session.execution.started` 在受理后 0.10–0.13 s，首 token 0.26–0.44 s；`read` 的结果回到模型约 0.65–0.72 s，`shell`（允许之后）约 1.8–2.1 s。这些是运行时自身的开销；真实的首 token 主要取决于 Relay 后面的模型，与改造前（AI SDK 直连）的差异要在联调时量 |

**事件名的出入**：需求文档写的是 `message.part.*`、`session.status`、`permission.*`，v2.4.3 实际发出的是 `session.text.delta`、`session.tool.*`、`session.execution.*`、`permission.asked` / `permission.replied`，完整列表见 [protocol.md](./protocol.md)（由冒烟报告生成）。

## 镜像里有什么

Ubuntu 24.04 + `ca-certificates curl git jq ripgrep tini unzip python3`，加上 `opencode` 二进制（276MB，内嵌官方 App）和 `/usr/bin/envd`（腾讯云 AGS 的管理进程，v0.5.14，从腾讯文档指定的镜像 `ccr.ccs.tencentyun.com/ags-image/envd@sha256:339efc1a…` 里原样拷出，按摘要固定；构建参数 `ENVD_IMAGE` 指向它，离线包里带着这个镜像）。`ripgrep` 是内置 `grep` 工具的依赖；`jq` 供入口脚本渲染配置；`python3` 为常见的研究类任务预留。改包列表：`build-image --build-arg RUNTIME_APT_PACKAGES=...`。

运行账号 `opencode`（uid/gid 1000，无附加组）由基础镜像自带的 uid 1000 账号（`ubuntu`，原本在 `sudo` 组）改名而来。镜像以 root 启动（Dockerfile 末尾 `USER root`），入口脚本用 `setpriv` 把自己换成这个账号再执行（见「怎么拉起」里的「用户」）。

默认的 `build` 智能体拿到的内置工具是这 12 个（实测，就是模型请求里 `tools` 的内容）：`read`、`write`、`edit`、`glob`、`grep`、`shell`、`webfetch`、`websearch`、`question`、`skill`、`subagent`、`execute`。审批规则里的 `action` 用这些名字。它们在镜像里逐个试过：

| 工具 | 在镜像里（实测） |
|---|---|
| `read`、`write`、`edit`、`glob`、`grep` | 跑通，默认不弹审批。冒烟的 `tool`、`tools` 两项每次复核 |
| `shell` | 跑通；默认不弹审批，规则设了 `ask` 才弹（冒烟的 `permission` 项） |
| `question` | 跑通：工具以一个表单提问（`GET /api/session/{id}/form`，字段的键是 `q0`、`q1`…），应答走 `POST /api/session/{id}/form/{formID}/reply`，请求体 `{"answer":{"q0":"<选项>"}}`，答 `204`，事件流里有 `form.replied`，答案随即回到模型。官方 App 把它画成提问卡。冒烟里 `tools: question` 一项每次复核 |
| `subagent` | 跑通：在后台起一个子会话，结果以一条后台消息回到父会话 |
| `execute` | 跑通：参数是 `code`，在运行时自带的脚本执行环境里跑，输出回到模型 |
| `skill` | 没有 skill 可加载时答 `Unable to load skill <id>`。skill 只能来自挂载的 `/etc/opencode/opencode.json` 或全局配置，因为工作区自己的配置层默认关着（见下） |
| `webfetch` | 沙箱能出网就能抓（实测抓到了 example.com）；默认不弹审批 |
| `websearch` | **不需要任何凭证**：第一次用先弹一个表单问用户（允许 / 换 provider / 关闭网页搜索），允许后经 OpenCode 自己的搜索网关出网（Exa、Firecrawl、Parallel、Tavily、TinyFish 之一），实测拿到了搜索结果 |
| `todowrite` | 上游有这个工具，但默认的 `build` 智能体拿不到（调用它答 `No tool named "todowrite"`） |

`webfetch` 和 `websearch` 是不经模型、也不经 Relay 的出网通道：模型把 URL 或查询词交给工具，运行时自己发请求，默认不弹审批。镜像不替平台决定要不要允许，和审批的默认一样沿用官方行为。要禁止，用控制面的强制 deny——`INNOSCALE_POLICIES` 或挂载的策略文档里写 `{"action":"tool.use","resource":"websearch:*","effect":"deny"}`，`webfetch` 同理——或者由 Broker 的网络策略挡掉。实测挂在文档里的 `websearch:*` deny 会在表单弹出之前就拦下调用了（冒烟的第三个 `policy` 项）。这两个工具能出网的前提是沙箱本身能出网；本机的 Docker 能，生产上由 Broker 的网络决定。

入口脚本默认加固：`OPENCODE_CONFIG_PROJECT_DISABLE=1`、不联网刷新模型目录、关闭分享、只启用 `innoscale` 这一个 provider、免密钥模型不进模型目录（`OPENCODE_DISABLE_FREE_MODELS=1`，第十四轮加的）。前三个各有对应的环境变量可以显式改回，第五个也有，但别改回（见「只启用 Relay 这一个 provider」）；「只启用 Relay」这条限制 `INNOSCALE_POLICIES` 改不了（它排在那两条之前），以 root 启动时这两条还在一份属于 root 的文档里，agent 改自己的配置也解除不了；只有 Broker 挂载在 `/etc/opencode` 的文档在它之上（挂在 `opencode.jsonc` 时压得住，挂在 `opencode.json` 时压不住）——那是控制面自己的决定。默认如此是因为需求 §2.3：模型请求必须打控制面 Relay。

**第一个开关关掉的是整个「工作区自己的配置层」，不只是工作区里的 `opencode.json`**（实测，上游的一个开关管全部）。关掉的有：

- 工作区里的 `opencode.json` / `opencode.jsonc`：工作区否则可以自行添加 provider、把模型请求指到 Relay 之外，或放宽审批（实测：默认不读，打开开关后读到）；
- `AGENTS.md` 这类项目指令：不进模型的上下文（实测两种情形）；
- `.opencode/` 下的 command、agent、skill 和插件，以及 `.claude/`、`.agents/`：按上游的发现逻辑，关掉开关时它根本不遍历工作区的目录（`packages/core/src/config/discovery.ts`），所以一概不加载。其中插件代码在服务进程里运行，不受审批规则约束。

这是有意的安全默认：工作区的内容用户和 agent 都能改。代价是用户放在仓库里的 `AGENTS.md` 和 `.opencode/` 在沙箱里不生效。需要项目指令时，控制面可以在挂到 `/etc/opencode/opencode.json` 的文档里写 `"instructions": ["/workspace/AGENTS.md"]`（实测生效）；skill、MCP、agent 同样只能来自这份文档或全局配置。Broker 也可以设 `OPENCODE_CONFIG_PROJECT_DISABLE=0` 把它整个打开（实测此时工作区的 `opencode.json` 被读取、`AGENTS.md` 进了上下文），代价是上面列的都能被工作区自己改。**要不要默认打开工作区指令，是产品层面的决定**，需要前端和控制面确认。
