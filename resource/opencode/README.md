# OpenCode Runtime（`resource/opencode`）

把上游 OpenCode 的**某一个固定版本（pin）**放进仓库，从这份源码构建两样东西，并保证二者出自同一份源码：

| 产物 | 用途 | 位置 |
|---|---|---|
| `innoscale-opencode-runtime:<pinId>` | 沙箱里跑的服务进程（需求文档 §4.2 的 Runtime） | Docker 镜像 |
| `dist-app/<pinId>/` | 前端嵌入用的官方 App：根目录是独立页（iframe 兜底），`embed/` 是同一个 App 的库构建（默认的同页 DOM 挂载，需求 §6.3.1） | 构建输出，不入库 |

当前 pin 见 [`pins/active.json`](./pins/active.json)。协议、路由和事件名见各 pin 的 `protocol.md`。
镜像的接口（端口、环境变量、挂载）见各 pin 的 `README.md`，例如 [`pins/v2.4.3/README.md`](./pins/v2.4.3/README.md)。

**边界**：这里只管源码寄存、补丁、镜像、App 构建物和它们之间的一致性。不调云 API 起实例，不写 Gateway，不写前端页面。`apps/*` 和 `src/**` **禁止** `import` `upstream/` 下的任何源码；要对接，走 HTTP 协议。这一条有自动检查：根目录 `eslint.config.mjs` 对 `src/**`、`apps/**`、`scripts/**` 设了一条 `no-restricted-syntax` 规则，静态导入、动态 `import()`、`require()`、再导出、类型位置的 `import("…")` 一律报错，`npm run lint` 随之失败。

## 目录

```text
resource/opencode/
  README.md                 本文件
  pins/active.json          当前 pin：版本、上游 commit、镜像 tag、补丁系列
  pins/history.jsonl        追加日志：vendor、apply、build、smoke、activate
  pins/<pinId>/README.md    该 pin 的镜像合同（给 Broker 和控制面看）
  pins/<pinId>/protocol.md  该 pin 的 HTTP 路由、SSE 事件名和实测样例（生成物）
  upstream/<pinId>/         上游完整源码，原样不动，不要手改
  patches/<pinId>/          对上游的修改，按序重放的 patch 文件 + series.json
  overlays/image/           InnoScale 自己的文件：Dockerfile、entrypoint.sh、healthcheck.sh
  overlays/tree/            叠到上游目录里的文件：packages/app/innoscale/（官方 App 的库构建入口）、vite.innoscale.config.ts
  tools/                    本目录的全部工具，Node 24，零依赖
  dist-app/<pinId>/         官方 App 构建物（不入库）：根目录是独立 App，embed/ 是同一个 App 的库构建
  dist-image/               打包好的镜像（不入库）：`docker save` 的 tar.gz、它的 .sha256 和一份 .json 清单
  .build/<pinId>/          构建用的 staging 树和补丁工作区（不入库）
  .build/demo/              `demo` 的工作区和 L2 数据目录，跨次保留（不入库）
  .build/smoke/ .build/e2e/ 冒烟和浏览器端到端的报告（不入库）
  .build/offline/<pinId>/   `prefetch` 默认写出的离线包（不入库；通常用 --out 放到仓库外）
```

## 命令

全部通过一个入口：`node resource/opencode/tools/pin.mjs <command>`。不带参数会打印用法。除 `vendor` 外，不带 `--pin` 时作用于 `active.json` 里的 pin。

| 命令 | 做什么 |
|---|---|
| `status` | 列出所有 pin，标出当前 pin |
| `vendor --tag <tag>` | 把上游 tag 挂进 `upstream/<tag>/`（已有同名 pin 会拒绝） |
| `verify [--patches]` | 校验索引和工作区仍是记录的那棵上游树，并确认 overlays 和补丁没有引用 `resource/opencode` 之外的东西（需求 §8.3 第 8 条）；加 `--patches` 会在临时导出上重放补丁 |
| `apply` | 生成 staging 树：上游 + overlays + 补丁 |
| `patch-init` / `patch-save` | 建「补丁工作区」/ 把其中的提交导出成 `patches/<pinId>/*.patch` |
| `patch-rebase --from <id>` | 把另一个 pin 的补丁重放到当前 pin（升 pin 用） |
| `build-app` | 在本机构建官方 App 到 `dist-app/<pinId>/`。只用于本机调试；交付的 App 从镜像的构建里导出（见 `build-image --with-app`） |
| `build-cli` | 在本机构建 CLI 可执行文件，用于本机冒烟 |
| `build-image` | 用 Docker 构建 `innoscale-opencode-runtime:<pinId>`；加 `--with-app` 同时导出同一次构建的官方 App；加 `--offline <dir>` 用 `prefetch` 存下的包在无网络下构建 |
| `prefetch --out <dir>` | 存下无网络构建所需的全部东西（需求 F2）：builder、runtime-base 和 envd 三个镜像打成一个 tar，外加记着在线构建可执行文件哈希的 manifest。在有网的机器上跑 |
| `pack-app` | 把 `dist-app/<pinId>/` 打成 tar.gz 并生成 `.sha256` |
| `pack-image` | 把构建好的镜像存成 tar.gz（`docker save` 的输出），生成 `.sha256` 和一份清单（镜像 ID、配置摘要、平台、上游 commit、补丁系列、可执行文件哈希、envd 的版本和来源）。这是交给沙箱同学的文件；存的时候逐个数据块核对哈希，传输中坏了的文件加载不进去。腾讯云 AGS 只从镜像仓库拉镜像：v2.4.3 已经推到团队账号的个人版镜像仓库，地址和推送方法在各 pin 的 `delivery.md` 第 4 节 |
| `smoke --binary <path>` 或 `--image <image>` | 对着 mock Relay 跑一整轮，会话流程全部经 mock Gateway：流式回复、读文件、写改查四个文件工具（`write`、`edit`、`glob`、`grep`，以磁盘上的结果和回到模型的内容为证）、`question` 经表单路由向用户提问并收到回答、shell 审批（允许一次 / 始终允许 / 拒绝）、打断及其收敛、模型调用被 Relay 拒绝时回合以失败收场而它报告的内容里没有凭证、控制面的强制 deny（沙箱自己设的；Broker 挂载的文档压过沙箱规则；挂载文档里的 deny 在表单弹出之前拦下不需要凭证的 `websearch`）、Runtime Ticket（八项，含一张 Ticket 换不到配对码、签得太久的票被拒）、会话导出、镜像与 App 都是 pin 当前补丁系列的构建（App 与运行时同一 pin、版本）；再用 Ticket 把这个 pin 的全部 API 问一遍，任何应答都不能带 Relay 凭证、服务密码或运行时自己的地址；请求不能指到工作区之外，不管是请求目录、`fs/list` 和 `fs/write` 的 `path`、提示词附带的文件、新 worktree 的名字、项目的规范目录，还是以围栏外的会话为对象的路由（`tools/lib/disclosure.mjs`）；运行时的日志里也不能有凭证和自己编的服务密码，整条事件流里也不能有凭证。mock Gateway 按 `protocol.md` 的规则只转发声明过的接口：不该转发的答 403，别的没声明的路径答 404，换写法的路径先按运行时的读法规范化再匹配，所以流程走通就说明会话流程不依赖它们。再问运行时「有哪些模型」：只有 Relay 的那一个，带着写明的上下文和输出上限——OpenCode 自带一批 provider，其中一批模型不需要任何密钥、从公网提供，上游不加处理时会一起列给客户端，入口脚本用两条策略把它们关掉（见「设计上的几个决定」）。镜像还检查 Docker 健康检查、启动校验（缺变量、不是 Ed25519 的公钥、工作区不可写——有意只读时 `INNOSCALE_WORKSPACE_READ_ONLY=1` 放行；以 uid 1000 启动时空的 root 属工作区同样被拒；模型上限不是正整数；以 root 启动而没有设置所属组的能力；规则的形状不对——三个字段不都是字符串，或 `effect` 不是 `allow` / `ask` / `deny`，上游会悄悄丢掉这种规则，所以启动时就拒绝）、服务以哪个用户运行（按镜像默认以 root 启动时服务和除 `tini` 外的每个进程都是 uid 1000；按 `--user 1000:1000` 启动时容器里没有 root）、服务在哪个目录里启动（以 `--workdir /` 启动时仍在 `/workspace` 里，不带目录的请求和新建的会话都落在工作区）、以 root 启动时空的 root 属工作区被交给 uid 1000、Broker 说的模型上限原样出现在服务里和启动日志里、沙箱里 `git commit` 能成，以及腾讯云 AGS 的管理进程（不传 `INNOSCALE_ENVD` 时 49983 上没有应答；传了时它在服务就绪后以 root 出现、`/health` 答 204、SDK 式的命令能跑、平台初始化之后以 `opencode` 的身份跑、它的环境里没有服务密码和 Relay 变量）。之后停掉运行时，读 L2 数据库，再在同一数据目录上启动一次，验证 checkpoint 能恢复。镜像 91 项（不传密码时 90 项；`--no-egress` 时换一项，数目不变），本机可执行文件 43 项。默认不传服务密码；加 `--password` 验证 Broker 传密码的情形；加 `--no-egress` 把沙箱容器放在一个出不去的 Docker 网络里（只经一个同镜像的中转容器访问 Relay）跑同一套，多一项复核它确实哪里都到不了：整个流程只需要 Relay，证明的就是这件事 |
| `e2e` | 用无头浏览器（Chrome 或 Edge）驱动真实的官方 App：流式一轮、审批卡三键、停止按钮、刷新页面后对话从会话消息里恢复并且新回复照常流式到达、被 Relay 拒绝的回复以失败显示而会话继续、`basePath` 前缀和 iframe 兜底，都经 mock Gateway；另检查页面没有「连接服务器 / 配对」界面（E1），浏览器的全部流量只指向 Gateway、发出的和收到的内容里都没有运行时的凭证（F5：每个 API 应答的正文都读过），App 自己拉到的模型列表里只有 Relay 的模型（§2.3），以及 App 一路上没有请求任何一条 `protocol.md` 说不该转发的路由，也没有一条不在声明里的路径（mock Gateway 把前者答成 403、后者答成 404）。共 16 项（加 `--no-egress` 是 17 项），报告在 `.build/e2e/` |
| `demo` | 起一套本地演示：mock Relay、带 Ticket 公钥的运行时、一个把官方 App 同页挂载的页面、一个代理 `/api/opencode` 的 mock Gateway。打印 URL 和一轮 curl 的命令，在浏览器里用真实的 App；`Ctrl+C` 停 |
| `protocol` | 生成 `pins/<pinId>/protocol.md` |
| `activate` | 把 pin 设为当前；要求校验通过且最近一次冒烟通过 |

常用选项：`--pin <id>`、`--out <dir>`（staging 放到别处；`prefetch` 是包的目录）、`--skip-install`（复用 staging 里已装的依赖）、`--bun <path>`、`--registry <url>`、`--json`、`--secrets files|env`（`smoke`、`demo`、`e2e` 的凭证传法）、`--password`（这三者让 Broker 额外传一个服务密码；默认不传）、`--port` / `--minutes`（`demo`）、`--browser <path>`（`e2e`）、`--lean`（`build-image`、`prefetch` 跳过全平台安装）、`--offline <dir>`（`build-image`）、`--no-egress`（`smoke`、`e2e` 配 `--image`：沙箱放在出不去的网络上）。要值的选项漏了值会直接报错，不会被当成开关。

## 日常流程

### 1. 准备机器

- Node 24+、git。
- **Bun**：版本必须是上游 `package.json` 里 `packageManager` 声明的那个（工具会校验）。工具按 `--bun <path>`、`INNOSCALE_BUN`、PATH 的顺序找。
- **Windows**：
  - 仓库里有超过 260 字符的路径（上游的长文件名加上 `resource/opencode/upstream/<pin>/` 前缀）。克隆前执行 `git config --global core.longpaths true`，或者把仓库克隆到短路径下。`vendor` 会给本仓库设置 `core.longpaths`，但第一次检出需要它已经生效。
  - staging 建议用 `--out C:\innoscale-opencode-build` 这样的短路径。
  - 不需要创建符号链接的权限（开发者模式）：没有权限时 `apply` 把上游的符号链接按目标文件的内容导出，见下文「设计上的几个决定」。
  - Git for Windows 默认 `core.autocrlf=true`。仓库根的 `.gitattributes` 已经强制 LF；工具导出 staging 和补丁工作区时也按 blob 原样写出，不依赖这两点。
- **Docker**（只有 `build-image` 和 `smoke --image` 需要）：Docker Engine 24+。构建需要能访问 npm 镜像、GitHub（上游有一个按 commit 拉取的 git 依赖，构建脚本还会下载 Bun 运行时）和 `ccr.ccs.tencentyun.com`（腾讯发布的 envd 镜像，按摘要固定）。
  - Docker Desktop for Windows 默认开着 Resource Saver：引擎空闲几分钟就被停掉，下次唤醒偶尔失败（后端日志里是 `wsl --version returned no data` → `WSL update required`，其实 WSL 没问题），之后所有 `docker` 命令挂住不报错。遇到时 `docker desktop restart`。开发机上建议在 Settings → Resources 里关掉它（写 `%APPDATA%\Docker\settings-store.json` 的 `"UseResourceSaver": false` 后重启 Docker Desktop）。

### 2. 在本机验证（可选）

不装 Docker 也能在本机把补丁后的源码跑起来看：

```bash
P=node resource/opencode/tools/pin.mjs
OUT=C:/innoscale-opencode-build

$P build-cli --out $OUT --skip-install
$P smoke --binary $OUT/tree/packages/cli/dist/cli-<目标>/bin/opencode[.exe]
```

`build-cli`（以及 `build-app`）第一次会执行 `bun install --frozen-lockfile`（几 GB，其中上游 CLI 构建脚本自己的一步会给所有平台拉原生包）。之后加 `--skip-install`。

冒烟做的事和判定都在报告里（`.build/smoke/<时间>.json`），包括每一种事件的一个脱敏样例。`protocol` 命令会用最新一份通过的冒烟报告。

### 3. 构建镜像与 App（交付）

```bash
$P build-image --with-app        # 镜像 + dist-app/<pin>/，出自同一次构建
$P smoke --image innoscale-opencode-runtime:<pin>                        # 不传服务密码（推荐），Relay 凭证经挂载的文件
$P smoke --image innoscale-opencode-runtime:<pin> --password             # Broker 传了服务密码的情形
$P smoke --image innoscale-opencode-runtime:<pin> --password --secrets env  # 凭证都经 -e 环境变量
$P smoke --image innoscale-opencode-runtime:<pin> --no-egress            # 沙箱在出不去的网络上：证明它只需要 Relay
$P pack-app                      # dist-app/innoscale-opencode-app-<pin>.tar.gz + .sha256（给前端）
$P pack-image                    # dist-image/innoscale-opencode-runtime-<pin>.tar.gz + .sha256 + .json（给沙箱同学）
```

`smoke --image` 按 Broker 的方式起容器（镜像默认以 root 启动，入口脚本自己把服务降到 uid 1000；进容器查东西的命令都以 uid 1000 执行，因为 root 读得到服务自己读不到的东西）：挂载 `/workspace` 和 `/data/opencode`，端口只发布在 127.0.0.1，并把 Docker 自己的健康检查变成 healthy 作为一项检查。一整轮 91 项检查通过后，报告在 `.build/smoke/<时间>.json`，其中 `checkpoint` 一节是停机后 L2 数据库各表的行数和保存下来的审批，`snapshot` 是一份会话导出的样例（脱敏后）。会话流程都经 `tools/lib/gateway.mjs`（mock Gateway）发出：`/api/opencode/...`，每请求一张新 Ticket，不带密码——官方 App 在浏览器里的请求路径与此相同。各项对应需求 §8.3 的哪一条，见各 pin 的 README「冒烟清单」。

**镜像只需要 Relay。** `--no-egress` 把沙箱容器放在一个标了 internal 的 Docker 网络上：它到不了宿主机，也到不了外网，宿主机也到不了它。测试用的 Relay 在宿主机上，所以同一镜像再起一个中转容器（`tools/lib/link.py`，用镜像自带的 python3 跑），一头在那张内部网络上、一头在普通网络上，把测试的请求转进去、把沙箱的模型调用转出来。整套冒烟在这个形状下照常跑完，就证明了镜像对网络的全部需要是 Relay 的地址；多出的一项检查再从沙箱内部实测公网地址、域名解析、宿主机自己的 Relay 端口都到不了。交付给沙箱同学的说明在各 pin 的 `delivery.md`。

想在浏览器里用真实的 App 试一遍，`demo` 起一套本地的 mock Gateway（`tools/lib/gateway.mjs`，也是控制面 Gateway 代理这一段的参考实现），页面把 App 同页挂载到 `#opencode-slot`。`e2e` 用无头的 Chrome/Edge 把同一套流程自动跑一遍（DevTools 协议驱动，不需要测试框架），每次升 pin 都应跑。

**离线构建（需求 F2）。** 构建要联网的地方是：基础镜像、apt、npm 镜像（含一个按 commit 拉取的 git 依赖）、Electron 镜像和腾讯发布的 envd 镜像。`prefetch` 在有网的机器上把这些全部变成三个镜像存进一个 tar；没网的机器上 `build-image --offline <dir>` 用它们构建，每一步都在 `--network=none` 下运行：

```bash
$P prefetch --pin <pin> --out <包目录>                # 有网：images.tar（约 4.6 GiB）+ offline-bundle.json
$P build-image --pin <pin> --offline <包目录> --with-app   # 无网：同一个 Dockerfile，apt 和安装两步跳过
```

实测：离线构建的 `opencode` 可执行文件与在线构建逐字节相同（`prefetch` 把在线构建的哈希写进 manifest，离线构建后核对，不一致就报错），官方 App 的内容哈希也相同；**镜像 ID 每次构建都不同**：镜像的层里记着构建那一刻的时间（往一个目录里放进文件，这个目录的修改时间就是构建的时刻），和内容无关，所以镜像 ID 不能用来核对离线构建，能核对的是可执行文件的哈希。第十二轮在两台全新的引擎上（Docker-in-Docker，Engine 24.0.9 和 28.5.2，没有任何镜像和构建缓存，`--network=none`）用同一个包各构建了一次：都成功，可执行文件和入口脚本的哈希都与本机相同。`--lean` 让包更小，但那样构建出的可执行文件与默认的在线构建不是同一份字节（功能相同）。详见各 pin 的 README「离线构建」。

交付给前端的 App 用 `--with-app` 导出，不要用 `build-app` 在某台机器上单独构建：打包器的输出和操作系统有关（同一个 pin 在 Windows 和 Linux 上构建，2,868 个资源文件里有 25 个内容不同，115 个只是文件名里的哈希不同），只有镜像里那次构建不依赖谁的电脑。镜像和 App 由此保证出自同一份源码、同一个工具链。两者还各自记着它们由什么构建而来：镜像的标签、App 的 `innoscale-app.json` 都写着上游 commit 和补丁系列，`smoke`（两个 `build` 项）和 `e2e`（`mount` 项）拿它们和 pin 记录核对，补丁改了而其中一个没重建时直接失败。镜像可以推到团队约定的仓库；本工具不负责推送。

构建不带 provenance attestation（它含时间戳，会让内容相同的镜像每次构建 ID 都变）。镜像 ID 仍然只在构建缓存不变时稳定：一步由缓存回答，得到的就是原来那一层；缓存失效重新执行，层里记下的构建时刻变了，ID 也就变了，哪怕内容一样（实测同一个入口脚本文件，只是所在目录的修改时间差了两分钟）。所以 `history.jsonl` 里的镜像 ID 能说明两次记录是不是同一次构建的产物，不能说明内容和另一次构建相同；跨机器更不保证。核对内容以记录里的 `binarySha256`（`/usr/local/bin/opencode` 的哈希）为准。

镜像源都在 Dockerfile 的 ARG 里，用 `build-image --build-arg 名字=值` 换：

| ARG | 默认 | 说明 |
|---|---|---|
| `BUN_IMAGE` / `BASE_IMAGE` | `docker.1ms.run/oven/bun:1.4.4-debian`、`docker.1ms.run/library/ubuntu:24.04` | Docker Hub 的国内镜像 |
| `ENVD_IMAGE` / `ENVD_VERSION` | `ccr.ccs.tencentyun.com/ags-image/envd@sha256:339efc1a…`、`v0.5.14` | 腾讯云 AGS 的管理进程 envd：腾讯文档推荐的版本，按摘要固定，构建时从那个镜像里拷出 `/usr/bin/envd`。`prefetch` 把这个镜像也存进离线包，离线构建时 `build-image` 自动换成包里的那一个。版本号只写进镜像的标签 |
| `NPM_REGISTRY` | `https://registry.npmmirror.com` | 写进上游的 `bunfig.toml`，CLI 构建内部那次安装也走它 |
| `BUN_HTTP_CONCURRENCY` | `3` | Bun 同时发出的 HTTP 请求上限。Docker Desktop for Windows 的 NAT 下，4 个及以上大文件并行下载会僵死且不超时（6 个并行时最多 1 个完成），3 个反复测试全部成功、总吞吐不变 |
| `APT_MIRROR` | `mirrors.ustc.edu.cn` | 运行时镜像的 Ubuntu 源。必须支持纯 HTTP（基础镜像此时还没有 CA 证书）；`Dockerfile.base` 用的 aliyun 在 Docker Desktop 上实测超时，腾讯云镜像会跳转到 HTTPS |
| `RUNTIME_APT_PACKAGES` | `ca-certificates curl git jq ripgrep tini unzip python3` | 运行时镜像的包 |

Bun 的下载缓存挂在 BuildKit 的 cache mount 上，失败后重跑不用重新下载几 GB 的依赖。

### 4. 升 pin

```bash
$P vendor --tag v2.4.4                        # 新目录；旧 pin 的目录原样保留
$P patch-rebase --pin v2.4.4 --from v2.4.3    # 把旧 pin 的补丁重放到新树上
$P verify --pin v2.4.4 --patches              # 树没动过，补丁能重放，构建输入不碰仓库其他部分
$P build-image --pin v2.4.4 --with-app        # 新 pin 的镜像和 App
$P smoke --pin v2.4.4 --image innoscale-opencode-runtime:v2.4.4
$P e2e --pin v2.4.4                           # 官方 App 经 Gateway 走一遍（需求 §8.3 第 3、5、6 条）
$P pack-app --pin v2.4.4
$P activate --pin v2.4.4
```

`patch-rebase` 用 `git am -3` 重放。新版本改到了补丁涉及的行时，git 会停在中间，错误信息里有它给出的处理方式：在 `resource/opencode/.build/<新 pin>/patchwork` 里把文件改成想要的结果，`git add`，`git am --continue`，再 `patch-save --pin <新 pin>`。在 `patch-save` 之前，新 pin 没有补丁记录，也就不会被误当成已带上补丁去构建。

新 pin 的 `pins/<新 pin>/README.md`（镜像合同）要从旧 pin 复制一份并按实际改动更新；`protocol.md` 由 `protocol` 命令生成。

激活只影响**新建**的沙箱；已存在的沙箱继续用它创建时记下的 pin。

**回滚**的步骤（需求 §7.4、§8.4）：

1. 确认旧 pin 的镜像还在：`pins/history.jsonl` 里记着每次构建的镜像 ID 和可执行文件哈希，镜像本身留在构建它的机器上，v2.4.3 起另有一份在团队的镜像仓库里（见「已知限制」）。
2. `activate --pin <旧 pin>`：要求旧 pin 的校验通过、最近一次冒烟通过。
3. Broker 新建的沙箱按 `active.json` 拉旧镜像；前端加载 `dist-app/<旧 pin>/`，或那一次 `pack-app` 产出的 tar.gz（App 的清单记着它自己的 pin 和补丁系列）。
4. 已存在的沙箱不动：它们本来就按创建时记下的 pin 运行。

在同一个 pin 里退回补丁之前的镜像**不是**回滚：那份镜像带着后来修掉的问题（各 pin 的 README「状态」里有拿它跑冒烟的结果）。仓库里目前只有一个正式的 pin（v2.4.3），「退到上一个 pin」要等下一次升 pin 之后才真正走得到。

**在同一个 pin 下改补丁。** `patch-save` 之后镜像和 App 都要重建，再依次 `pack-app`、`smoke`、`e2e`、`protocol`、`activate`。不要因为补丁只改了服务端就跳过 App：官方 App 里内嵌了协议的端点声明，改了协议的补丁会改 App 构建物（0005、0006、0008 各加错误声明，App 的代码块各多几个字节，其余只是文件名里的哈希跟着变）；只改服务端的补丁（0009 就是）不改 App 的内容哈希，但 App 的清单记着补丁系列，不重建的话冒烟的 `build` 项照样失败。镜像的标签和 App 的清单都记着补丁系列，`smoke` 的两个 `build` 项会拿它们和 pin 记录核对，没重建的那一个让冒烟失败。

补丁里改了运行时行为的部分带着上游风格的测试（`packages/server/test/` 下），Dockerfile 的 `PIN_SERVER_TESTS` 列出它们，构建镜像时在 builder 里运行：补丁不再成立时构建失败。上游其余的测试不在构建里跑（要几分钟，和补丁无关），改了补丁想跑一遍时在 builder 镜像里执行 `bun test`。

**排练记录（2026-12-02）。** 上游还没有比 v2.4.3 更新的 tag，所以在一份仓库副本里对上一个版本 v2.4.2 把整条流程走了一遍：`vendor --tag v2.4.2` → `patch-rebase --from v2.4.3`（当时的 3 个补丁全部干净重放，没有冲突）→ `build-image --with-app`（`sha256:c3be9260…`）→ `smoke --image`（当时 20 项全过；现在冒烟是 91 项）→ `activate` → `pack-app`。副本不进仓库；`pins/history.jsonl` 里有一条 `upgrade-rehearsal` 记录。排练顺带修了两个只有真跑才会暴露的问题：`vendor` 和 `patch-rebase` 调用了一个没定义的 `required()`；宿主 git 装成 `core.autocrlf=true` 而仓库没有 `.gitattributes` 时，导出的 staging 树会被改成 CRLF，`git am` 就会拒绝所有补丁（现在导出一律按 blob 原样写出）。后来加的补丁 0004–0010 没有在别的版本上重放过。

## 设计上的几个决定

- **对象级寄存，不拷文件。** `vendor` 把上游 tag 的 git tree 原样挂到仓库索引的 `upstream/<pinId>/` 下，只带 tree 和 blob，不带上游的 commit。好处：字节、symlink、可执行位与上游完全一致；不受根 `.gitignore` 影响（根规则里未锚定的 `history/`、`reference/` 会吞掉上游 15 个源码文件）；仓库不会变 shallow；可以用一条命令校验「子树哈希 == 上游 tree 哈希」。代价是每个 pin 约 100MB 的 git 增量。
- **`upstream/` 永远是原样的。** 修改放 `patches/<pinId>/`，以普通的 git 提交形式在补丁工作区里写，再导出。升 pin 时用 `git am` 重放，冲突在 git 里解决。`overlays/` 只放 InnoScale 新增的文件（Dockerfile 等），不改上游文件。
- **构建只用 staging。** `apply` 把上游导出到 `.build/<pinId>/tree`，叠上 overlays，打上补丁，并记录指纹。overlay 或补丁系列变化时就地更新，已装的依赖原样保留；上游树变了才整棵重建。
- **符号链接按目标内容落地。** 上游有 28 个符号链接（`packages/app/public/` 下的图标等），都指向仓库内的文件。在没有创建链接权限的 Windows 检出里（`core.symlinks=false`），git 会把每个链接写成一个内容为目标路径的小文件，构建出的 App 里图标就是坏的。`apply` 导出时把这种文件换成目标文件的副本；能创建真链接的机器上不做任何事。
- **照抄上游的构建流程。** 镜像的各阶段与上游 `.github/workflows/release.yml` 一致：用声明的 Bun 安装，`bun run build`（它自己会构建官方 App 并内嵌进二进制）。目标 `linux-x64-baseline` 与上游官方 Dockerfile 相同。
- **`dist-app/` 不入库。** 它是构建输出（约 240MB、5,900 个文件，独立 App 和库构建各一份）。同一份源码、同一操作系统上两次构建的内容哈希相同；不同操作系统上打包器的切分不同，所以交付的 App 只从镜像的构建里导出（`build-image --with-app`）。需要时用 `pack-app` 产出 tar.gz 和校验和交给前端。
- **官方 App 打两份，出自同一次构建。** 独立页（根目录，iframe 兜底）和库构建（`embed/`，默认的同页 DOM 挂载）用的是上游同一套插件和同一个入口树，只差入口文件和输出格式；库的入口 `overlays/tree/packages/app/innoscale/` 是上游 `src/entry.tsx` 去掉 service worker、PWA 路由持久化和 Sentry。用法见各 pin 的 README「官方 App 怎么嵌」。
- **Runtime Ticket 验在 `authorizedRequest()` 里。** 上游的鉴权有两道：应用前面的 `dispatch()` 和路由层，两道都经过这一个函数，所以补丁 0003 把验票放在这里；只改路由层的话 Ticket 永远到不了。合同的其余部分（claim、有效期、撤销）见各 pin 的 README。
- **凭证不靠 Gateway 挡，靠运行时不交出去。** 上游假设调用 API 的一方知道服务密码，所以 `/api/config`、`/api/provider`、`/api/model` 原样带着 provider 的 `apiKey`，请求也可以指到任何目录。Gateway 用 Ticket 放行浏览器并原样转发，而官方 App 一加载就会请求这几条路由，所以这两件事都在运行时里改：补丁 0004 从三组列表里去掉 `apiKey` 和 `tls`，补丁 0005 把请求能指的目录限定在工作区和它的 worktree 之内，补丁 0006 把按路径指文件的参数（`fs/list`、`fs/write` 的 `path`）、提示词附带的文件和围栏之外的会话收进同一道围栏，`GET /api/info` 不再报告运行时自己的主机名和地址，补丁 0007 让运行时自己编的服务密码不进日志，补丁 0008 让一张 Ticket 换不到更久的凭证（有围栏时配对答 403：上游的会话令牌有效 30 天），并把新 worktree 的名字和项目的规范目录收进同一道围栏，补丁 0009 让签得太久的票（`exp` 在一小时之后）在运行时也进不来，补丁 0010 把用查询串或请求体指名会话的几处（artifacts、自动化、会话统计）、不带目录新建的会话（它落在服务进程的工作目录里）和路由就绪之前 `/api/info` 的应答收进同一道围栏。冒烟每次用 Ticket 把全部 API 问一遍、在每个应答和整条事件流里搜凭证和地址，再读一遍运行时的日志；模型调用被 Relay 拒绝而失败的回合，它报告的事件、消息、导出和会话信息里也搜；`e2e` 再读一遍真实浏览器收到的每个 API 应答。服务密码则是建议 Broker 不传：沙箱里的一切都是同一个用户，传进去的密码 agent 读得到，不传就没有。
- **Gateway 对每条路由做什么，写在 `tools/lib/protocol.mjs` 里，mock Gateway 照做。** 它把 pin 的全部接口分成四类：关键路由、不应转发、转发前要控制面决定、App 的普通路由，渲染成各 pin `protocol.md` 的第 6 节给控制面实现。分类细到方法：同一个前缀下，只读的接口（集成列表、shell 列表、自动化列表、会话的终端列表）是普通路由，因为官方 App 一加载就会调它们；能起进程或改配置的才留给控制面决定。`tools/lib/gateway.mjs` 读运行时自己的 OpenAPI 文档，按这份分类把不该转发的路由答成 403，别的没声明的路径答成 404，所以 `e2e` 和 `smoke` 走通就说明 App 不依赖它们；`e2e` 报告记着 App 实际调过的每一条路由和它所在的类，单测里另有一份「App 加载时调用的路由」清单。分类写错会让 `e2e` 直接失败——第五轮审计就是这样发现 `GET /api/integration` 被整个前缀的规则误伤的（App 每次加载都调它）。
- **Gateway 按运行时的读法读路径，只转发声明过的接口。** 运行时读路径比看上去宽松：以字面的 `/api/` 开头才算接口；之下每段百分号解码一次，连续的和末尾的 `/` 不计，并且**不分大小写**（实测：`/api/%63credential`、`/api//credential`、`/api/CREDENTIAL` 到了运行时都是 `/api/credential`，`POST /api/PAIR` 就是配对）。拿原样匹配、只按拒绝名单拦的 Gateway 会被换个写法绕过——第六轮审计发现 mock Gateway 正是这样，没声明的路径照转。现在它先按同样的规则把路径规范化，再与声明的接口逐字比对：恰好是声明接口的才转发，转发的是规范化后的路径；其余一律不转发（不该转发的 403，没声明的 404）。声明的 195 个接口没有两个只差大小写，所以逐字比对放行的那一个就是运行时执行的那一个。规则写在各 pin `protocol.md` 的第 2 节，`smoke` 每次用这几种写法复核。
- **审批默认用 OpenCode 官方的行为，控制面保留两层规则。** 需求 F7 要的是「App 里能 once / always / reject，控制面仍可强制 deny」，不是每条命令都问。镜像把 `INNOSCALE_PERMISSIONS` 写进配置的 `permissions`（每个智能体的起始规则，会话可以覆盖），把 `INNOSCALE_POLICIES` 写进 `policies`（上游在所有规则之后判定，会话和已保存的审批都解除不了）。以 root 启动时，`policies` 另有一份在入口脚本写下的、属于 root 的 `/etc/opencode` 文档里（上游把它排在所有文档之上），agent 改不了它；Broker 在 `/etc/opencode` 挂了自己的文档时，环境变量传的规则只落在运行时自己的配置里（agent 能改），要不可更改就写进挂载的文档。各 pin 的 README「只启用 Relay 这一个 provider」里有按启动方式分的表。上游把配置里的 `permissions` 接在每个智能体自己的规则之后、会话的规则之前（后匹配的赢），所以 `INNOSCALE_PERMISSIONS` 是每个会话的起始规则。冒烟的四个 `policy` 项分别验证这几层（第三个是挂载文档拦下不需要凭证的 `websearch`，第四个是 `INNOSCALE_PERMISSIONS` 生效：规则允许的命令不问就跑，其余照常问）。
- **「模型请求只打 Relay」靠策略保证，不靠「只配了一个 provider」。** 配置里确实只有 `innoscale` 一个 provider，但 OpenCode 的二进制里带着自己的模型目录：第八轮审计问运行时「有哪些模型」，答的是 12 个——Relay 的那一个，加上 OpenCode 自带的 `opencode` 这个 provider 的 11 个**不需要任何密钥**的模型（`seaglass-alpha-free` 等），从 opencode.ai 的公网地址提供。上游对能调用 API 的一方不作防备，这 11 个于是出现在 App 的模型列表里，会话选了之后，模型请求就绕过 Relay 出了沙箱（违反需求 §2.3），前面的冒烟没有一项去问模型列表，所以七轮都没发现。现在入口脚本在 `policies` 末尾追加两条——`provider.use` 对 `*` 一律 deny，对 `innoscale` allow（上游取最后一条匹配的语句）——本地可执行文件的配置同样处理（`runtimeConfig`）。`INNOSCALE_POLICIES` 排在这两条之前，改不了它。第十三轮审计发现这个配置文件 agent 改得动（服务以 uid 1000 运行，agent 也是 uid 1000），服务几秒内重新加载：把配置里的 provider 换掉，那 11 个免密钥模型就回来了。所以以 root 启动时入口脚本把这两条（连同关闭分享，以及 Broker 经变量传的强制拒绝——Broker 没有把自己的文档挂进 `/etc/opencode` 时）另写在一份属于 root 的 `/etc/opencode` 文档里，上游读在所有其他文档之后；以 `--user 1000:1000` 启动时没有 root，也就没有这一份，启动日志写明「只启用 Relay」只在运行时自己的配置里。Broker 的文档要挂在 `opencode.json`：上游后读 `opencode.jsonc`，挂在那里的文档压过入口脚本的这份。冒烟的 `models` 项每次问一遍模型列表，拿修复前的镜像跑，它报出那 11 个；冒烟的两项 `config` 让 agent 真的改写自己的配置，等到服务把改写读进去（它列出改写时定义的一个 agent）再问模型列表——数据目录从宿主机挂进来时（Windows 上的 Docker Desktop）服务的文件监听看不到改写，所以这两项在数据目录挂着 Docker 自己的卷的容器里跑，此前它们在哪个镜像上都「通过」；`e2e` 的 `models` 项读官方 App 自己拉到的模型列表。运行时启动后的一两秒内模型目录还在装载，`/api/model` 会先答空、再短暂列出别的模型名（环境里有别的 provider 的密钥时能到两百个），之后只剩 Relay 的那一个；会话硬选别的 provider 的模型时，回合以 `provider.no-route` 失败，Relay 什么也没收到（冒烟的 `models` 项复核）。**策略是在每一份模型列表生成之后才生效的**（第十四轮查明）：不只是启动时，每一个目录第一次被问到时也一样——`/api/model` 先答空，约半秒后把 OpenCode 自带的 11 个免密钥模型列出约五分之一秒，策略才生效，十次里十次；官方 App 恰在那一刻问到，就把默认模型定在其中一个上（`opencode/big-pickle`），之后一直「Model unavailable」，直到重新加载页面（一次浏览器端到端因此失败，追到了这里）。会话选了这种模型时回合直接失败，请求不出沙箱。所以入口脚本现在默认设 `OPENCODE_DISABLE_FREE_MODELS=1`（上游自己的开关，把这批模型从目录里拿掉），本机可执行文件的启动同样设；冒烟新增一项，从服务启动前起连续地读模型列表、再对一个从未被问过的目录读，每一份列表里都没有 OpenCode 自带的模型，拿这一处修复之前的镜像跑它报 `opencode (11 model(s))`。模型的大小（上下文窗口、输出上限）同一轮改成可配置：它们原先写死为 OpenCode 对陌生模型的默认值（200000 / 32000），Relay 后面的真实模型窗口更小时，运行时会到窗口溢出才罢休，所以现在由 `INNOSCALE_RELAY_CONTEXT`、`INNOSCALE_RELAY_OUTPUT` 给出，启动日志写明采用的值。
- **镜像以 root 启动，服务从不是 root；root 是留给 AGS 的管理进程的。** Dockerfile 末尾是 `USER root`，入口脚本发现自己以 root 运行时的第一件事是用 `setpriv` 把自己换成 uid 1000 重新执行（连同附加组），所以不论宿主机用哪个用户启动容器，OpenCode 服务和它起的每个进程都是 uid 1000；`--user 1000:1000` 启动时跳过这一步，容器里完全没有 root；以 root 启动而 root 没有设置所属组的能力时（`--cap-drop=ALL`）拒绝启动并写明原因，而不是让服务带着 root 的组运行。这样做的原因是腾讯云 AGS：它经自己的管理进程 envd 管理自定义镜像（健康检查、登录沙箱、SDK 的命令和文件接口），镜像里必须带着它并运行；第九轮审计按 SDK 的方式直接调用它的命令接口实测，它以 `opencode` 运行时每条命令都报 `fork/exec /bin/sh: operation not permitted`，特权容器里也一样，而以 root 运行时一切正常——镜像的默认用户决定它以谁运行。所以默认用户是 root，入口脚本替服务降权，envd（`INNOSCALE_ENVD=on` 时）以 root 在服务就绪后启动，拿不到服务密码和 Relay 变量。平台初始化之前到得了 49983 的都能经它执行命令，所以别的主机上不开。腾讯的 envd 二进制里嵌着 protobuf 的描述，`/process.Process/Start` 的字段就是从那里读出来的，冒烟照 SDK 的方式拼 grpc-web 请求。AGS 的工具配置和还要在实机上确认的事在各 pin 的 `delivery.md`。
- **服务在 `/workspace` 里启动，空的 root 属目录交给运行用户，envd 的环境里没有凭证。** 第十二轮复查对着 AGS 的启动方式补的三处。一是服务的工作目录：OpenCode 把服务进程自己的工作目录当作「请求没指明目录」时的目录，也当作不带目录新建的会话所在的目录，而围栏只认 `/workspace`；Docker 里恰好是镜像的 WORKDIR，但 AGS 自己执行启动命令，不保证沿用——实测从 `/` 启动时不带目录的请求全是 404（`Location not found: /`），不带目录新建的会话落在 `/`，所以入口脚本自己进入工作区再启动服务。二是挂载：刚挂进来的空数据盘属于 root，uid 1000 写不进去，原来会被当成不可写而拒绝启动；现在以 root 启动时入口脚本在降权之前把**空的、属于 root 的**工作区和数据目录交给 uid 1000，有内容的目录不动（那是别人放的文件），以 `--user 1000:1000` 启动时没有 root 可用，照旧拒绝并说明。三是 envd 的环境变量：清掉 Relay 变量的那一行写的是 `unset … INNOSCALE_RELAY_*`，bash 的 `unset` 不接受通配符、不报错也不生效（bash 5.2 实测），所以 envd 一直带着 Relay 的地址和凭证变量——这是第十轮引入、第十二轮读它的环境变量才发现的缺陷，现在按前缀逐个列出变量名再清。冒烟的 `ags` 项在 envd 刚起来、还没执行过命令时读它的环境变量核对（它执行过一条以默认用户运行的命令之后，环境变量连 root 也读不了，要 `CAP_SYS_PTRACE`），拿修正前的镜像跑这一项失败。第十三轮又对着「数据目录下面再挂一个卷」的排布补了一处：挂载点上面的各级目录是容器运行时建出来的，属于 root，数据目录于是不再为空，入口脚本不再把它交出去，服务以 uid 1000 起来后连自己的日志目录都建不了，打印完「listening on …」那一行就退出；现在以 root 启动时数据目录和它下面属于服务自己的那几层只要是 root 的就交给 uid 1000，空不空都交，以别的用户启动时没有 root 可用，就在启动前拒绝并说明。冒烟的 `startup` 项用命名卷复核了这两种情形。经 envd 执行的命令另外也拿不到容器的环境变量（只继承 envd 的 `PATH`，另有 `HOME`、`USER`、`LOGNAME`，加上 `/init` 给的 `envVars` 和请求自己带的 `envs`，实测），所以清变量是为了 envd 自己的环境里不留凭证。
- **离线包保存的是镜像而不是下载缓存。** 上游的构建安装步骤（`bun install`、`build.ts` 的全平台安装、apt）都有各自的缓存位置，逐个搬容易漏；`prefetch` 直接把 Dockerfile 的 builder 阶段（装好一切依赖的 builder）和 `runtime-base` 阶段存成镜像，离线构建用同一个 Dockerfile、改几个 `FROM` 的来源、跳过安装步骤。可复现性靠可执行文件的哈希核对，不靠镜像 ID。builder 阶段是 `offline-builder` 而不是 `cli`，差一步：把 Bun 为目标平台下载的可执行文件拷进镜像。Bun 为不是自己的平台编译时要先下载那个平台的 Bun，放进自己的安装缓存；在构建里那是 BuildKit 的缓存挂载，不属于任何镜像，会被回收。第十轮之前离线构建全靠这台机器的缓存挂载里留着它，换一台没网的机器就失败——「离线构建已验证」当时只对这台机器成立。现在 `prefetch` 把它存进 builder 镜像并在清单里记下哈希，`build-image --offline` 核对后把它所在的目录作为 `BUN_CACHE_DIR` 传给 Dockerfile，并且在全新的 Docker 24 和 28 引擎里（没有任何镜像、构建缓存是空的、`--network=none`）各用它离线构建过一次。

## 验收项里属于这条线的部分

需求 §8.1、§8.4 的验收表是四条线一起交的；下面是其中由这条线给出证据的几项，其余的不属于这条线。

| 项 | 这条线给出的证据 |
|---|---|
| F2 离线构建 | `prefetch` → `build-image --offline --with-app`，在 `--network=none` 下构建；可执行文件与在线构建逐字节相同，App 的内容哈希相同（各 pin 的 README「状态」） |
| F3 升 pin | 剧本见上文「升 pin」；在 v2.4.2 上完整排练过一次，`pins/history.jsonl` 里有 `upgrade-rehearsal` 记录。对更新的上游实际升一次，要等上游发布新 tag |
| F5 沙箱无平台主密钥、浏览器不直连 Runtime | 冒烟的 `secrets`（工具进程的环境里没有凭证）、`every route`、`model`；`e2e` 的 `f5`（浏览器的请求全部指向 Gateway 的源，应答里没有沙箱地址和凭证）。需求 §2.3「模型请求必须打控制面 Relay」：冒烟的 `models`（运行时只提供 Relay 的模型，OpenCode 自带的免密钥公网模型被策略关掉） |
| F6 内置读文件与 shell 成功 | 冒烟的 `tool`、`tools`、`permission`；每个内置工具在镜像里的实测结果见各 pin 的 README「镜像里有什么」。`plugins/` 的删除属于波次 4，这条线没有动它 |
| F7 permission 闭环、控制面强制 deny | `e2e`：审批卡的允许一次 / 始终允许 / 拒绝；冒烟的四个 `policy` 项（见各 pin 的 README「审批与控制面的规则」） |
| E4 / I3 App 与 runtime 同 pin | 冒烟的两个 `build` 项（镜像标签、App 清单的 pin 和补丁系列等于 pin 记录）；`e2e` 的 `mount` 项 |
| E1 无密码墙 | `e2e` 的两个 `e1` 项，在 mock 链路上先过了一版；真链路要等控制面的 Gateway |

§8.4 要的验收报告里，这条线交的是：pinId（`pins/active.json`）、镜像 digest 与可执行文件哈希（各 pin 的 README「状态」、`pins/history.jsonl`）、升 pin 摘要（history 里的排练记录）、回滚步骤（上文）。

## 已知限制

对照《OpenCode Runtime 改造需求》，这条线还没有做到的：

- **升 pin 只在旧版本上排练过**（验收 F3）：流程在 v2.4.2 上完整走通并留了记录，但还没有对更新的上游版本实际升过一次（上游尚未发布）；排练时只有前 3 个补丁，后加的 0004–0010 触及上游的协议定义、服务端的中间件、core 的 worktree 服务和生成的 `openapi.json`，重放时更可能要手工处理。
- **事件流没有游标，需求写的 `after`/`cursor` 续订做不成**（需求 §4.3）：这个 pin 的 `GET /api/event` 只有 `types` 一个参数，事件信封里没有可带回的事件 ID，重新订阅只是一个新的订阅。断线后的恢复靠各资源自己的接口——会话消息 `message?cursor=`、会话日志 `log?after=`、后台 shell 输出 `output?cursor=`、等待中的审批 `permission`——官方 App 就是这样恢复的（`e2e` 的 `recover` 项）。Gateway 把这些接口照常放行即可；控制面若在 Gateway 之上另有自己的事件通道，`after`/`cursor` 要由那条通道实现。各 pin `protocol.md` 的第 1 节、第 7 节写明了这一点，需求文档需要更正。
- **基础镜像按标签引用，不按摘要**：Dockerfile 的 `FROM` 用 `oven/bun:1.4.4-debian` 和 `ubuntu:24.04` 的标签，apt 走 HTTP 镜像源。同一个标签的内容会随时间变，所以「同一份源码在不同日子构建出逐字节相同的镜像」没有保证；保证的是可复现的核对——离线构建与在线构建的可执行文件哈希一致（需求 F2），以及 `history.jsonl` 记下的每次构建的哈希。要更强的保证，把 `FROM` 换成摘要并固定 apt 的软件包版本，这会让离线包与标签脱钩，需要在能上网的机器上重新 `prefetch`。
- **运行时不按路由校验 Ticket 的会话 claim**：`opencodeSessionId` 只检查存在，会话级的访问控制由 Gateway 做（见各 pin 的 README「Runtime Ticket」）。
- **同一用户的进程仍能主动读到 Relay 凭证，读到的 agent 能把它带出沙箱**：配置文件、挂载的密钥文件里都有它，凭证用 `-e` 传入、容器又以 `--user 1000:1000` 启动时 PID 1 的环境里也有（按镜像默认以 root 启动时 `tini` 是 root，运行用户读不了它的环境，实测 `Permission denied`）；默认的 `build` 智能体用 `read` 读工作区之外的文件不弹审批，读到的内容进了会话消息，经消息路由到了浏览器，也在会话导出（L1）里（实测）。API 自己不交出凭证（冒烟和 `e2e` 验证的是这一件事），对话内容里则可能有。这个 pin 没有对工具输出做脱敏（挡不住有意绕过，只能防误泄）。所以 Relay 凭证必须短时有效、按沙箱签发，写 L1 的一方可以在导出时替换掉自己签发的值。服务密码没有这个问题——建议 Broker 不传。
- **沙箱不读工作区自己的配置层**（需要产品确认）：入口脚本默认设 `OPENCODE_CONFIG_PROJECT_DISABLE=1`，关掉的不只是工作区里的 `opencode.json`，还有 `AGENTS.md` 这类项目指令和 `.opencode/` 下的 command / agent / skill / 插件。理由是工作区的内容用户和 agent 都能改：`opencode.json` 能加 provider、把模型请求指到 Relay 之外，插件在服务进程里运行。代价是用户放在仓库里的 `AGENTS.md` 不生效。需要时由控制面在挂到 `/etc/opencode/opencode.json` 的文档里写 `instructions`（实测生效），或者由 Broker 设 `OPENCODE_CONFIG_PROJECT_DISABLE=0` 整个打开。**默认该是哪一种，要前端和控制面定。**
- **围栏之外还有要 Gateway 决定的路由**：终端、`/api/shell`、改配置、改项目的启动脚本等高权限路由运行时没有拦：它们让浏览器不经模型就能起命令，转不转是控制面的策略。各 pin 的 `protocol.md` 第 6 节把全部 195 个接口分完，其中 47 个属于这一类。经这些路由起到的命令和 agent 的工具是同一个用户，能读到的东西相同。
- **`webfetch`、`websearch` 默认能出网，`websearch` 还不需要任何凭证**（需要平台决定）：两个都是运行时自己发请求的通道，不经模型审批，也不经 Relay。`websearch` 第一次用会先弹一个表单问用户，允许后经 OpenCode 自己的搜索网关（Exa、Firecrawl 等）出网，实测在镜像里能搜到结果。镜像沿用官方行为，没有默认禁止；不许出网时由控制面用强制 deny 拒绝 `webfetch:*`、`websearch:*`（冒烟验证了挂载文档里的 deny 在表单弹出之前拦下 `websearch`），或者由 Broker 的网络策略挡掉。各 pin 的 README「镜像里有什么」列了每个内置工具在镜像里的实测结果。
- **需求文档里的事件名与这个 pin 不一致**：文档写的 `message.part.*`、`session.status`、`permission.*` 在 v2.4.3 里不存在，实际是 `session.text.delta`、`session.tool.*`、`session.execution.*`、`permission.asked` / `permission.replied`（完整列表见 `protocol.md`）。控制面按 `protocol.md` 对接；文档需要更正。
- **本机可执行文件不带补丁系列的标记**：`smoke --binary` 核对它的版本号和 App 的补丁系列，核不出可执行文件本身是不是在改补丁之前构建的；交付物是镜像，镜像的标签是核对的。改了补丁要重跑 `build-cli` 再冒烟。
- **联合验收项这条线单独验证不了**：I1（Gateway → 真实 OpenCode）和 I8（只经 Broker）要等另外两条线；这里的 mock Gateway 做的是同样的代理，可作参考。

其他：

- 镜像只在 Docker Desktop 4.101（Engine 29.10.1，Windows）上构建和冒烟过；交付的 tar.gz 另外在 Docker Engine 24.0.9、26.1.4、28.5.2（经典镜像存储）和 containerd 里加载、启动过（各 pin 的 `delivery.md`）。首次构建要给所有平台拉原生包（Bun 缓存约 10GB），之后命中缓存。有一处默认值是为这台机器的网络定的：Bun 的并发下载数 `BUN_HTTP_CONCURRENCY=3`，见上文。
- 离线包 4.6 GiB（builder 解压后 17 GB）。`--lean` 的包更小，但那条路线构建出的镜像没有在容器里冒烟过，而且它的可执行文件与默认在线构建不是同一份字节。
- 浏览器端到端（`e2e`）是用无头 Chrome 对着 mock Gateway 做的，Edge 没有跑过；也没有在真实的控制面 Gateway 后面跑过。真实 Gateway 要做的是同一件事：收掉浏览器的 cookie、每请求签一张 Ticket、SSE 原样透传，按 `protocol.md` 第 2 节的读法匹配路径、只转发声明过的接口，并按第 6 节决定每条路由（`tools/lib/gateway.mjs` 约 240 行，含演示页面；分类规则在 `tools/lib/protocol.mjs`）。
- **腾讯云 AGS 实机上没有跑过**：镜像在本机的 Docker Engine 上构建、冒烟，证明的是它对环境的要求只有四个值、能到 Relay 的网络、对 uid 1000 可写的两个挂载目录和同步的时钟（`smoke --no-egress`、`delivery.md`）。腾讯文档写明的自定义镜像约定（amd64、`/usr/bin/envd` 可执行且运行着、49983 上的 `/health`、`/bin/sh` 和 `/usr/bin/nice`）镜像都照着做了，envd 以 root 在这个镜像里能答健康检查、能起命令也在本机实测过；但 AGS 自己怎么执行启动命令、什么时候调 `/init`、挂载挂进来归谁、经接入域名的流式转发、VPC 里到 Relay 的连通，本机没有账号，只能到实机上确认。各 pin 的 `delivery.md` 第 4 节给了完整配置和要确认的清单。
- **镜像以文件交付，推仓库还没有成流程，也没有 CI**：`pack-image` 写出 `docker save` 的 tar.gz、校验和与清单（`dist-image/`，不入库）。腾讯云 AGS 只从镜像仓库拉。v2.4.3 已经推到团队腾讯云账号（100012702329）的个人版镜像仓库 `ccr.ccs.tencentyun.com/innoscale/innoscale-opencode-runtime:v2.4.3`（2026-12-04：用账号的 API 开通个人版、建命名空间 `innoscale`，从这台机器推送，推完拉回核对过，见各 pin 的 `delivery.md` 4.1）；以后的版本由谁推、推到哪，还没有约定成流程。推送报告的摘要是不是清单里的 `imageId`，取决于推送那台机器的 Docker 用哪种镜像存储：经典存储（`overlay2`）推送时重新压缩层，摘要会变、内容不变；containerd 存储（`overlayfs`）不变。所以工具配置里不要照抄 `imageId` 去写 `@sha256:…`，各 pin 的 `delivery.md` 4.1 写了怎么看、怎么核对。`history.jsonl` 记录每次构建得到的镜像 ID 和可执行文件哈希，镜像本身留在构建它的机器上。
- Relay 凭证不在工具进程的环境里，但同一用户的进程仍能主动读到：配置文件、挂载的密钥文件（`_FILE` 方式），以及以 `--user 1000:1000` 启动时 PID 1 的环境（`-e` 方式；按镜像默认以 root 启动时读不了）。所以它必须短时有效。实测结果见各 pin 的 README「凭证边界」。
- 经 `INNOSCALE_POLICIES` 设的强制 deny 写在哪份文档里取决于启动方式：以 root 启动且 Broker 没挂自己的文档时写在属于 root 的 `/etc/opencode` 文档里，agent 改不了；以 `--user 1000:1000` 启动、或 Broker 在 `/etc/opencode` 挂了文档时，只写在 `config/opencode/opencode.json`（0600）里，和运行时同一个用户的 agent 能改它——要 agent 改不了的，把规则写进只读挂载到 `/etc/opencode/opencode.json` 的文档（见各 pin 的 README）。无论哪种，挡的都是 agent 的工具调用，不是沙箱内同用户进程本身能做的所有事。
- 上游自带的 patch 机制（`patchedDependencies`）在安装时会报几条「patch no longer applies」的警告，属于上游自身的版本漂移，不影响构建。
