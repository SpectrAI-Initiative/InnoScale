# 交付说明：在沙箱里运行 OpenCode Runtime（pin v2.4.3）

给沙箱分配这条线的一份自足的说明：镜像已经推到你们的镜像仓库（4.1），这里是怎么让它在云上的沙箱里跑起来（腾讯云 AGS 见第 4 节）、它对环境要什么、怎么确认它好了、出问题看哪里。镜像合同的全貌（全部变量、挂载、Ticket、审批规则、凭证边界）在同目录的 [README.md](./README.md)；这里是拉起一个沙箱用得到的部分，加上实测记录。

## 1. 交付物

| 文件 | 是什么 |
|---|---|
| `innoscale-opencode-runtime-v2.4.3.tar.gz` | 镜像本身：`docker save` 的输出再压缩。`docker load -i` 之后得到 `innoscale-opencode-runtime:v2.4.3` |
| `innoscale-opencode-runtime-v2.4.3.tar.gz.sha256` | 上面这个文件的 SHA-256 |
| `innoscale-opencode-runtime-v2.4.3.tar.gz.json` | 清单：`imageId`（镜像 ID；用 containerd 镜像存储的 Docker 和 containerd 显示的就是它）、`configDigest`（用经典镜像存储的 Docker 显示的那个 ID）、平台、上游 commit、补丁系列、OpenCode 版本、可执行文件哈希、envd 的版本和来源、文件哈希 |

这一版：镜像 ID `sha256:9c4b79b89a8a0a21d4c8de40e8b11bbbc177df2eef108d2340738dcae19f8aec`（配置摘要 `sha256:6c32e65809264745f5f9538403373fa1042f8bbb10874a9dde86a4788fd43b0c`），linux/amd64（AGS 的自定义镜像只接受 amd64），解压后 731MB，压缩后 202MiB（211,768,859 字节，sha256 `5cf92138d005d41bab73f8eb7935e287aa1bb9be1dfbeb0cf08645aeabb91345`）；OpenCode 2.4.3，10 个补丁（补丁系列 `2ebb9f6498f7`），可执行文件 sha256 `7c057926209cb716e8cacc015db449a4df43d81410b24fd54fcbab6f23efa109`；envd v0.5.14，sha256 `5e4d3de93d42989207cb55b5d7eabeeac8108289916a32dd05c2c7c37c706f6f`。打包时逐个数据块核对过哈希，传输中坏了的文件加载不进去；对方拿到后先 `sha256sum -c innoscale-opencode-runtime-v2.4.3.tar.gz.sha256`。镜像也已经推到你们账号（100012702329）的个人版镜像仓库：`ccr.ccs.tencentyun.com/innoscale/innoscale-opencode-runtime:v2.4.3`，仓库登记的摘要就是上面的 `imageId`（4.1）。

镜像里有什么：Ubuntu 24.04，OpenCode 2.4.3（一个可执行文件，内嵌官方 App），`git`、`curl`、`jq`、`ripgrep`、`python3`、`unzip`、CA 证书，`tini` 做 PID 1，以及腾讯云 AGS 的管理进程 envd（腾讯发布的原样二进制，取自它文档指定的镜像，按摘要固定）。没有别的服务，也没有需要在运行时下载的东西：模型目录是内嵌的，不查更新，不发遥测。镜像里没有平台的任何长期密钥；Relay 之外的模型凭证一概没有。镜像内部逐项查过（第八轮）：没有构建留下的源码树和缓存，没有任何证书或密钥文件，没有 `sudo`；`root` 和 `opencode` 两个账号都没有能登录的口令。

**用户。** 镜像以 root 启动，入口脚本第一条正事就是把自己换成 uid 1000（`opencode`）重新执行：OpenCode 服务和它起的每个进程（agent 的 shell、文件工具）都以 uid 1000 运行。以 root 留着的只有 PID 1 的 `tini`，以及 AGS 那台管理进程（第 4 节，它只能以 root 工作；入口脚本在启动它之前清掉服务密码和 Relay 凭证的变量，它拿不到）。root 在降权之前只多做两件事。一是把空的、属于 root 的工作区和数据目录交给 uid 1000——刚挂进来的空数据盘就是这样的目录，这样它挂上就能用；目录里已经有东西就不动它（数据目录下属于服务自己的那几层例外，见第 2 节「磁盘」）。二是在 `/etc/opencode` 里留下一份属于 root 的配置文档，把「只启用 Relay」「关闭分享」放在服务以 uid 1000 运行之后改不了的地方，Broker 经 `INNOSCALE_POLICIES` 传的强制拒绝也在里面——只要 Broker 没有把自己的文档挂进 `/etc/opencode`（下一节）。这份文档只写 Relay 的地址，不写 Relay 的凭证。希望容器里完全没有 root 的主机用 `--user 1000:1000` 启动，入口脚本原样工作，但没有 root 就没有那份文档：「只启用 Relay」只写在运行时自己的配置里，**agent 改得动**（这时想保留它，要把 Broker 的文档只读挂载到 `/etc/opencode/opencode.json`）；空的 root 属目录也会被拒绝（第 2 节「磁盘」）。

**服务在 `/workspace` 里启动。** OpenCode 把服务进程自己的工作目录当作「请求没指明目录」时的目录，也当作不带目录新建的会话所在的目录，而安全围栏只认 `/workspace`。所以入口脚本自己进入工作区再启动服务，不依赖宿主是否沿用镜像的工作目录设置（AGS 自己执行启动命令）。实测：不这样做而从 `/` 启动时，不带目录的请求全部 404（`Location not found: /`），不带目录新建的会话会建在 `/`；现在从 `/` 启动也落在 `/workspace`。

**只有 Relay 这一个模型。** OpenCode 自带一批 provider，其中 `opencode` 这个 provider 有一批不需要任何密钥的模型，从公网地址提供。上游不加处理时，运行时启动一两秒后会把它们连同 Relay 的模型一起列给客户端，App 的模型列表里就能选到，会话一旦选了，对话就绕过 Relay 直接发往 opencode.ai。镜像在配置里只启用 `innoscale` 这一个 provider：运行时只向客户端提供 Relay 的那一个模型，其余的选不到（冒烟每次复核）。服务以 uid 1000 运行，agent 也是 uid 1000，运行时自己的配置文件 agent 改得动，服务读到改写之后的文档（数据目录挂在 Docker 卷上实测：改写后一秒之内），agent 把配置里的 provider 换掉，那 11 个免密钥模型就回来了（第十二轮的镜像上实测）。所以以 root 启动时入口脚本把这两条策略另写一份在属于 root 的 `/etc/opencode` 里，上游读在所有其他配置之后，agent 改不了。Broker 自己的文档若要挂进 `/etc/opencode`，**挂在 `opencode.json`**：上游后读 `opencode.jsonc`，挂在那里的文档会压过入口脚本的这份（详见 README 的「只启用 Relay 这一个 provider」）。挂单个文件、挂整个目录都可以：挂目录时 Broker 的 `opencode.json` 原样不动，入口脚本把自己的写在同一目录的 `opencode.jsonc`（不带凭证）。

## 2. 镜像对环境的要求（只有这些）

**四个值**，经环境变量给，或者经对应的 `*_FILE` 变量指向挂载进来的文件：

| 变量 | 是什么 |
|---|---|
| `INNOSCALE_RELAY_BASE_URL` | 控制面 LLM Relay 的地址，OpenAI 兼容，**带 `/v1`**。运行时只请求 `<它>/chat/completions` |
| `INNOSCALE_RELAY_API_KEY`（或 `INNOSCALE_RELAY_API_KEY_FILE`） | 这个沙箱的短时 Relay 凭证 |
| `INNOSCALE_TICKET_PUBLIC_KEY`（或 `INNOSCALE_TICKET_PUBLIC_KEY_FILE`） | 控制面签 Runtime Ticket 用的 Ed25519 公钥：PEM，或 32 字节原始公钥的 base64url |
| `INNOSCALE_SANDBOX_ID` | 这台沙箱自己的 ID，每张 Ticket 都必须写它 |

不要传服务密码 `OPENCODE_SERVER_PASSWORD`：不传时运行时自己编一个谁都拿不到的，Ticket 是唯一入口。

第五个值只在腾讯云 AGS 上给：`INNOSCALE_ENVD=on`（第 4 节）。别的主机上不设。

其余都有默认值：端口 `4096`、监听 `0.0.0.0`、工作区 `/workspace`、数据目录 `/data/opencode`、模型 ID `innoscale-relay`。完整的变量表在 README 的「环境变量」。

- **模型的大小**（按真实模型填）：Relay 后面的模型上下文窗口如果不是 200k token、最长回复不是 32k token，传 `INNOSCALE_RELAY_CONTEXT` 和 `INNOSCALE_RELAY_OUTPUT`（单位 token，正整数）。运行时按这两个数安排每次请求：提示词放得进窗口，接近窗口时自动把较早的对话摘要掉。**写得比真实模型大，长对话进行到某一轮时模型就会拒绝请求**，所以窗口小的模型一定要填。
- **网络**：只需要能访问 Relay。启动不需要网络；对话和全部内置工具只访问 Relay。沙箱出不出网由平台决定——不许出网时什么都不用配。能出网时有两个工具可用：`webfetch`（抓网页）和 `websearch`（`websearch` 第一次用 App 会先弹一个表单问用户，允许后查询词发往 OpenCode 自己的搜索网关）。想禁掉它们，用 `INNOSCALE_POLICIES` 写强制拒绝，写法见 README 的「审批与控制面的规则」。
- **磁盘**：两个目录对 uid 1000 可写：`/workspace`（L0 工作区，agent 在这里干活）和 `/data/opencode`（L2 数据，checkpoint 就是这个目录）。不挂也行，镜像里这两个目录本来就归 uid 1000。挂的话：空的、属于 root 的目录（刚挂进来的空数据盘）入口脚本会交给 uid 1000，不用谁先去改属主；已经有内容的目录（比如事先放好代码的工作区）要自己对 uid 1000 可写，否则入口脚本拒绝启动并在日志里写明。数据目录下面再挂东西（例如 `/data/opencode/data/opencode/worktree/<名字>`）时，容器运行时会把挂载点上面的各级目录建出来，是 root 的：以 root 启动时入口脚本把它们和数据目录本身交给 uid 1000（第十三轮之前服务在这种排布下起来就退出，打印完「listening on …」那一行之后是 `PermissionDenied … /data/opencode/data/opencode/log`）；以 `--user 1000:1000` 启动时没有 root，这样的排布起不来，别这么挂。
- **时钟**：沙箱的时钟要和控制面同步（差得比 Ticket 时长还多，所有请求都会是 401）。
- **别的都不要**：不需要外网的包，不需要镜像仓库，不需要在容器里装东西，不需要额外的用户或权限。不用指定运行用户：镜像默认 root 启动，入口脚本自己降到 uid 1000；要严格一点就 `--user 1000:1000`。

## 3. 拉起（Docker、containerd、Kubernetes）

```bash
docker load -i innoscale-opencode-runtime-v2.4.3.tar.gz     # 得到 innoscale-opencode-runtime:v2.4.3

docker run -d --name opencode-<沙箱 ID> \
  -e INNOSCALE_RELAY_BASE_URL='http://<Relay 内网地址>/v1' \
  -e INNOSCALE_RELAY_API_KEY='<该沙箱的短时凭证>' \
  -e INNOSCALE_TICKET_PUBLIC_KEY='<控制面的 Ed25519 公钥>' \
  -e INNOSCALE_SANDBOX_ID='<沙箱 ID>' \
  -v <L0 工作区>:/workspace \
  -v <L2 数据目录>:/data/opencode \
  innoscale-opencode-runtime:v2.4.3
```

- **入口**：`tini` → `/usr/local/bin/innoscale-opencode-entrypoint` →（以 `opencode` 重新执行自己）→ 在 `/workspace` 里 `opencode serve --hostname 0.0.0.0 --port 4096`。**不要附加命令或参数**：入口脚本不接参数，收到就以退出码 64 退出并在日志里写明收到了什么（此前是静默忽略）。工作目录不用指定：入口脚本自己进入 `/workspace`，宿主在哪个目录启动它都一样。
- **监听**：容器内 `4096/tcp`（`EXPOSE` 和 `HEALTHCHECK` 都定义在镜像里）。交给控制面的内网地址是 `http://<容器地址>:4096`，只有 Gateway 需要访问它；浏览器永远不直连它。
- **用户**：OpenCode 服务是 `opencode`（uid/gid 1000，无附加组），不能 sudo。容器以镜像默认的 root 启动时，入口脚本在第一条正事上降权；`--user 1000:1000` 启动时容器里没有 root。两种都实测过，服务一样。
- **挂进来的工作区**：要对 uid 1000 可写，因为 agent 的文件工具和 shell 命令都写在这里。空的 root 属目录（新卷）入口脚本自己交给 uid 1000；有内容的目录不改，要事先 `chown -R 1000:1000`（Linux 上）或挂载时指定属主，否则入口脚本拒绝启动。工作区确实是有意只读时加 `-e INNOSCALE_WORKSPACE_READ_ONLY=1`：入口脚本不再检查它可不可写，工作区里的会话照常建、照常对话，但写不了文件，`POST /api/worktree` 也答 400（git 要往只读的仓库里写）。要在可写的检出里工作，得再挂一份可写的克隆到 `/data/opencode/data/opencode/worktree/<名字>`（归 uid 1000），并且注意上游的一个规矩：同一个仓库的克隆算同一个项目，先被解析的那个检出成为项目的主目录，worktree 都从它检出。所以要么沙箱起来后先在克隆里建一个会话（之后 `POST /api/worktree` 只带 `projectID` 就从克隆检出），要么在只读的检出里建过会话之后，请求体带 `"from": "<克隆的路径>"`。官方 App 的新建会话只带 `projectID`。细则和实测在 README 的「只读的工作区」。**能不给只读工作区就不给**，那是给「工作区不可写就拒绝启动」留的一个出口，不是推荐的排布。
- **IPv6**：要同时监听 IPv6，加 `-e INNOSCALE_HOSTNAME=::`（实测服务在 `[::]:4096` 监听，IPv4 照常）。
- **Relay 用私有 CA 的证书**：加 `-e NODE_EXTRA_CA_CERTS=<容器内证书包的路径>`，并把证书包挂进去（实测：Relay 挂在一张私有 CA 签的证书后面时，什么都不设，模型请求到不了 Relay，回合空着、安排重试；把 CA 的证书挂进容器、用这个变量指给它，回合照常完成，shell 工具也照常）。
- **git 身份**：agent 的 `git commit` 默认作者是 `InnoScale Sandbox <sandbox@innoscale.invalid>`；想记成真实用户，加 `-e INNOSCALE_GIT_USER_NAME=… -e INNOSCALE_GIT_USER_EMAIL=…`。
- **模型的大小**：加 `-e INNOSCALE_RELAY_CONTEXT=<上下文窗口>`、`-e INNOSCALE_RELAY_OUTPUT=<最长回复>`，见上一节。
- **加固运行**（可选，平台的安全策略要求时）：实测 `--user 1000:1000 --cap-drop=ALL --security-opt=no-new-privileges --pids-limit=256 --memory=512m` 下一切照常。去掉全部 capability 时要同时给 `--user 1000:1000`：以 root 启动的入口脚本要靠设置所属组的能力（`CAP_SETGID`）把服务换成 uid 1000，没有它就拒绝启动并写明这一点，而不是让服务带着 root 的组运行。根文件系统只读（`--read-only`）也可以，条件是 `/workspace`、`/data/opencode` 是挂载进来的卷，再给 `/tmp`（`--tmpfs /tmp:rw,size=64m,mode=1777`）和 `/home/opencode`（`--tmpfs /home/opencode:rw,size=16m,uid=1000,gid=1000,mode=0700`，git 身份写在这里）各挂一个 tmpfs。
- **停止**：`SIGTERM`。进行中的回合被打断，服务关好数据库。之后对 `/data/opencode` 整目录做 checkpoint。

## 4. 在腾讯云 AGS 上

腾讯云的 Agent 沙箱服务（AGS / Agent Runtime）对自定义镜像有几条约定，这个镜像都照着做了。依据是腾讯的官方文档（《envd 构建 AGS 自定义沙箱镜像》、数据结构、创建沙箱工具、启动沙箱实例、端口访问、网络模式），2026-12-04 读取：

| AGS 的约定 | 这个镜像 |
|---|---|
| 架构 linux/amd64 | 是 |
| 镜像里有可执行的 `/usr/bin/envd`，并且运行着 | 有：腾讯发布的 envd v0.5.14，从它文档指定的镜像里原样拷出。传 `INNOSCALE_ENVD=on` 时由入口脚本启动 |
| 健康检查 `GET /health`，端口 49983 | envd 答 `204`。入口脚本等 OpenCode 服务就绪后才启动它（最多等 10 秒），所以 AGS 把沙箱判为就绪时，运行时也在应答 |
| 镜像里有 `/bin/bash`、`/bin/sh`、`/usr/bin/nice`（SDK 的命令被 envd 包成 `/bin/sh -c 'echo 100 > /proc/$$/oom_score_adj && exec /usr/bin/nice …'` 执行） | 都有；这个包装在本镜像里实测能跑（命令里的 `oom_score_adj` 读出来是 100） |
| 运行沙箱时以工具配置里的启动命令和启动参数为准；即使镜像里有 ENTRYPOINT，也建议在工具里显式填写 | 配置里显式写了 `tini`、`--`、入口脚本三项，和镜像的 ENTRYPOINT 一样，见 4.2 |
| 镜像放在镜像仓库里，按地址拉取 | 已经推到你们账号的个人版镜像仓库：`ccr.ccs.tencentyun.com/innoscale/innoscale-opencode-runtime:v2.4.3`，见 4.1 |

**最短路径（三步）。** 镜像已经在仓库里（4.1），不用再推。

1. 建沙箱工具：请求体照 4.2 的 JSON，尖括号里换成你们的值（控制台里对应的是同样几项，见 4.2 第一条）。
2. 起实例：每个沙箱各不相同的两个值在启动实例时给（4.2 的 `Env` 一条）。
3. 确认：实例到 `RUNNING`；启动日志里有一行以 `innoscale-opencode:` 开头；带 AGS 令牌请求 4096 的 `/api/info`，不带 Ticket 答 `401`（第 5 节）。能聊天还要控制面的 Gateway（4.4）。

只想先看它能不能起来（不接控制面）：`Env` 里 Relay 的地址和凭证随便填一个（运行时启动时不联系 Relay），不给 Ticket 公钥，改给 `OPENCODE_SERVER_PASSWORD=<随便一个口令>`。起来之后 `curl -u opencode:<口令> -H 'X-Access-Token: <AGS 令牌>' https://4096-<实例 ID>.<地域>.tencentags.com/api/info` 答 200。正式使用时不要这样给口令（第 2 节）。

### 4.1 镜像推进仓库

AGS 不能直接导入 tar 文件，只能从仓库拉。**这一版已经推到你们账号（100012702329）的个人版镜像仓库**：

```
ccr.ccs.tencentyun.com/innoscale/innoscale-opencode-runtime:v2.4.3
```

命名空间是 `innoscale`。推送报告的摘要是 `sha256:9c4b79b89a8a0a21d4c8de40e8b11bbbc177df2eef108d2340738dcae19f8aec`，和清单里的 `imageId` 相同（推送它的那台机器用的是 containerd 镜像存储，层原样上传）。推完之后把本地镜像删掉、从仓库拉回来核对过：镜像 ID 是清单里的 `imageId`，可执行文件的哈希是清单里的 `binarySha256`；拉回来的那一份冒烟 90/90（`--no-egress`）。按摘要（`@sha256:…`）和按标签各拉回来一次，都可用；不登录访问仓库答 401，镜像不公开。个人版仓库是用账号的 API 开通的（2026-12-04）；它的登录凭证（账号 ID 加仓库密码）由平台同学保管，AGS 拉镜像不走这个登录，走的是 `RoleArn` 的角色（4.2）。

以后换一个版本、或要推到别的仓库时，命令是下面这几条（以 CCR 个人版为例；企业版 TCR 把域名换成实例自己的域名，`ImageRegistryType` 填 `enterprise`）：

```bash
sha256sum -c innoscale-opencode-runtime-v2.4.3.tar.gz.sha256
docker load -i innoscale-opencode-runtime-v2.4.3.tar.gz
docker login ccr.ccs.tencentyun.com        # 腾讯云控制台「容器镜像服务」里的访问凭证
docker tag innoscale-opencode-runtime:v2.4.3 ccr.ccs.tencentyun.com/innoscale/innoscale-opencode-runtime:v2.4.3
docker push ccr.ccs.tencentyun.com/innoscale/innoscale-opencode-runtime:v2.4.3
```

`docker push` 最后一行里的 `digest: sha256:…` 是不是清单里的 `imageId`（这一版是 `sha256:9c4b79b8…`），看推送的那台机器的 Docker 用哪种镜像存储（`docker info` 里的 `Storage Driver`）：

- `overlayfs`（containerd 镜像存储，新版 Docker 的默认值）：是。推送原样上传打包时的层，摘要不变，推送不改镜像。
- `overlay2`（经典存储，旧版 Docker 的默认值）：不是。加载时层被解压，推送时重新压缩，摘要就变了（实测 Engine 24.0.9 和 28.5.2 推上去都是 `sha256:3654e2438acf…`），镜像内容不变——拉回来显示的 ID 还是清单里的 `configDigest`。这是正常的，不是镜像坏了。

工具配置里的镜像地址写 `ccr.ccs.tencentyun.com/innoscale/innoscale-opencode-runtime:v2.4.3` 最省事；想不怕标签被覆盖，就写 `ccr.ccs.tencentyun.com/innoscale/innoscale-opencode-runtime@sha256:9c4b79b89a8a0a21d4c8de40e8b11bbbc177df2eef108d2340738dcae19f8aec`（带摘要时不写标签；这是这次推送报告的摘要）。换一个仓库或自己重推之后，摘要以那次 `docker push` 报告的为准，不要照抄清单里的 `imageId`。想核对加载或拉回来的是不是这份镜像，有一个和存储方式无关的办法：`docker run --rm --entrypoint sha256sum <镜像> /usr/local/bin/opencode` 打印清单里的 `binarySha256`（`7c057926…`）。

本机在一个本地的镜像仓库上把这一段演练过，两种存储各一遍：这台机器（containerd 存储）推送报告的摘要就是 `imageId`；Docker-in-Docker 里全新的 Engine 24.0.9 和 28.5.2（经典存储）上，从交付文件加载、推送、删掉、拉回来、按 4.2 的方式启动，一路通过（第 7 节）。推到你们的仓库这一步在 2026-12-04 做了（本节开头）；在 TCR 企业版上没有推过。

### 4.2 沙箱工具的配置

`CreateSandboxTool` 的请求体（控制台里是同样几项；`agr tool create --request <文件>` 也用它）。尖括号里换成你们的值：

```json
{
  "ToolName": "innoscale-opencode-v2-4-3",
  "ToolType": "custom",
  "DefaultTimeout": "24h",
  "NetworkConfiguration": {
    "NetworkMode": "VPC",
    "VpcConfig": { "SubnetIds": ["subnet-<子网>"], "SecurityGroupIds": ["sg-<安全组>"] }
  },
  "RoleArn": "qcs::cam::uin/100012702329:roleName/<能拉镜像的角色>",
  "CustomConfiguration": {
    "Image": "ccr.ccs.tencentyun.com/innoscale/innoscale-opencode-runtime:v2.4.3",
    "ImageRegistryType": "personal",
    "Command": ["/usr/bin/tini"],
    "Args": ["--", "/usr/local/bin/innoscale-opencode-entrypoint"],
    "Env": [
      { "Name": "INNOSCALE_RELAY_BASE_URL", "Value": "http://<Relay 地址>/v1" },
      { "Name": "INNOSCALE_TICKET_PUBLIC_KEY", "Value": "<控制面的 Ed25519 公钥>" },
      { "Name": "INNOSCALE_ENVD", "Value": "on" }
    ],
    "Ports": [
      { "Name": "envd", "Port": 49983, "Protocol": "TCP" },
      { "Name": "opencode", "Port": 4096, "Protocol": "TCP" }
    ],
    "Resources": { "CPU": "1000m", "Memory": "2Gi", "Storage": "10Gi" },
    "Probe": {
      "HttpGet": { "Path": "/health", "Port": 49983, "Scheme": "HTTP" },
      "ReadyTimeoutMs": 30000, "ProbeTimeoutMs": 1000, "ProbePeriodMs": 3000,
      "SuccessThreshold": 1, "FailureThreshold": 100
    }
  }
}
```

- **`Command` / `Args`**：沙箱的进程就是这两项接起来：`tini -- 入口脚本`，和镜像的 ENTRYPOINT 一样。控制台里「启动命令」填 `/usr/bin/tini`，「启动参数」填两项：`--`、`/usr/local/bin/innoscale-opencode-entrypoint`（每项一个输入框，不要合并成一项）。工作目录不用给：入口脚本自己进入 `/workspace` 再启动服务（见第 1 节）。这和腾讯文档示例的写法（`/bin/bash` 加 `-l -c "/usr/bin/envd > /tmp/envd.log 2>&1 & exec 业务命令"`）不一样，是有意的：示例里 envd 由一条 shell 命令随手拉起，带着容器的全部环境变量；这里 envd 由入口脚本在服务就绪之后启动，启动前先清掉服务密码和 Relay 凭证（4.3）。**不要用 `envd -cmd` 的方式启动**（让 envd 自己执行启动命令）：腾讯文档说那种方式要求镜像里有 `/home/user`（工作目录固定在那里），这个镜像里没有这个目录，也没有按那种方式试过。
- **`Env`**：第 2 节的值加上 `INNOSCALE_ENVD=on`。工具里放每个沙箱都一样的值（Relay 地址、公钥）。`INNOSCALE_RELAY_API_KEY` 和 `INNOSCALE_SANDBOX_ID` 每个沙箱各不相同，在启动实例时给：`StartSandboxInstance` 也接受 `CustomConfiguration`，把 `Image`、`Command`、`Args`、`Env` 原样再写一遍、只换这两个值最稳妥——平台是把实例的和工具的合起来还是以实例的为准，文档没有写明，写全了两样都对。只想先起一个试试，照本节开头的最短路径。Relay 后面的模型窗口不是 200k / 32k 时，再各加一行 `INNOSCALE_RELAY_CONTEXT`、`INNOSCALE_RELAY_OUTPUT`。
- **`Ports`**：49983 必须配（AGS 的管理端口）。4096 是 OpenCode 的端口，平台经 AGS 的接入地址访问它（4.4）。
- **`Probe`**：按腾讯控制台文档《envd 构建 AGS 自定义沙箱镜像》给的值：路径 `/health`、端口 49983、就绪超时 30000 ms、探针周期 3000 ms、失败阈值 100。接口文档里这几个字段没有默认值，示例值是 30000 / 1000 / 1000 / 1 / 3，两份文档在周期和失败阈值上不一样，这里用控制台那份；想按接口文档的示例也可以。
- **`CustomConfiguration` 没有运行用户和工作目录这两项**：接口文档的字段就是上面这些（`Image`、`ImageRegistryType`、`Command`、`Args`、`Env`、`Ports`、`Resources`、`Probe`、`DNSConfig`、`SecurityContext`）。所以沙箱以镜像声明的 root 启动，工作目录由入口脚本自己进入（不用也不必指定）。
- **`Resources`**：这个镜像空闲约 80MB 内存、干活时约 220MB，2 GiB 很宽裕；`Storage` 只能是 `1Gi`、`5Gi`、`10Gi`、`20Gi`。
- **`NetworkConfiguration`**：沙箱只需要能到 Relay。Relay 在 VPC 内网就用 `VPC`，并在 `VpcConfig` 里给子网和安全组（Relay 那边的安全组要放行这个子网）；Relay 在公网就用 `{"NetworkMode": "PUBLIC"}`。`SANDBOX` 没有网络，到不了 Relay，对话会失败。
- **`DefaultTimeout`**：不给是 5 分钟，到点沙箱就被回收。一个对话沙箱要活多久由平台定，最长 24 小时；到期前续期（`agr instance update <实例> --timeout`），或者停机后凭数据目录另起一个。
- **`RoleArn`**：拉私有镜像要一个有权限的角色（腾讯文档的示例叫 `ags-ccr-full`）；挂 COS / CFS 也要。
- **`StorageMounts`**（要保留工作区和数据时）：挂上之后 `/workspace` 和 `/data/opencode` 要对 uid 1000 可写。AGS 默认以 root 启动，空的 root 属目录（新买的数据盘）入口脚本会交给 uid 1000，直接可用；有内容的目录入口脚本不动，要自己对 uid 1000 可写，否则它拒绝启动并在日志里写明。挂载进来之后实际归谁，只能到实机上确认（4.5 第 4 条）。
- **`SecurityContext`**：AGS 默认 `Privileged: true`。这个镜像的服务用不着特权（它以 uid 1000 运行），但在 AGS 上关掉之后 envd 是否一切照常没有验证过，第一次先保持默认，实机验证后再试 `"SecurityContext": {"Privileged": false}`。**不要 `Capabilities.Drop: ["ALL"]`**：入口脚本把服务降到 uid 1000 时要设置所属组，没有这个能力它会拒绝启动并写明原因。

### 4.3 谁以什么身份运行

| 进程 | 身份 |
|---|---|
| OpenCode 服务和它起的每个进程（agent 的 shell、文件工具） | `opencode`，uid 1000 |
| `tini`（PID 1） | root |
| envd（AGS 的管理进程，`INNOSCALE_ENVD=on` 时） | root |

envd 只能是 root。本机实测：它以 `opencode` 运行时，AGS 或 SDK 让它起的每一条命令都失败（`fork/exec /bin/sh: operation not permitted`；初始化前、初始化后指定 `opencode` 为默认用户、在请求里点名用户，都一样，特权容器里也一样），只剩健康检查能用——沙箱能到，登不进去；以 root 运行时一切正常。它拿不到服务密码和 Relay 凭证：入口脚本启动它之前把这两类变量逐个清掉，冒烟在它刚起来时读它的环境变量核对过（读出 14 个变量，没有 `OPENCODE_SERVER_PASSWORD*`、`INNOSCALE_RELAY_*`）。

经 envd 执行的命令**拿不到容器的环境变量**，这是 envd 的规矩（腾讯文档也这样写），本机实测一致：命令只继承 envd 的 `PATH`（`/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`，`opencode` 命令就在里面的 `/usr/local/bin`），按运行的用户另外设置 `HOME`、`USER`、`LOGNAME`，再加上 `/init` 给它的 `envVars` 和这次请求自己带的 `envs`。容器启动时给的四个值和服务密码不会进到命令里。要在命令里用到什么变量，得在 `/init` 的 `envVars` 或每次请求里显式带。

工作目录和身份（本机实测）：`/init` 之前，不带令牌的请求就能执行，以 root 身份、在 `/root` 里；`/init` 给了 `defaultUser` 和 `defaultWorkdir` 之后，带令牌的请求以那个用户的身份、在那个目录里执行，不带令牌是 `401`。`/init` 只给默认用户、不给默认工作目录时，命令落在那个用户的家目录里（`opencode` 是 `/home/opencode`）。

使用上的几条规矩（都是本机按 SDK 的方式实测的）：

- **点名用户只能点 `root` 或 `opencode`**，镜像里只有这两个账号。点名一个不存在的用户（比如 E2B 习惯里的 `user`），命令起不来，文件接口报 `unknown user`；平台初始化时若把默认用户设成一个镜像里没有的账号，之后每条命令都起不来。
- **点名目录只能点存在的目录**，干活用 `/workspace`。`/home/user` 这个镜像里没有（运行用户是 `opencode`，家目录是 `/home/opencode`），点名它的命令起不来。
- E2B 兼容的 SDK（本机读了 `e2b` 2.67.1 的 JS 和 Python 源码）对着 envd 0.4.0 之后的版本不点名用户、也不点名目录，所以 `commands.run("…")` 落在 root、`/root` 里，能正常执行。
- **文件接口**：读和写都通。上传的文件归 `username` 点名的那个人，不点名归 root——归 root 的文件 OpenCode 服务（uid 1000）读得了、改不了。要让运行时能改，上传时点名 `opencode`（`sandbox.files.write(路径, 内容, user="opencode")`），或者传完执行一次 `chown -R 1000:1000 /workspace`。父目录不存在会自动建。这一版的 envd 不支持列目录（`GET /files` 指到目录答 400）。

所以经 AGS 进沙箱的命令（SDK 的 `commands.run`、控制台登录沙箱、文件接口）**默认以 root 运行**。AGS 初始化沙箱时（`/init`）如果指定 `opencode` 为默认用户，就以 uid 1000 运行——本机实测两种都行，AGS 实际传的是什么要到实机上看。要注意的一点：以 root 写进 `/workspace` 的文件归 root，OpenCode 服务（uid 1000）改不了它们。要往工作区里放文件，以 `opencode` 的身份放，或者放完执行一次 `chown -R 1000:1000 /workspace`。

### 4.4 平台怎么连到沙箱里的 OpenCode

按 AGS「端口访问」的规则，沙箱里 4096 端口的地址是 `https://4096-<沙箱实例 ID>.<地域>.tencentags.com`（也支持 http 和 ws），请求头带沙箱的访问令牌 `X-Access-Token`。控制面的 Gateway 把浏览器发来的 `/api/opencode/api/<路由>` 转发到 `<这个地址>/api/<路由>`，每请求签一张 Ticket（README 的「Runtime Ticket」）。要点：

- 只有 Gateway 访问这个地址；AGS 的访问令牌和这个地址都不下发到浏览器。AGS 的令牌不止能访问 4096：拿着它就能经 envd 以 root 在沙箱里执行命令、读写任何文件，包括放着 Relay 凭证的运行时配置（本机实测）。所以它只能留在平台手里。
- 实例的 `AuthMode` 保持 `TOKEN`（默认）之类要令牌的值，不要 `NONE` 或 `PUBLIC`：那是把 4096 变成不验 AGS 令牌的入口，而 AGS 的接入域名在公网上（后面还有 Ticket 这一层，但没有理由开）。
- 对话是 SSE 流式响应，Gateway 要原样流式转发，读超时不要短于一轮对话。
- 实例 `RUNNING` 说明 envd 已应答。这个镜像里 envd 在 OpenCode 服务就绪之后才启动，所以 `RUNNING` 时运行时也在应答（服务 10 秒内起不来的情况除外，那时看启动日志）。想确认，照第 5 节：带 AGS 令牌、不带 Ticket 请求 `/api/info`，应答 `401`。

### 4.5 要在 AGS 实机上确认的

本机没有 AGS 的账号，下面这些只能到实机上验证。每一条写了怎么验、不对时怎么办：

1. **推仓库、拉镜像、实例到 `RUNNING`。** 起不来时先看控制台里这个实例的启动日志：入口脚本以退出码 64 退出时，最后一行以 `innoscale-opencode:` 开头，写明缺哪个变量或哪个目录不可写（第 6 节）。
2. **AGS 以哪个用户执行启动命令。** 镜像声明的是 root。以 root 执行时 envd 是 root，AGS 的登录和命令都可用；以 uid 1000 执行时服务照常，但 envd 起不了命令。看启动日志那一行末尾：`envd on port 49983 once the server answers, as root` 是前一种，`…, as uid 1000` 是后一种。
3. **AGS 调 `/init` 的时机、默认用户和默认工作目录。** 在 AGS 的登录终端里执行 `id` 和 `pwd`：是 root 还是 uid 1000，在 `/root`、`/workspace` 还是别处。是 root 时往工作区写文件要留神 4.3 说的问题。如果登录进去默认落在 `/home/user`，或者默认以 `user` 身份执行（镜像里没有这两样，命令会起不来），把现象告诉我，我在镜像里补上。这个镜像里 envd 比容器晚约 1 秒开始监听（入口脚本等 OpenCode 服务就绪后才启动它）；AGS 在 envd 还没监听时就调 `/init`、并且不重试的话，实例会停在启动中——遇到这种情况告诉我，可以改成 envd 先启动。
4. **挂载的可写性和属主。** 挂上 COS / CFS 之后实例能不能到 `RUNNING`。空的新盘应该直接可用（入口脚本把空的 root 属目录交给 uid 1000）；不能、日志说 `/workspace is not writable by uid 1000` 时，说明挂载进来的目录里有东西且归 root，或者卷不让改属主：让挂载对 uid 1000 可写；工作区确实只读的话加 `INNOSCALE_WORKSPACE_READ_ONLY=1`（数据目录必须可写；只读工作区下 App 建不了 worktree，要另挂一份可写的克隆，细则和实测见 README 的「只读的工作区」——能挂成可写的工作区就别走这条路）。告诉我，镜像这边可以配合改。
5. **经接入域名的流式转发。** 经 Gateway 发一条消息，看回复是不是逐字到达、到完。
6. **网络与时钟。** 发消息后转约 90 秒才失败、错误 `provider.transport`，是沙箱到不了 Relay；所有请求都是 401，先看时钟是否同步（第 6 节）。
7. **停止实例时是不是先发 `SIGTERM`。** 是的话数据目录是完整的，可以照常做 checkpoint；直接 `SIGKILL` 的话要靠 SQLite 自己恢复，验证一次恢复后的会话和消息都在。

## 5. 怎么确认它好了

1. 日志里有一行：`innoscale-opencode: pin v2.4.3, OpenCode 2.4.3, listening on 0.0.0.0:4096, workspace /workspace, Relay <地址>, tickets accepted, password made up by the server, model innoscale-relay with a context of 200000 tokens and an output limit of 32000, provider lockdown in /etc/opencode/opencode.json, root's, and in the runtime user's own configuration, CORS origins 0, server user opencode (uid 1000), envd off`。模型 ID 和两个上限是运行时实际采用的，传了 `INNOSCALE_RELAY_CONTEXT` / `INNOSCALE_RELAY_OUTPUT` 的在这里核对；`provider lockdown in …` 说明「只启用 Relay」这条限制写在哪几份文档里（以 root 启动时有一份属于 root 的；写成 `… only, which the agent can rewrite` 就是只有 agent 改得动的那一份；后面跟着 `beside a document of the host's in …` 是 Broker 挂了自己的文档，见 README）；`CORS origins N` 是放行的跨域来源个数；`server user` 说明服务以 uid 1000 运行；末尾的 `envd off` 或 `envd on port 49983 once the server answers, as root` 说明 AGS 的管理进程开没开、以谁运行。这一行之后服务才启动，就绪以下一条为准。本机实测从容器启动到开始监听 0.9–2 秒（不联网时也是）。
2. `GET http://<容器地址>:4096/api/info` 不带凭证答 `401`——这恰恰说明服务在了。带一张 Ticket 答 `200`，正文里 `"version":"2.4.3"`。在 AGS 上把地址换成 4.4 里的接入地址，并带 AGS 的访问令牌。再问一次 `GET …/api/model`（带同一张 Ticket）：只有 Relay 的那一个模型；刚起来时它先答一个空列表，半秒后再问就有了，不必等它。
3. Docker 的健康检查（镜像自带，30 秒一次）变成 `healthy`。在 AGS 上对应的是实例状态 `RUNNING`（49983 上的 `/health`）。

## 6. 出问题看哪里

| 现象 | 原因和做法 |
|---|---|
| 容器立刻退出，退出码 64 | 日志最后一行以 `innoscale-opencode:` 开头，写明缺哪个变量、哪个目录不可写、哪个文件读不到、或公钥不是 Ed25519。照它说的补 |
| 容器立刻退出，退出码 64，日志说 `this entrypoint takes no arguments` | 启动命令后面附加了参数（入口脚本不接参数）：去掉 |
| 容器立刻退出，退出码 64，日志说 `… is not writable by uid 1000, and the server writes under it`，目录在 `/data/opencode` 下面 | 数据目录下面挂了卷（比如 worktree 根下的克隆），挂载点上面的目录是容器运行时建的、属于 root，而容器不是以 root 启动的：以 root 启动（入口脚本会把它们交给 uid 1000），或别在数据目录下面挂东西 |
| 日志里有一条 `warning: a document of the host's is mounted at /etc/opencode/opencode.jsonc, which upstream reads after every other document` | Broker 的文档挂在了 `opencode.jsonc`，它压过入口脚本那份「只启用 Relay」的文档。要保留镜像的这条限制，把文档挂到 `opencode.json` |
| 容器立刻退出，退出码 64，日志说 `set INNOSCALE_PERMISSIONS to a JSON array of …`（或 `INNOSCALE_POLICIES`） | 规则变量不是 `[{ action, resource, effect }]` 的数组，或某一条的三个字段不都是字符串、`effect` 不是 `allow` / `ask` / `deny` 之一：照它说的改。第十四轮之前这种规则被上游悄悄丢掉，控制面以为设上了 |
| 容器在 Docker 里一直是 `unhealthy`，可服务明明在应答（能聊天） | 传了密码、密码文件是 Windows 行尾（带回车）：这一版的健康检查会去掉回车。还是 `unhealthy` 时，进容器执行一次 `/usr/local/bin/innoscale-opencode-healthcheck` 看它说什么 |
| 日志里有一条 `warning: /data/opencode/data/opencode/worktree/<名字> is not writable by uid 1000` | 挂在 worktree 根下的克隆不归 uid 1000 可写：那里的会话能读不能写、建不了 worktree。把那个卷交给 uid 1000 |
| 起来了，但所有请求都是 401 | Ticket 的问题：沙箱时钟不同步导致过期；签名密钥和 `INNOSCALE_TICKET_PUBLIC_KEY` 不是一对；Ticket 里的 `sandboxId` 和 `INNOSCALE_SANDBOX_ID` 不一样；或者签得太久（`exp` 在一小时之后，运行时拒收） |
| 能聊天，发消息后转约 90 秒才失败，错误 `provider.transport` | 沙箱到不了 Relay：网络或地址不对。运行时对一时的故障重试 10 次（约 90 秒）才放弃 |
| 发消息很快失败，错误 `provider.auth`，正文是 Relay 说的话 | Relay 拒绝了这个凭证：`INNOSCALE_RELAY_API_KEY` 过期或不对 |
| 页面能开、能聊天，agent 写某个目录报错 | 那个工作区子目录对 uid 1000 不可写（工作区根目录不可写的话入口脚本已经拒绝启动了）：检查挂进来的目录的属主和权限。经 AGS 以 root 写进去的文件就是这样 |
| 新建会话后马上发送，弹出「请选择智能体和模型」，消息还在输入框里 | 上游 App v2.4.3 自己的一处竞态：草稿页还没问到这个位置的模型和智能体时就按了回车。再按一次回车就发出去了，不丢字。细则和实测见 README 的「官方 App 怎么嵌」 |
| App 的模型列表里只有 Relay 的一个模型 | 有意的：镜像只启用 Relay 这一个 provider。OpenCode 自带的免密钥公网模型在沙箱里被禁用，也不进模型目录 |
| 发消息报「Model unavailable: opencode/…」，模型选的是 OpenCode 自己的模型 | 只会出现在这一处修复之前的镜像上（第十四轮之前：新会话问到模型列表的那一刻，恰逢运行时把 OpenCode 自带的免密钥模型列出了约五分之一秒，App 就选中了其中一个）。这一版的列表里没有它们；重新加载页面可恢复。出现了就说明镜像不是这一版，核对 `binarySha256` 和镜像 ID |
| 长对话进行到某一轮失败，Relay 那边报上下文过长 | `INNOSCALE_RELAY_CONTEXT` 比真实模型的窗口大：按真实的窗口填，再起沙箱。启动日志的最后一行写着运行时当前用的两个数 |
| 容器立刻退出，退出码 64，日志说 `set INNOSCALE_RELAY_CONTEXT to …` | 这两个变量要填正整数（token 数） |
| 容器立刻退出，退出码 64，日志说 `started as root without the capability to change group` | 主机去掉了 root 的全部 capability（`--cap-drop=ALL`）却以 root 启动：加 `--user 1000:1000` |
| 容器立刻退出，退出码 64，日志说 `this image has no /usr/bin/envd` | `INNOSCALE_ENVD=on` 用在了没带 envd 的构建上（第九轮之前的镜像）。用这一版 |
| AGS 上实例起不来、停在启动中 | 看实例的启动日志（第 1 行的退出码 64 那一类）；日志里什么都没有时，多半是启动命令写错了：照 4.2 填成 `/usr/bin/tini`，加参数 `--` 和 `/usr/local/bin/innoscale-opencode-entrypoint`（参数各占一项，不要合并）。再不对，是 4.5 第 3 条说的时机问题 |
| AGS 里登录沙箱后每条命令都报 `fork/exec /bin/sh: operation not permitted` | envd 不是以 root 运行的：实例不是以 root 启动的。看启动日志末尾是 `as root` 还是 `as uid 1000`（4.5 第 2 条） |
| 经 AGS 执行的命令没有任何输出就结束；文件接口报 `unknown user` | 点名的用户或目录在镜像里不存在：用户用 `root` 或 `opencode`，目录用 `/workspace`（4.3） |
| 经 AGS 传进工作区的文件，OpenCode 改不了 | 文件归 root：上传时点名 `opencode`，或者传完执行 `chown -R 1000:1000 /workspace`（4.3） |
| 沙箱起来 5 分钟后被回收 | AGS 的 `DefaultTimeout` 不给就是 5 分钟（4.2） |
| `git commit` 的作者是 `InnoScale Sandbox` | 镜像的默认身份，见上 |

## 7. 实测记录（本机，Docker Desktop 4.101 / Engine 29.10，Windows）

这一版镜像（`sha256:9c4b79b8…`）上做的全部测量，2026-12-04。冒烟是仓库里的 `pin.mjs smoke`（91 项检查，不传密码时 90 项；沙箱出不去的网络里换一项：多 `network`，少要发布端口的 PORT/CORS 那一项），端到端是 `pin.mjs e2e`（无头的 Chrome 走官方 App，经一个照控制面 Gateway 的做法写的 mock Gateway），模型是本机的 mock Relay，没有用任何真实的模型或密钥。

| 测的是什么 | 结果 |
|---|---|
| 冒烟，交付镜像，四种给凭证的方式（不传密码 + 凭证经文件、不传密码 + 凭证经变量、密码经文件、密码经变量） | 依次是 90/90、89/89、91/91、89/89 |
| 冒烟，`--no-egress`（沙箱只挂在一个出不去的网络上），两种方式 | 两次分别是 90/90 和 89/89（多一项 `network`，少一项要发布端口的 PORT/CORS） |
| 冒烟，离线构建的镜像，两种方式 | 两次分别是 89/89 和 91/91 |
| 反例：拿这一轮修复之前的镜像（第十三轮的，`567aedc790be…`）跑同一套冒烟 | 82/91，挂的 9 项正是这一轮补的：`startup` 3 项（规则形状不对时没有拒绝、交接用的变量从环境传入时启动那一行说错、带回车的密码文件让健康检查一直答不上）、`config` 5 项（读写目录里 Broker 的文档被入口脚本替换、两个名字都挂了时启动那一行只写一个目录，以及入口脚本的文档里带着 Relay 凭证的三项）、`models` 1 项（模型列表里出现了 OpenCode 自带的免密钥模型）。只差最后一处改动（关掉 OpenCode 自带的免密钥模型）的镜像（`659d3878e594…`）是 90/91，挂的一项正是为它新加的；逐项见 [README.md](./README.md)「状态」里的反例 |
| 更早的反例（留着对照） | 第十二轮的镜像（九个补丁，入口脚本还没有属于 root 的文档）65/83，挂的 18 项正是第十三轮补的：`build` 1 项（补丁系列不同）、`startup` 10 项、`config` 4 项（其中一项是 agent 改写配置被读到之后 11 个免密钥模型回来了）、`perimeter` 2 项和 `address` 1 项（补丁 0010）；第九轮修复之前的镜像 56/62，挂的 6 项正是那一轮补的（启动日志里的服务用户、root 去掉全部 capability 时拒绝启动、从 `/` 启动时请求落在工作区、空的 root 属目录交给 uid 1000、envd 的环境变量）；只差「启动 envd 前清掉 Relay 变量」这一处的镜像 61/62，挂的一项正是读 envd 环境变量的那一项（读出 `INNOSCALE_RELAY_*` 三个变量） |
| 浏览器端到端 | 交付镜像 16/16；`--no-egress` 17/17；离线构建的镜像 16/16。三次经 Gateway 的请求是 244 / 253 / 261 个，全部是声明过的接口；浏览器收发的全部内容里没有沙箱的地址、Relay 凭证和服务密码 |
| 交付文件 | 标签删掉、只从 tar.gz `docker load` 回来的镜像 ID 与清单一致；加载回来的镜像冒烟 91/91（断网、带密码）；从本机的镜像仓库拉回来的那一份也冒烟 90/90（`--no-egress`） |
| 另外的引擎（Docker-in-Docker，Engine 24.0.9 和 28.5.2） | 交付文件加载，按 Broker 的方式在完全没有网络的容器里启动：`/api/info` 不带凭证答 401，envd 的 `/health` 答 204，进程属主和 4.3 的表一样；containerd 自己（v1.7.13 和 v1.7.28）导入同一份文件并运行 `opencode --version`，都是 `v2.4.3` |
| 照沙箱同学的路走一遍（4.1、4.2、第 4 节开头的快速试法） | 在两台全新的引擎上（Docker-in-Docker，Engine 24.0.9 和 28.5.2，经典存储，引擎里一个镜像都没有）：交付文件是引擎拿到的唯一输入。`sha256sum -c` 通过；`docker load` 得到 `innoscale-opencode-runtime:v2.4.3`；推到本机的仓库、删掉、拉回来是同一个镜像，可执行文件的哈希是清单里的 `binarySha256`；按工具配置的 `Command` + `Args` 在 `/` 里启动，从沙箱外面看：运行时先应答 `/api/info` 401（启动后 0.4–0.9 秒），envd 再过 0.1–0.2 秒应答 `/health` 204（所以沙箱判为就绪时运行时已在应答）；快速试法 `curl -u opencode:<口令> …/api/info` 答 200、`version` 是 `2.4.3`；envd 的 `/init` 两种写法都答 204，之后经它执行的命令（带 SDK 的包装）都以 0 退出，包装里的 `oom_score_adj` 读出 100，指定默认用户 `opencode` 时命令以 uid 1000 在 `/workspace` 里运行；tini 和 envd 是 root，运行时是 uid 1000。再给四个真值、完全不联网（只有 `lo`）：运行时起来、答 401，envd 答 204，一张为这个沙箱签的 Ticket 答 200；从沙箱里请求公网地址不通。每台 21 项，都通过。脚本是仓库外的一次性演练，没有留在仓库里 |
| 推仓库 | 在本机的镜像仓库上，两种存储各一遍。这台机器（containerd 存储）：`docker push` 报告的摘要就是清单里的 `imageId`（`sha256:9c4b79b89a8a…`）；删掉本地镜像再从仓库拉回来是同一个镜像，拉回来的那一份冒烟 90/90（`--no-egress`）。全新的 Engine 24.0.9 和 28.5.2（经典存储，Docker-in-Docker）：推上去的摘要是另一个（`sha256:3654e2438acf…`，层重新压缩，见 4.1），按标签和按摘要各拉回来一次，都是加载时的那个镜像，之后按 4.2 的方式启动一路通过（上一行）。推上去的是标准的 OCI 镜像（单平台清单、gzip 层），声明 amd64、linux、用户 root、ENTRYPOINT `tini -- 入口脚本`。2026-12-04 又推到了你们账号的个人版镜像仓库（`ccr.ccs.tencentyun.com/innoscale/innoscale-opencode-runtime:v2.4.3`，从这台机器推，125 秒）：仓库登记的摘要是 `sha256:9c4b79b8…`（就是 `imageId`）、配置摘要是清单里的 `configDigest`、amd64/linux、212 MB；推完把本地镜像删掉，按摘要和按标签各拉回来一次，镜像 ID 和可执行文件的哈希都与清单一致，拉回来的那一份冒烟 90/90（`--no-egress`）；不登录访问仓库答 401 |
| 按 AGS 的做法排演 | 不用镜像的 ENTRYPOINT，按工具配置的 `Command` + `Args`、在 `/` 里启动：OpenCode 服务 0.5–0.9 秒应答 `/api/info`（不带凭证 401），envd 再过约 0.2 秒从容器外应答 `/health`（204）。平台初始化的三种写法（只给令牌；给令牌和默认用户 `opencode`；再加默认工作目录 `/workspace`）之后，经 envd 的命令分别落在 `/root`（root）、`/home/opencode`（uid 1000）、`/workspace`（uid 1000）；SDK 的包装（`oom_score_adj` 加 `nice`）能跑，读出 100；文件读和写都通；`SIGTERM` 停得下来。4.3 的几条规矩就是这一轮量出来的 |
| 工作目录 | 以 `--workdir /` 启动：服务在 `/workspace` 里，`/api/location` 和不带目录新建的会话都给 `/workspace` |
| 空的 root 属目录 | 以 root 启动、工作区或数据目录的上级是空的 root 属目录（tmpfs 和命名卷两种都试过）：变成 `1000:1000`，uid 1000 能写，冒烟全过；以 uid 1000 启动：拒绝启动，日志说明原因。目录里有东西（放了一个文件的 root 属卷）就不动它，照旧拒绝启动，卷的内容原样 |
| 加固和只读（第 3 节「加固运行」） | 六种配置各走一轮真实对话（读文件工具，和一条写了文件的 shell 命令）：镜像默认；`--user 1000:1000 --cap-drop=ALL --security-opt=no-new-privileges --pids-limit=256 --memory=512m`；只读根文件系统加第 3 节的三个 tmpfs；后两者合起来；root 加只读根文件系统（两个目录是 uid 1000 的卷）；root 加 `--cap-drop=ALL`。最后一种按说明拒绝启动（退出码 64），其余五种对话和工具都正常 |
| envd（4.3） | 以 root 运行：`/health` 204、能执行命令，环境变量 14 个，没有服务密码，也没有 Relay 的任何变量。以 `opencode` 运行：每条命令都失败。经它执行的命令拿不到容器的环境变量 |
| 启动和资源 | 从 `docker run` 到开始监听 0.9–1.1 秒（不联网时也是）；空闲内存 80–83 MiB；四轮对话（工具链、读文件、shell、纯回复）期间峰值 227–230 MiB；CPU 峰值 3.7% |
| 镜像内容 | 逐项查过：没有构建留下的源码树和缓存，没有证书或密钥文件，没有 `sudo`；AGS 要求的二进制都在（`/bin/bash`、`/bin/sh`、`/usr/bin/nice`、`/usr/bin/envd`），`/usr/bin/tini` 是 PID 1 |
| 测试 | 构建镜像时跑了补丁自带的测试（围栏 6 项、验票 5 项、会话统计 4 项，全过）；上游服务端的全部测试（235 项：234 通过、1 项跳过）在这一轮补丁最后一次改动之后跑过；工具自身的单测 105 项，和仓库根目录的 lint、test、tsc、build 的结果记在 [README.md](./README.md) 的「状态」里 |
| 离线构建（需求 F2） | 本机在 `--network=none` 下用离线包构建：`opencode` 可执行文件与在线构建逐字节相同（sha256 `7c057926209cb716e8c…`），入口脚本相同，官方 App 的内容哈希相同；镜像 ID 不同（每一次构建都不同，原因见 [README.md](./README.md) 的「离线构建」）。在两台全新的引擎上（Docker-in-Docker，Engine 24.0.9 和 28.5.2：没有任何镜像、没有构建缓存、`--network=none`）各用同一个离线包构建一次：都成功，可执行文件和入口脚本的哈希都与本机相同，层摘要和镜像 ID 与本机的离线镜像不同。离线构建的镜像冒烟 89/89 和 91/91（两种凭证方式）、浏览器端到端 16/16 |

**没有验证的**：腾讯云 AGS 实机（4.5 的清单）、真实的控制面 Gateway、真实的 Relay 和模型。上面凡是写「实测」的都是在 Docker Engine 29 上做的；「另外的引擎」那一行是在 Docker-in-Docker 里做的。

## 8. 请沙箱同学确认的几件事

1. 镜像仓库：现在在你们账号的个人版镜像仓库里（4.1）。要换到 TCR 企业版或别的命名空间的话告诉平台同学，重推一次即可；个人版仓库的登录凭证（账号 ID 加密码）也向平台同学要。
2. L0 和 L2 怎么挂进 AGS 的沙箱（COS、CFS 还是别的），挂进来之后 uid 1000 能不能写（4.5 第 4 条）。
3. Relay 在 VPC 内网还是公网；AGS 实例所在的子网和安全组。
4. AGS 访问令牌由谁保管：Gateway 要用它访问 4096，它不下发给浏览器（4.4）。
5. 第 4.5 节的七条实机验证结果，尤其是第 2、3、7 条。
