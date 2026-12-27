# InnoScale

<p align="center">
  <img src="site/logos/20260316-112548.png" alt="InnoScale Logo" width="200" />
</p>

<p align="center">
  <b>可自托管的研究工作台，用于有依据的问答、论文研读、科学技能调用与研究执行。</b>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache%202.0-blue.svg" alt="Apache 2.0 License"></a>
  <a href="https://github.com/SpectrAI-Initiative/InnoScale/stargazers"><img src="https://img.shields.io/github/stars/SpectrAI-Initiative/InnoScale?style=flat&logo=github" alt="GitHub Stars"></a>
  <a href="https://github.com/SpectrAI-Initiative/InnoScale/issues"><img src="https://img.shields.io/github/issues/SpectrAI-Initiative/InnoScale" alt="GitHub Issues"></a>
</p>

<p align="center">
  <a href="README.md">English</a> · <b>简体中文</b>
</p>

<p align="center">
  <a href="#highlights">产品亮点</a> · <a href="#using-InnoScale">如何使用</a> · <a href="#get-started">开始使用</a> · <a href="docs/README.md">开发文档</a> · <a href="#community">社区</a>
</p>

在 InnoScale 中，可以围绕同一个工作区的文件开展多段对话，检索文献、调用科研工具，并在任务运行时切换到其他对话。回到原会话后可以查看进度和已同步的结果。

<p align="center">
  <img src="public/innoscale-flow.png" alt="InnoScale 工作流" width="800" />
</p>

<a id="highlights"></a>

## 产品亮点

- **工作区与对话**。按项目整理文件和会话，同一工作区下的多段对话分别保留上下文。
- **文献与技能**。从工作区进入文献库或技能库，查找材料和可用工具。工具可用性取决于部署的运行时和外部服务。
- **研究任务**。在侧栏创建研究任务，查看过程和结果，返回对话继续追问。
- **主机与用量**。查看运行中的任务、主机名额和已结算用量。释放空闲主机后仍可阅读已同步的历史。

<a id="using-InnoScale"></a>

## 如何使用

1. 登录后创建或选择工作区，打开一条新对话。
2. 选择需要分析的材料，说明问题和预期结果。遇到工具审批时，先核对请求内容再决定是否允许。
3. 从侧栏切到另一条对话，再回到原会话查看回复、工具输出和生成的文件。

<a id="get-started"></a>

## 开始使用

首次开发请从[文档导航](docs/README.md)进入，按[本地开发](docs/ops/开发说明.md#从零开始本地开发)准备 Docker、云服务访问权限和密钥。Windows 运行 `.\scripts\docker-up-local.ps1`，macOS 或 Linux 运行 `./scripts/docker-up-local.sh`，然后打开 [本地工作台](http://127.0.0.1:3000)。

本地应用连接 Daily 的 MySQL、Keycloak 和 COS。预发与生产共享业务数据，发布前请查看[环境对照](docs/ops/开发说明.md#环境对照)和[验收步骤](docs/acceptance/对话生命周期验收.md)。

[CI 工作台](https://ci.innoscale.cn/) · [预发流程](docs/ops/开发说明.md#发布到预发) · [生产切流与回滚](docs/ops/开发说明.md#线上部署)

<a id="community"></a>

## 社区

缺陷与功能建议请提交到 [GitHub Issues](https://github.com/SpectrAI-Initiative/InnoScale/issues)。如需直接交流，可加入下方飞书或微信群。

<p align="center">
  <a href="#community">
    <img src="site/social/飞书体验群.png" alt="加入飞书体验群" width="200" />
  </a>
  &nbsp;&nbsp;&nbsp;&nbsp;
  <a href="#community">
    <img src="site/social/微信体验群.jpg" alt="加入微信体验群" width="200" />
  </a>
  <br/>
  <sub>扫码加入飞书或微信群</sub>
</p>

## 项目信息

- **许可证** — Apache-2.0，见 `LICENSE`
- **仓库** — https://github.com/SpectrAI-Initiative/InnoScale
