# IM Superagent

**在一个 DeepSeek Harness（DSH）插件包内，融合多源头个人 IM 协同工作台、统一长期记忆中心与 Superagent 原生工单编排底座。**

安装包、Cordis 主入口与面板 ID 保持为 `dsh-superagent`。当前为研究原型，部署前请审查安全边界、权限与数据目录。

> 📖 **新手请先阅读**：**[完整入门安装与使用教程](docs/GETTING_STARTED.md)**（涵盖环境准备、首次启动 `58199` 工作台、五步上手、本地 `SKILL.md` 配置与常见排错）

---

## 产品演示 Demo

> **演示视频审核中**：首版 100% 脱敏 M1 完整功能演示视频（覆盖多源头 IM 工作台与分割线拖拽、智能拟稿与三分流矫正、409 安全门禁/演练模式/一键放行/急停/回复目录、统一记忆中心与 Steward 整理回滚、人设指令与本地 `SKILL.md` 渐进式披露、以及原生控制台融合）已录制完毕，待 Owner 审核通过后正式嵌入本节。

---

## 核心特性

- **多源头 IM 工作台（首页即 IM → 钉钉）**：1:1 桌面消息协同布局，支持双流实时入站、按需历史浏览、4 条拖拽分割线双击复位与右侧抽屉；左侧 IM 源头轨当前激活钉钉，飞书个人 IM 诚实标注为 `规划中`（与飞书机器人事件源解耦）。
- **智能拟稿与三分流矫正**：在消息流中就地生成拟稿卡片，透明展示参考记忆版本与按需调用的技能微标；矫正反馈自动分流为「仅修正本条」「沉淀为长期规矩」或「写入背景记忆」，不确定场景主动求助主人。
- **默认拒绝外发与多层门禁**：人工审批密钥解锁、同源 Cookie + `X-IM-Panel-Proof` + 30 秒一次性 `grant`、**409 安全门禁拦截**、**安全演练模式（`drill`）**、单会话**一键放行**、顶部红色**急停（E-Stop）**与**回复目录**审计。
- **顶层统一「记忆」中心**：管理 `shared` / `dingtalk:default` / `conv:<id>` 三级作用域的**工作规矩**、**背景记忆**与**版本快照**；Steward 仅整理背景笔记与索引，严禁触碰规矩目录，支持快照一键回滚与脱敏注入预览。
- **人设指令与本地 `SKILL.md` 渐进式披露**：工作台设置抽屉同步编辑账号人设提示词并引用本地 `SKILL.md`（仅存路径与 Frontmatter 元数据）；拟稿上下文仅注入 `<available-skills>` 名称与简介，Worker 按需只读加载正文（单次最多 2 个）。
- **原生 6 页签编排底座**：无缝衔接顶栏 **概览 / 来源 / 触发 / 评估 / 执行 / 设置**，继续支持 GitHub 与飞书机器人事件源的工单治理（开发者接口详见 [M1-A 接口与升级说明](docs/IM_API.md)）。

---

## 快速命令速查

需要 Node.js `^22.19.0 || >=24.0.0`、pnpm `11.7.0`。

### 1. 离线开发与完整验收（无需 `dws` 账号）

```sh
pnpm install --frozen-lockfile
pnpm verify
pnpm smoke:pack
pnpm e2e
```

### 2. 本机常驻 `58199` 真实宿主（主工作树 `main`）

需已登录的 `dws` 与专用 DSH `0.2.1-alpha.2`。首次部署请按 **[完整入门安装与使用教程](docs/GETTING_STARTED.md)** 或 **[本机运行规范](docs/LOCAL_HOST.md)** 完成专用 profile 初始化，已有配置请直接沿用并确认工作树链接：

```sh
scripts/dsh-im-superagent start
scripts/dsh-im-superagent status
scripts/dsh-im-superagent open
```

通过 `open` 完成 DSH 本机引导认证后，在 <http://127.0.0.1:58199/> 从侧栏进入 **Superagent → IM → 钉钉**。专用宿主接收真实入站并归档，暂停拟稿和记忆抽取，默认禁用模型与其他来源。未经 Owner 明确授权与安全目标，禁止操作真实发信及发送授权接口。

变更后同端口安全重启并保留 `~/.dsh/data/dsh-im-superagent/{state,memory,runtime}`：

```sh
pnpm verify && scripts/dsh-im-superagent restart
```

---

## 多需求隔离协作与主线同步

每个需求先 `git fetch origin`，从最新 `origin/main` 检出独立分支与 worktree（示例分支和路径按需替换）：

```sh
git fetch origin
git worktree add -b feature/example ../im-example origin/main
(cd ../im-example && scripts/dsh-im-superagent env)
```

- 非 `main` 或 linked worktree 默认使用独立端口（`58200–58999`）和独立数据目录（`~/.dsh/data/dsh-im-superagent-worktrees/<hash>`），禁止占用 `58199` 或复用主数据；可用 `--port`、`--data-dir` 覆盖。
- 冻结提交经独立对抗验收通过后提 PR 合入 `main`。Orca 收到目标为 `main` 的 `github.pr_merged` 后，在干净主工作树执行 `scripts/dsh-im-superagent sync-main`（预检用 `sync-main --dry-run`），快进并重部署 `58199`，失败处置见 [本机运行规范](docs/LOCAL_HOST.md)。
- 通用 GitHub / 飞书机器人事件源部署另见 [SETUP](SETUP.md)。

---

## 验证门禁与设计文档

`pnpm guard` 单独运行静态守卫；`pnpm verify` 顺序运行类型检查、守卫、`pnpm test:im` 和构建；`pnpm verify:full` 追加 `pnpm test:legacy`；`pnpm check` 运行类型检查、全量测试和构建；`pnpm smoke:pack` 解包核验发布归档；`pnpm e2e` 使用当前构建、临时回环 HTTP 服务、真实 SQLite 与隔离投递桥验收。源码变更后请先重建。

- [入门安装与使用教程](docs/GETTING_STARTED.md) · [本机运行规范](docs/LOCAL_HOST.md) · [M1-A 接口与升级说明](docs/IM_API.md) · [通用来源部署](SETUP.md)
- [协作契约](AGENTS.md) · [架构与迁移边界](ARCHITECTURE.md) · [已否决方案](IMPOSSIBLE.md)
- [可靠性](docs/RELIABILITY.md) · [测试标准](docs/TESTING_STANDARD.md) · [质量基线](docs/QUALITY_SCORE.md) · [债本](docs/exec-plans/debt.md)
- [000 Philosophy](docs/000-philosophy.md) · [001 Domain model](docs/001-domain.md) · [002 Authorization](docs/002-authorization.md)
- [003 Execution](docs/003-execution.md) · [004 Prompts](docs/004-prompts.md) · [005 Panel](docs/005-panel.md)
- [006 Deployment](docs/006-deployment.md) · [007 Architecture](docs/007-architecture.md) · [008 Cookbook](docs/008-cookbook.md)

[MIT License](LICENSE)
