# IM Superagent 协作契约

本仓库 `dsh-im-superagent` 只交付一个 DeepSeek Harness 插件包。保留包名、Cordis 主入口与面板 ID `dsh-superagent`。
Owner 决定产品行为、安全策略和契约变更。开发者实现最小变更，用可复现证据说明结果。独立验收者以冻结提交为基准，记录失败，禁止代修。

## 当前基线（M0）

- 从 [README](README.md) 和 [架构边界](ARCHITECTURE.md) 开始。模块与测试索引在 [007](docs/007-architecture.md)。
- `src/app/runtime.ts` 组装宿主，`src/core/` 维护工单领域，`src/dingtalk/` 承载钉钉服务，`src/client/` 渲染面板。
- 首页由 `src/client/route.ts` 定义，首个 Tab 为 **钉钉消息**。保留现有钉钉桌面工作台、审核、记忆和治理页交互。
- 当前 `orchestrator.sqlite` 也包含 `dt_*` 表。浏览历史只进展示缓存，不能改变未读、补采进度、拟稿或记忆队列。
- M0 增加工程门禁和契约，禁止借机迁移存储、重构渠道或更改工作台布局。

## 目标分层（M1）与四条红线

以下目录与接口是 UI 原型定稿后的迁移目标。多 IM 切换、独立归档库和规矩中心尚未落地。

1. **大脑无外发能力。** `brain` 不依赖 IM 协议、渠道或 UI。模型只能给出高层结果，不能取得发送凭据或调用渠道。
2. **渠道不穿透执行器。** `im-core` 经 BrainPort 和 BrainMemoryPort 协作。渠道只实现适配器，禁止接触 Worker、Session 和记忆账本。
3. **写者唯一。** 编排、归档和长期记忆各有唯一写入口。Steward 不得修改 `notes/rules/*`。外部非受管文件必须保留原字节。
4. **前后端隔离，发送默认拒绝。** 客户端只走 HTTP、类型和白名单共享导出。IM 外发必须经过审核和最终复核。禁止绕过解锁、一次性授权及幂等校验。

## 开发与裁判

使用 `package.json` 指定的 Node 和 pnpm，先运行 `pnpm install --frozen-lockfile`。以下命令都从仓库根目录执行。

| 命令 | 验收内容 |
| --- | --- |
| `pnpm guard` | 依赖、凭据、产物、体积、空测试与测试行数比 |
| `pnpm test:im` | IM、核心、文档和裁判测试，目标低于 15 秒 |
| `pnpm verify` | typecheck → guard → test:im → build，首错即停 |
| `pnpm verify:full` | 追加 `pnpm test:legacy`，覆盖历史宿主、迁移和其余回归 |
| `pnpm smoke:pack` | 构建后运行 `node scripts/smoke-pack.mjs`，检查真实归档 |
| `pnpm e2e` | 构建后用临时回环端口、独立目录和计数测试桥验收，禁止连接真实账号 |

- 新增源码和脚本控制在 450 行内。已有超限文件按[债本](docs/exec-plans/debt.md)只减不增，缩减时同步下调上限。
- 修改模块或增加测试后更新 007 索引。禁止修改、跳过或替换 `tests/contracts/` 来通过开发验收。
- 提交前检查 `git diff --check` 和 `git status --short`，交付冻结 SHA、命令、实测耗时、失败与回滚方法。
- 参阅[测试标准](docs/TESTING_STANDARD.md)、[独立验收手册](.agents/skills/verify/SKILL.md)、[禁例](IMPOSSIBLE.md)。

## 多需求协作

1. 每个需求先 `git fetch origin`，从最新 `origin/main` 检出独立分支和工作树。运行 `scripts/dsh-im-superagent env` 核对分支、工作树、端口和目录。
2. 非 `main` 分支、分离 HEAD 和所有 linked worktree 只用独立端口与独立目录。禁止占用 58199、复用主数据或重定向主 profile。验收使用临时 HOME 与合成数据。
3. 冻结提交后由独立工作树对抗验收，通过后提 PR 合入 `main`。Orca 收到目标为 `main` 的 `github.pr_merged` 后，在常驻主工作树执行 `scripts/dsh-im-superagent sync-main`。
4. 自动同步要求主工作树在 `main` 且完全干净。只允许快进，更新后安装、构建、重启并检查 58199。失败即停，修复后按[本机手册](docs/LOCAL_HOST.md)重试。

## 本机真实宿主

- [首次配置和只读核验](docs/LOCAL_HOST.md)只在指定工作树执行。已有专用 profile 与审批密钥必须沿用，临时验收工作树不得重定向链接。
- 主工作树的 `main` 固定使用 <http://127.0.0.1:58199/>。新浏览器运行 `scripts/dsh-im-superagent open`，从宿主侧栏进入 **Superagent → 钉钉消息**。面板无独立网页路径。
- `~/.dsh/data/dsh-im-superagent/{state,memory,runtime}` 分别存放编排库、记忆和专用宿主。保持原目录与权限，runtime 为 0700，profile 补丁、日志及根下 approval-secret 为 0600。
- 使用 `scripts/dsh-im-superagent start`、`status`、`stop` 管理。实际部署变更后用 `pnpm verify && scripts/dsh-im-superagent restart` 在原端口重启。冲突时保留原进程。
- 专用宿主固定 DSH 0.3.0-rc.4，使用当前 DWS profile。GitHub 和飞书关闭；默认启用官方 `llm-deepseek` / `llm-deepseek-account` 与 `dingtalkModelJobs: true`（第三方 `llm-pi-ai` 需显式 opt-in）。保留归档、投影恢复与默认拒绝外发门禁。
- Owner 批准指定模型的合成验证后才可开启本机模型探针。未经明确授权和安全目标，禁止真实发信、引用、直接发送及调用发送授权接口。
- 只读验收记录状态、时间窗、数量和完整性结果。禁止输出聊天内容、账户标识、密钥、Cookie、proof、授权令牌和登录链接，原始宿主日志保留本机。
