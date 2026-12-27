# InnoScale

<p align="center">
  <img src="site/logos/20260316-112548.png" alt="InnoScale Logo" width="200" />
</p>

<p align="center">
  <b>A self-hosted research workspace for cited answers, paper study, scientific skills, and research execution.</b>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache%202.0-blue.svg" alt="Apache 2.0 License"></a>
  <a href="https://github.com/SpectrAI-Initiative/InnoScale/stargazers"><img src="https://img.shields.io/github/stars/SpectrAI-Initiative/InnoScale?style=flat&logo=github" alt="GitHub Stars"></a>
  <a href="https://github.com/SpectrAI-Initiative/InnoScale/issues"><img src="https://img.shields.io/github/issues/SpectrAI-Initiative/InnoScale" alt="GitHub Issues"></a>
</p>

<p align="center">
  <b>English</b> · <a href="README_CN.md">简体中文</a>
</p>

<p align="center">
  <a href="#highlights">Highlights</a> · <a href="#using-InnoScale">How to use</a> · <a href="#get-started">Get started</a> · <a href="docs/README.md">Documentation</a> · <a href="#community">Community</a>
</p>

InnoScale keeps project files, conversations, literature searches and research tasks in one workspace. Start a task, switch to another conversation, then return to check progress and review the results.

<p align="center">
  <img src="public/innoscale-flow.png" alt="InnoScale Workflow" width="800" />
</p>

<a id="highlights"></a>

## Highlights

- **Workspaces and conversations.** Organize files by project and keep a separate conversation history for each task.
- **Literature and skills.** Open the library or skill catalog from your workspace. Available tools depend on the deployed runtime and connected services.
- **Research tasks.** Start a research task from the sidebar, review its progress and bring follow-up questions back to the conversation.
- **Hosts and usage.** Check running tasks, host capacity and settled usage. Synced history stays available after you release a host.

<a id="using-InnoScale"></a>

## How to use it

1. Sign in, create or select a workspace and start a conversation.
2. Choose the material to analyze and describe the result you need. Review tool requests before granting permission.
3. Switch conversations in the sidebar. Return to the original conversation to inspect replies, tool output and generated files.

<a id="get-started"></a>

## Get started

Start with the [documentation guide](docs/README.md) and [local setup](docs/ops/开发说明.md#从零开始本地开发) to prepare Docker, cloud access and credentials. Run `.\scripts\docker-up-local.ps1` on Windows or `./scripts/docker-up-local.sh` on macOS or Linux, then open the [local workspace](http://127.0.0.1:3000).

The local stack connects to Daily MySQL, Keycloak and COS. Pre-production shares production data. Review the [environment boundaries](docs/ops/开发说明.md#环境对照) and [acceptance scenarios](docs/acceptance/对话生命周期验收.md) before releasing changes.

[CI dashboard](https://ci.innoscale.cn/) · [Pre-production releases](docs/ops/开发说明.md#发布到预发) · [Production cutover and rollback](docs/ops/开发说明.md#线上部署)

<a id="community"></a>

## Community

Bugs and feature requests belong in [GitHub Issues](https://github.com/SpectrAI-Initiative/InnoScale/issues). For direct conversation, join the Feishu or WeChat group below.

<p align="center">
  <a href="#community">
    <img src="site/social/飞书体验群.png" alt="Join Feishu Community" width="200" />
  </a>
  &nbsp;&nbsp;&nbsp;&nbsp;
  <a href="#community">
    <img src="site/social/微信体验群.jpg" alt="Join WeChat Community" width="200" />
  </a>
  <br/>
  <sub>Scan to join the Feishu or WeChat group</sub>
</p>

## Project information

- **License** — Apache-2.0, see `LICENSE`
- **Repository** — https://github.com/SpectrAI-Initiative/InnoScale
