# IM Superagent 架构与边界

本仓库以 `cordis.patch.yml` 注册一个 DSH bundle，保留主入口 `dsh-superagent`、可选事件源和 Session 预设。运行目录与插件源码分离。

## M0 实际路径

1. `src/index.ts` 以 `src/deployment.ts` 配置启动 `src/app/runtime.ts`。Runtime 组装 Store、领域 Engine、执行器和钉钉服务。
2. `src/core/` 表达工单、触发、评估与分配规则。`src/sources/` 管理 GitHub 和飞书机器人来源。`src/executor/` 适配 DSH 执行。
3. `src/dingtalk/service.ts` 同时处理双流、归档、预览、草稿、记忆任务和发送。协议在 `dws.ts`，授权在 `approval.ts`，无工具模型请求在 `model.ts`。
4. `src/app/http.ts` 注册回环管理路由。浏览器经 `/orchestrator/api/dingtalk/*` 与 `/orchestrator/api/memory/*` 访问服务。
5. `src/client/route.ts` 的 HOME 是 `{ page: 'dingtalk' }`，`src/client/dingtalk.tsx` 渲染工作台。没有独立网页、渠道注册表或多 IM 切换栏。

当前 Store 打开 `stateDir/orchestrator.sqlite`。编排状态与钉钉表共库，DingTalk 通过同一连接负责 `dt_*`。其中 `dt_display_message` 与业务表 `dt_message` 分离。
`src/dingtalk/memory.ts` 独占 `memoryDir/.ledger.sqlite` 与受管的 `memory.md`、`people.md`、`notes/` 投影。专用宿主启动时保留恢复，暂停新的模型任务。

## M1 目标五层

以下是批准的迁移契约，不代表已创建这些文件或已切库。UI 原型定稿后逐步收敛。

| 层 | 责任与依赖 |
| --- | --- |
| L1 app | 组合根、配置、HTTP 同源边界和事务。实例化 brain、im-core 与 channels，向客户端提供 API |
| L2 brain | 领域、来源、Worker 调度、长期记忆。对 IM 协议无感，不导入 im-core、channels、dingtalk 或 client，不持有 IM 外发能力 |
| L3 im-core | 统一审核、授权、归档、流监督、预览和建群状态机。只通过 BrainPort、BrainMemoryPort 消费大脑能力，定义渠道适配接口 |
| L4 channels/* | 仅依赖 im-core 的协议，实现账号、流、补采、目录、历史和投递。禁止穿透 Worker、Session、账本或直接调模型 |
| L5 client | 通过 HTTP 调用 app。允许类型和守卫白名单的浏览器安全导出，禁止加载宿主运行时 |

运行时由 app 注入依赖。静态方向为 `client → app（HTTP/类型）`、`app → {brain, im-core, channels}`、`channels → im-core → brain 的端口`。
M0 守卫检查直接静态依赖和字面量动态导入，不能证明任意间接依赖或计算路径安全。

## IM ↔ SuperAgent 契约（M1）

| 边界 | 输入与输出 |
| --- | --- |
| IM → BrainPort | `submitInbound(event, signal)` 接收归一化入站事件，`redraftWithClue(draftId, ownerClue, signal)` 补充线索。两者返回 SourceResult |
| IM → BrainPort | `redraftWithCorrection(req, signal)` 返回分流结果和 SourceResult，`health()` 返回 ready 与 activeWorkers |
| Brain → IM | SourceResult 是封闭联合。reply 带 text、citedUrls、memoryVersion、sources，no_reply 带 reason，ask_owner 带 question 和 missingClues，defer 带 retryAfterMs 和 reason，failed 带 userMessage 和 retryable |
| IM → BrainMemoryPort | `submitCorrection` 返回 case_only、rule 或 knowledge 和 revision。`recordEditLearning` 记录改稿。`previewInjection`、`listRules`、`listSnapshots` 只读，`rollback` 校验 scope、snapshotId 和 baseRevision |
| im-core ↔ ChannelAdapter | `account`、`openStreams`、`catchUp`、`directory`、`recentMessages` 提供标准读接口。`send` 只接受已放行的目标、正文、幂等键和可选引用，返回投递回执 |
| 审核 → OutboundGate | `verifyContent` 校验来源与内容，`issueGrant` 绑定解锁态及待发内容，`authorizeAndConsume` 在外发前复核并一次性消费。只有审核或受控放行服务可触发投递 |

reply 仅形成待审核草稿。其余结果分别静默结束、询问操作者、延后或显示失败。渠道不得解析 Worker 内部状态或自行重试不确定投递。

## M1 三份存储与唯一写入口

| 存储 | 唯一写入口 | 内容 |
| --- | --- | --- |
| `orchestrator.sqlite` | `app/store.ts` 执行 brain/core 领域事务 | 工单、触发、评估、执行轨迹，不含 IM 展示缓存或长期记忆 |
| `im-archive.sqlite` | `im-core/archive-store.ts` | 会话、独立展示缓存、业务入站、草稿、投递、白名单、屏蔽和建群状态 |
| `memory-workspace/` | `brain/memory/ledger.ts` | `.ledger.sqlite`、`MEMORY.md`、`notes/rules/*`、知识笔记和快照。业务 Worker 物理只读，Steward 无规矩写权限 |

迁移先以契约锁定现状，再从 service 分出仓储、双流监督、预览、审核和授权，最后收窄协议适配。切换唯一写者前核对幂等键、版本和恢复结果。禁止双写和静默改目录。
验收见[可靠性约束](docs/RELIABILITY.md)和[存量债本](docs/exec-plans/debt.md)。
