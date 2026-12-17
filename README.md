# IM Superagent

`dsh-im-superagent` 在一个 DeepSeek Harness（DSH）插件包里提供钉钉工作台和 Superagent 工单治理。安装包、Cordis 主入口和面板继续使用 `dsh-superagent`。这是研究原型，部署前请审查权限和数据目录。

当前首页为 **IM → 钉钉**。工作台支持双流接收、历史浏览、回复目录、消息内拟稿审核、人工解锁、安全演练、放行与急停。工作台设置可引用本地 SKILL.md。顶栏 **记忆** 管理跨渠道、账号和会话的规矩、笔记与快照。概览、来源、触发、评估、执行和设置沿用原面板。飞书机器人事件源与个人 IM 工作台是不同功能，当前仅注册钉钉。开发者可查阅 [M1-A 接口和升级说明](docs/IM_API.md)。

## 快速启动

需要 Node.js `^22.19.0 || >=24.0.0`、pnpm 11.7.0。仅开发及离线验收时运行以下命令，无需 DWS 账号。

```sh
pnpm install --frozen-lockfile
pnpm verify
pnpm smoke:pack
pnpm e2e
```

## 多需求协作与本机宿主

每个需求从最新 `origin/main` 检出独立分支。以下命令在仓库根目录执行，示例分支和路径按需替换。

```sh
git fetch origin
git worktree add -b feature/example ../im-example origin/main
(cd ../im-example && scripts/dsh-im-superagent env)
```

非 `main` 或 linked worktree 默认使用独立端口（58200–58999）和独立数据目录。只读 `env` 返回 JSON，可用 `--port`、`--data-dir` 指定其他隔离配置。开发和独立对抗验收使用合成数据，禁止连接常驻宿主。冻结提交独立验收通过后提 PR 合并 `main`。

Orca 的 `github.pr_merged` 事件仅对目标为 `main` 的合并在干净主工作树调用 `scripts/dsh-im-superagent sync-main`，快进后重部署 58199。预检用 `sync-main --dry-run`，失败处置见[本机配置](docs/LOCAL_HOST.md)。

主工作树的 `main` 运行真实宿主另需已登录的 `dws` 和专用 DSH 0.2.1-alpha.2。首次请按[本机配置](docs/LOCAL_HOST.md)建立 profile。已有部署先确认链接指向本工作树，再运行以下命令。

```sh
scripts/dsh-im-superagent start
scripts/dsh-im-superagent status
scripts/dsh-im-superagent open
```

在 <http://127.0.0.1:58199/> 从侧栏进入 **Superagent → IM → 钉钉**。专用宿主接收真实入站并归档，暂停拟稿和记忆抽取，默认禁用模型和其他来源。未经 Owner 明确指定安全目标和授权，禁止操作真实发信及发送授权接口。

变更后用 `pnpm verify && scripts/dsh-im-superagent restart` 同端口重启。保留 `~/.dsh/data/dsh-im-superagent/{state,memory,runtime}`。通用 GitHub / 飞书来源部署另见 [SETUP](SETUP.md)。

## 验证和设计

`pnpm guard` 单独运行静态守卫。`pnpm verify` 顺序运行类型检查、守卫、`pnpm test:im` 和构建。`pnpm verify:full` 追加 `pnpm test:legacy`。原有 `pnpm check` 仍运行类型检查、全量测试和构建。
`pnpm smoke:pack` 解包核验发布内容，`pnpm e2e` 使用当前构建、临时 HTTP 服务、真实 SQLite 与隔离投递桥。源码变更后先重建。

- [协作契约](AGENTS.md) · [架构与迁移边界](ARCHITECTURE.md) · [已否决方案](IMPOSSIBLE.md)
- [可靠性](docs/RELIABILITY.md) · [测试标准](docs/TESTING_STANDARD.md) · [质量基线](docs/QUALITY_SCORE.md) · [债本](docs/exec-plans/debt.md)
- [000 Philosophy](docs/000-philosophy.md) · [001 Domain model](docs/001-domain.md) · [002 Authorization](docs/002-authorization.md)
- [003 Execution](docs/003-execution.md) · [004 Prompts](docs/004-prompts.md) · [005 Panel](docs/005-panel.md)
- [006 Deployment](docs/006-deployment.md) · [007 Architecture](docs/007-architecture.md) · [008 Cookbook](docs/008-cookbook.md)

[MIT License](LICENSE)
