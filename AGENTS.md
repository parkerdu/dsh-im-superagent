# IM Superagent 协作契约

本仓库 `dsh-im-superagent` 只交付一个 DeepSeek Harness 插件包。公开包名为 `dsh-im-superagent`，保留 Cordis 主入口 ID 与面板 ID `dsh-superagent`。
Owner 决定产品行为、安全策略和契约变更。开发者实现最小变更，用可复现证据说明结果。独立验收者以冻结提交为基准，记录失败，禁止代修。

## 当前架构和协作红线

从 [README](README.md) 和 [架构边界](ARCHITECTURE.md) 开始。模块与测试索引见 [007](docs/007-architecture.md)。首页由 `src/client/route.ts` 定义，保留钉钉消息、审核、记忆和治理页交互。

1. **IM 负责收发与审核。** `channels/dingtalk` 适配协议，`im-core` 经 BrainPort 和 BrainMemoryPort 协作。渠道不得接触执行器、Session 或记忆库。历史浏览只进展示缓存。
2. **SuperAgent 统一派单。** `app/runtime.ts` 将拟稿请求交给 `DshExecutor.runDraft`，复用 `Effects` 的 launch 队列、WorkerSlots、Sessions 和 AgentDelivery。遵守暂停、取消和超时。禁止另建拟稿调度器或预设。
3. **拟稿 Worker 仅可只读查询 IM。** 复用 `dsh-superagent-worker`。拟稿与工单共用原生工作工具。拟稿使用 workspace-write 和独立会话目录，允许通过受控的 `dws_read` 查询聊天上下文和历史图片。禁止绕过该入口、外发、修改消息或群配置、改写 SOUL.md、访问宿主敏感数据和提升沙箱权限。派单前绑定「钉钉工作台」会话，重拟复用会话。
4. **记忆只有一个写入口。** AccountMemoryStore 管理账号级快照、提取、矫正和回滚。仅 Owner 可编辑 SOUL.md，Steward 不得修改它。保留非受管文件原字节。通过 DSH 系统提示段注入团队偏好、账号记忆和匹配主题，通过原生技能目录按需加载正文。定期整理只用 DSH 原生 `ctx.schedule`。专用会话不调用模型和工具，Runtime 只消费绑定任务的持久化回执。保留超限整理和「立即整理」，禁止另设轮询。
5. **外发默认拒绝。** 客户端只走 HTTP、类型和白名单共享导出。IM 外发必须经过审核和最终复核。禁止绕过解锁、一次性授权、幂等校验、409 门禁、演练或急停。

## Worker 速查

先按需求号查 [0-Token 回归矩阵](tests/im/accepted-requirements.spec.ts)，再读对应模块和专项测试。完整索引见 [007](docs/007-architecture.md)。

| 模块 | 入口与关键路径 |
| --- | --- |
| IM 入站 | `src/channels/dingtalk/mapper.ts` → `src/im-core/channel-service.ts`，本人回复见 `src/im-core/self-sent.ts` |
| 媒体代理 | `src/channels/dingtalk/media.ts`、`src/im-core/media-proxy.ts`、`src/im-core/draft-images.ts` |
| 拟稿队列 | `src/im-core/draft-queue.ts` → `src/brain/orchestrator.ts` → `src/app/runtime.ts` |
| 自动放行与复核 | `src/im-core/auto-release.ts`、`src/im-core/review-service.ts`、`src/im-core/outbound-gate.ts` |
| HTTP 同源与 IM 路由 | `src/app/http.ts`、`src/app/im-http.ts` |
| 账号记忆 | `src/brain/memory/center.ts`、`src/brain/memory/store.ts`、`src/app/tools/im-memory.ts` |
| 定时整理 | `src/app/memory-schedule.ts`、`src/app/memory-preset.ts`、`src/brain/memory/maintainer.ts` |
| 原生派单 | `src/executor/dsh.ts`、`src/app/effects.ts`、`src/executor/assignments.ts`、`src/executor/turn.ts` |
| Sessions | `src/app/sessions.ts` 创建、恢复和装饰会话 |
| Prompts | `src/app/prompts.ts`、`src/brain/memory/prompt-composer.ts` |
| Worker 工具 | `src/app/worker-tools.ts`、`src/app/tools/dws-read.ts` |
| 执行环境 | `src/app/setup.ts`、`src/infra/environment.ts` |
| 前端工作台 | `src/client/route.ts` → `src/client/im/im-workbench.tsx` → `src/client/channels/dingtalk/chat.tsx` |

### DSH 0.3.0-rc.4 已核实接口

- `ToolsService` 调用 `tools.guard` 前对 `exec.arguments` 执行 `deepFreeze`。守卫只读检查，拒绝时返回原因，严禁原地改写参数或 Shell 命令。
- 入站图用 `attachments.saveImages` 批量保存，`agent.followup` 接收文本和附件引用。历史图经 `dws_read` 调用 `attachments.saveImage`，共用每轮三张限额。
- `dsh-schedule` 通过 `ctx.schedule` 创建本地每日 03:00 任务。按绑定和回执去重，旧 6 小时默认值只迁移一次，保留自定义周期。
- `dsh-llm-deepseek` 路由见 `src/app/draft-model-route.ts` 和 `src/app/role-models.ts`。先查 `modelController.catalog().routableProviders`，默认不可用时优先可路由的 `deepseek-account`，空数组提示登录。
- 启用钉钉时，`applyEnvironment` 将 `draft-bin`、`worker-bin` 依次置于原 PATH 前。前者用 shim 拦截 `dws` 和 `lark-cli`，宿主保留去掉 shim 的路径供受控读取。

### 标准去重门禁

从仓库根目录安装锁定依赖后，只同步串行执行一次，首错即停。

```sh
node scripts/verify.mjs && node scripts/smoke-pack.mjs && node scripts/e2e.mjs && pnpm test:legacy
```

`verify.mjs` 已含 typecheck、guard、test:im 和 build。禁止重复跑 guard 或 test:im，禁止后台执行后用 `cat` 或 `tail` 轮询。下表仅供查阅各阶段职责。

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
