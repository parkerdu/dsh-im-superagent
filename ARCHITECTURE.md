# IM Superagent 架构与边界

本仓库以 `cordis.patch.yml` 注册一个 DSH bundle，保留主入口 `dsh-superagent`、可选事件源和 Session 预设。运行目录与插件源码分离。

## M1-A 运行路径

1. `src/index.ts` 以 `src/deployment.ts` 配置启动 `src/app/runtime.ts`。Runtime 组装 Store、领域 Engine、执行器和钉钉服务。
2. `src/core/` 表达工单、触发、评估与分配规则。`src/sources/` 管理 GitHub 和飞书机器人来源。`src/executor/` 适配 DSH 执行。
3. `src/dingtalk/service.ts` 保留构造器，装配 `src/channels/dingtalk/` 协议适配器、`src/im-core/` 渠道服务和 `src/brain/` 端口。后台记忆提取使用 `src/app/draft-model.ts` 的无工具请求。
4. `src/app/http.ts` 统一校验回环同源请求，委派到 [M1-A 接口](docs/IM_API.md) 或兼容的 `/orchestrator/api/dingtalk/*`。
5. `src/client/route.ts` 的 HOME 是 `{ page: 'im', query: { channel: 'dingtalk' } }`。旧钉钉路由和无版本的概览首页迁移至 IM。飞书轨道显示机器人配置状态，个人 IM 仍在规划中。顶栏记忆中心通过 HTTP 只读展示账号记忆，支持忘却与整理。

Runtime 独立打开编排库和 IM 归档库。展示历史只进 `dt_display_message`，业务入站进 `dt_message`。归档与编排各自提交，IM 队列负责重启后的草稿恢复。

## IM → SuperAgent → DSH Worker

1. **IM** 的 `DraftQueue.drainDrafts` 通过 BrainPort 递交入站消息、上下文和矫正。它只保存返回的会话标识和高层结果，审核、409 拦截、一次性授权、演练与急停均留在 IM。
2. **SuperAgent** 的 `createBrain.submitInbound` 读取账号快照，交给 `DshExecutor.runDraft`。工单与拟稿共用 `Effects.enqueue('launch') → launchQueued → WorkerSlots.reserve`。拟稿 effect 只持久化不透明请求键，重启后失效的键不会重新投递聊天内容。
3. **DSH Worker** 由 `draftTurn → Sessions.ensure` 以 `dsh-superagent-worker` 创建或复用。`workspaceRegistry` 维护「钉钉工作台」，标题为「私聊 / 群聊 · 会话名 · HH:mm」。持久化后先回填 `workerSessionId`，再经 `Sessions.prompt → AgentDelivery.send → agent.followup` 交付。草稿卡直达运行轨迹，可返回原会话。重拟优先恢复已绑定的 Session。旧拟稿预设缺失或不匹配时保留原历史，改绑同一草稿的 `-worker` 会话。只回收本轮最终 JSON 和成功的技能调用。超时、停机和取消会中止本轮。

`Sessions.decorate` 通过 `systemPrompt.section` 和 `promptFor` 绑定版本化团队配置。`composeDraftPrompt` 采用沟通、范围、交付偏好，加入经路径脱敏与 XML 转义的 SOUL、MEMORY 全文及 `<memory-topics>` 标题目录。主会话、工单和拟稿 Worker 使用本地注册的 `im_memory` 工具按需查阅主题与归档，也可记录明确约定。记忆内容不授予权限。消息和反馈由原生 inbox 提供。团队技能通过 `bindSkills` 注册，启用的本地 SKILL.md 由同一作用域的 `skills.registerProvider` 按需读取，统一使用 DSH 的 `skill` 工具。

**入站图片。** 渠道把实时和历史载荷归一为图文标记，清除 CLI 下载提示。旧归档在读取时同样清理。浏览历史只进入展示缓存。气泡、入站拟稿和历史查询共用按账号、会话、消息和媒体 ID 隔离的 MediaProxy。DWS 在 0700 临时目录下载，仅读取指定的 0600 普通文件，退出后清理。会话 ID 中的斜杠作为参数传入，不参与路径拼接。

IM 在派单前优先读取当前图片，再选明确引用的消息或五分钟内最近两条同一发送者的来信。每张最多 2 MiB，每轮最多三张，含后续查询的历史图片。图片字节仅随本轮请求进入执行器。DSH 原生 `attachments.saveImages` 校验解码并持久化，`AgentDelivery` 把附件引用和文本一起交给 `agent.followup`，`imageMessageIds` 记录图片对应的消息顺序。关键图片读取失败时提示主人重试或人工回复，禁止自动放行。

**拟稿 Worker 只读查询 IM。** 拟稿和工单共用原生工作工具清单。拟稿使用独立目录和 `workspace-write`，会话绑定后通过 `dws_read` 主动查阅相关上下文。仅支持 `dws chat +chat-list`、`dws chat search` 和 `dws chat message` 下的 `list`、`search`、`list-by-ids`、`download-media`。宿主绑定当前账号，由适配器根据结构化参数构建固定命令。历史图片先按消息查证媒体标识，再以 DSH 附件返回。查询不触发入站、记忆或拟稿。调用者不能传入原始参数、切换账号、覆盖端点或指定输出路径。

拟稿及子代理的执行守卫限制 Shell 为简单字面量命令，拒绝任意脚本、编码拼接、绕过只读入口、修改 SOUL.md、提权和回合外操作。不注册 IM 写工具或 `orchestrator_*` 工具。回复必须交回 IM 审核及最终复核，禁止直接发送、撤回、修改消息或群配置。公开 HTTPS 查询不得包含私聊或记忆。工具参数检查不能替代系统级网络隔离。回合结束等待后台任务及子代理收束。

## M1 分层

| 层 | 责任与依赖 |
| --- | --- |
| L1 app | 组合根、配置、HTTP 同源边界和事务。实例化 brain、im-core 与 channels，向客户端提供 API |
| L2 brain | 领域、来源、Worker 调度、长期记忆。对 IM 协议无感，不导入 im-core、channels、dingtalk 或 client，不持有 IM 外发能力 |
| L3 im-core | 统一审核、授权、归档、流监督、预览和建群状态机。只通过 BrainPort、BrainMemoryPort 消费大脑能力，定义渠道适配接口 |
| L4 channels/* | 仅依赖 im-core 的协议，实现账号、流、补采、目录、历史和投递。禁止穿透 Worker、Session、账本或直接调模型 |
| L5 client | 通过 HTTP 调用 app。允许类型和守卫白名单的浏览器安全导出，禁止加载宿主运行时 |

运行时由 app 注入依赖。静态方向为 `client → app（HTTP/类型）`、`app → {brain, im-core, channels}`、`channels → im-core → brain 的端口`。
守卫检查直接静态依赖和字面量动态导入，不能证明任意间接依赖或计算路径安全。

## IM ↔ SuperAgent 契约（M1）

| 边界 | 输入与输出 |
| --- | --- |
| IM → BrainPort | `submitInbound(event, signal)` 接收归一化入站事件，`redraftWithClue(draftId, ownerClue, signal)` 补充线索。两者返回 SourceResult |
| IM → BrainPort | `redraftWithCorrection(req, signal)` 返回分流结果和 SourceResult，`health()` 返回 ready 与 activeWorkers |
| Brain → IM | SourceResult 是封闭联合。reply 带 text、citedUrls、memoryVersion、sources，no_reply 带 reason，ask_owner 带 question 和 missingClues，defer 带 retryAfterMs 和 reason，failed 带 userMessage 和 retryable |
| IM → BrainMemoryPort | `submitCorrection` 支持 once、memory 和 soul_proposal。`apply` 提取改稿与观察，`previewInjection`、`listSnapshots` 只读，`rollback` 校验 snapshotId 和 baseRevision |
| im-core ↔ ChannelAdapter | `account`、`openStreams`、`catchUp`、`directory`、`recentMessages` 提供标准读接口。`send` 只接受已放行的目标、正文、幂等键和可选引用，返回投递回执 |
| 审核 → OutboundGate | `verifyContent` 校验来源与内容，`issueGrant` 绑定解锁态及待发内容，`authorizeAndConsume` 在外发前复核并一次性消费。只有审核或受控放行服务可触发投递 |

reply 仅形成待审核草稿。其余结果分别静默结束、询问操作者、延后或显示失败。渠道不得解析 Worker 内部状态或自行重试不确定投递。

## M1 三份存储与唯一写入口

| 存储 | 唯一写入口 | 内容 |
| --- | --- | --- |
| `orchestrator.sqlite` | `app/store.ts` 执行 brain/core 领域事务 | 工单、触发、评估、执行轨迹，不含 IM 展示缓存或长期记忆 |
| `im-archive.sqlite` | `im-core/archive-store.ts` | 会话、独立展示缓存、业务入站、草稿、投递、白名单、屏蔽和建群状态 |
| `memoryDir/` | `brain/memory/store.ts` 的 AccountMemoryStore | SOUL.md、MEMORY.md 和 memory/ 下的主题与归档跨会话生效。技能引用保存在 skills-enabled.json。首次升级以只读方式导出旧账本，原件留在冷备目录 |

首次打开归档时按白名单复制旧表，保留 rowid 和幂等键。双向比对所有行并执行 quick_check 后才移除旧表。发生冲突时停止启动，禁止双写。
验收见[可靠性约束](docs/RELIABILITY.md)和[存量债本](docs/exec-plans/debt.md)。

## 账号记忆写入与恢复

`AccountMemoryStore` 在规范根目录的跨进程锁内重读 Markdown，合并事实和二级标题内容。每次写入先原子发布 `.pending.md`，再替换发生变化的文件，最后发布 `.snapshots/` 下的 Markdown 增量版本。中断时读者使用已提交版本，恢复时重放待提交内容。提取任务以 `.jobs/` 的完成记录去重，受阻任务单独存放于 `.blocked/`，修复后可重试。账号的 IM 入站、投递与任务队列仍属于 IM 归档库。

人工矫正默认写入长期记忆。关闭原因限定在对应会话，空原因不推断长期规则。确认投递后学习认可的表达方式，自动放行不算人工认可。改稿、手发和经身份验证的本人同步消息优先级最高。明确引用优先匹配被引用草稿，未引用则匹配同会话中时间不晚于消息的最新待审稿。历史浏览、发送失败与不确定回执不触发学习。

DSH 0.3.0-rc.4 的 Web 组合默认挂载 `@deepseek-ai/dsh-schedule` 和 `@deepseek-ai/dsh-client-ui-schedule`。Runtime 通过 Cordis 注入 `schedule`，由 `app/memory-schedule.ts` 注册「记忆定期整理」，默认使用原生 `daily`，按创建或升级时的本机时区每天 03:00 执行一次。用户可在「自动化任务」中改名、修改频率、暂停、恢复、立即执行或删除。DSH 的 `schedule` 存储域持有计划和历史。编排库 KV 记录任务 ID、目标 Session ID、最后成功处理的消息 ID 和默认周期迁移标记。首次升级时，仅对仍指向绑定会话的旧默认 6 小时任务调用 `schedule.edit`，按版本校验只更新周期，保留暂停状态。自定义周期和删除操作会保留，迁移后手动改回 6 小时也不再覆盖。首次绑定中断时通过 `catalog()` 找回任务。缺少服务时不启用定时器。

rc.4 只投递到 Session。`new_once` 首次在 `stateDir/memory-schedule` 创建专用会话，后续复用。`dsh-superagent-memory` 预设屏蔽继承工具，在 `agent/pre-step` 清空首步输入，任务文本不进入模型。Runtime 在启动和 `schedule/changed` 时用 `view({ id })` 核对任务及目标，串行消费最新已确认的投递。切换到其他目标后不再触发本地整理。DSH 的回执只确认投递，整理成功后才记录消息 ID。中途退出可重做幂等整理，停机先等待在途写入结束。

定时回执与记忆中心「立即整理」共用 `MemoryCenter.organize()`，核心文件超限时仍在同一写锁内立即整理。相同文本、常见同义表达与明确字段冲突按新旧合并。长期记忆接近容量时优先移出超过 180 天且无主题引用的旧条目。约 6 KiB 的灵魂预算始终让位于既有外发硬规则。忘却和替换将原文带日期移至归档。
