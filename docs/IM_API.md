# M1-A 工作台与记忆中心接口

请求以 `/orchestrator/api/` 为前缀，使用 JSON 和 `X-Orchestrator-Request: 1`。只接受本地回环同源请求或经[本机 Tailscale Serve](LOCAL_HOST.md#tailscale-serve) 转发的 HTTPS 同源请求。下表中 `C` 代表 `im/dingtalk`，其他渠道未注册。路径参数需单独编码，查询用 URLSearchParams。新增响应类型见 `src/app/im-http.ts` 的 `ImResponses`。

现有 `dingtalk/*` 继续服务旧面板。新面板可在 `C/*` 使用同一套会话、消息、草稿、审批和发送路由。审批和外发依赖回环宿主会话鉴权与浏览器同源 Origin、`Sec-Fetch-Site: same-origin` 校验，无需手工密钥解锁。审批返回的一次性 grant 在 30 秒后失效。403 需查同源校验或 grant 绑定，409 需重新读取状态和复核。禁止自动重试未知投递。

经 Serve 访问时，回环对端、HTTPS Origin、MagicDNS 域名与端口必须匹配。存在转发头时要求 `X-Forwarded-Proto: https`，优先核对单值 `X-Forwarded-Host`，禁止跨站请求。所有写入都要求 `Sec-Fetch-Site: same-origin`。授权绑定完整 Origin，换节点或端口必须重新审批。

浏览器的同源 GET 通常省略 Origin。Serve 页面用无正文的 `POST /orchestrator/api/read/<原 GET 路径>` 读取数据、头像和媒体，保留查询串，走宿主鉴权且仅匹配 GET 处理器。直接 GET 仍须携带 Origin。本地页面沿用原 GET。

## 工作台

| 方法与路径 | 输入或行为 |
| --- | --- |
| GET im/status | channels、mode、activeReleases、brain、steward。渠道包含补采完整性和跳过明细 |
| POST im/mode | mode 取 normal 或 drill。进入演练暂停放行并拒绝外发和建群。切回 normal 需浏览器同源头校验，否则返回 403 |
| POST im/emergency-stop | 立即撤销当前放行权限并返回 revoked，保留设置。已提交给平台的消息无法撤回 |
| GET / PATCH C/settings | 读取 releasePolicy、releasePaused、当前生效的 releases、屏蔽与过滤状态，可修改 filterEnterpriseBots 和 filterServiceAccounts |
| POST C/release-policy | 同源面板提交 profile，另选一项操作 `{globalEnabled}`、`{id, rule}` 或 `{resume:true}`。rule 取 whitelist、blacklist 或 inherit。开启或恢复放行需 confirmed=true。返回最新放行设置 |
| POST C/conversations/:id/auto-release | profile、enabled。开启需同源校验与 confirmed=true，加入白名单。关闭时移出白名单，若全局已开启则加入黑名单。返回 enabled 及最新放行设置 |
| POST C/conversations/:id/block | profile、blocked。false 恢复联系人 |
| GET C/replies | 返回 items，优先展示拦截稿。原生端已回复为 replied_externally |
| POST C/drafts/:id/correct | profile、revision、correctionFeedback、可选 baseRevision。省略 action 或传 auto 时写入账户长期记忆并排队重拟 |
| POST C/drafts/:id/clue | profile、revision、ownerClue。仅本次重拟使用 |
| POST C/groups/approval | profile、name、members、opening。返回 id 和 grant |
| POST C/groups/:id/create | 消费 grant，建群成功后持久化 openConversationId 再发开场白 |
| GET C/groups/pending / POST C/groups/:id/resume | 仅 opening 可在同源面板下续发。creating 或 delivery_unknown 需人工对账 |

releasePolicy 按账号保存 globalEnabled（默认 false）、whitelist 和 blacklist。名单按会话 ID 互斥，黑名单强制人工审核，白名单允许自动放行，其余跟随全局。inherit 将会话移出名单。已屏蔽会话始终不可放行。急停、重启、进入演练会撤销所有运行中授权，保留策略。急停或有待恢复的放行设置时 releasePaused 为 true，恢复正常协作后须显式确认 resume。仅放行授权后实时收到的新消息，历史、补采、重拟和暂停期间积压的草稿不会补发。

拟稿后、面板审批与草稿投递均复核当前账号的 SOUL 红线与内容约束。审稿默认时限 1,500 毫秒。规则不通过、审稿超时或异常分别记录 rule_violation、policy_timeout、policy_unavailable。草稿进入 blocked_for_review，审批或发送请求返回 409。无效、过期或已消费的授权不能改写草稿。最终投递前再次检查放行、会话、原消息、URL、内联图片与当前规则。

可执行 checks 包括行数和字数上限（如 `3行`、`80字`）、同单位时长上限、`require:词语`、`forbid:词语`、文字超链接校验、禁裸长链接、禁内联图片、群内简洁校验、显式@锚点、行动项必填和时间节点明确。自动标签按规矩中的引号、链接限定和消息来源校验。未识别的显式检查项阻止投递。确定性文本检查无法证明自然语言陈述真实。

DWS 普通发送遇到 Markdown 链接走富文本。当前 DWS 的个人原生引用回复只支持纯文本，保留引用，不自动改成无引用发送。

## 技能

| 方法与路径 | 输入或行为 |
| --- | --- |
| GET C/skills | items、preview.xml、approxTokens。预览只列出启用且可读的技能元数据与调用指引 |
| POST C/skills/pick-local | macOS 原生选择器。kind 默认为 file，也可传 directory。仅返回 name、description、sourcePath 或 cancelled=true |
| POST C/skills | sourcePath 指向 SKILL.md 或其目录，可选 enabled |
| PATCH / DELETE C/skills/:id | 修改 enabled 或 sourcePath，删除只移除引用 |

Worker 通过 DSH 原生 `skill` 工具按需读取启用的本地技能与团队技能。源文件移动或元数据无效后显示 missing。

## 记忆中心

账号内跨会话共享记忆。记忆中心提供只读浏览、忘却和整理。兼容写接口使用当前 baseRevision，冲突后重新读取。矫正默认使用 memory，另支持 once 与 soul_proposal。后者保留显式确认，原生 im_memory 工具可直接维护沟通偏好，不能改动外发权限。

`POST dingtalk/drafts/:id/dismiss` 接收 profile、revision 和可选 reason（最多 500 字符）。发送回执和本人同步消息由审核服务与身份校验共同决定是否形成学习样本。

| 方法与路径 | 输入或行为 |
| --- | --- |
| GET memory/account | 当前账号、版本、灵魂、长期记忆、主题、提案和上次整理时间 lastMaintenance |
| GET / PUT memory/soul 或 POST memory/soul/confirm | 读取、Owner 编辑或确认提案 |
| GET / POST memory/entries 或 PATCH / DELETE memory/entries/:id | 管理长期记忆行 |
| GET memory/topics 或 GET / PUT / DELETE memory/topics/:topic | 查看主题列表或操作具体主题 |
| POST memory/organize | 整理核心记忆和主题，保留 SOUL 外发硬规则 |
| GET memory/preview-injection | 可选 conversationTitle、recentText，预览记忆和本地技能元数据 |
| GET memory/snapshots / POST memory/rollback | 查看历史，传 snapshotId 和 baseRevision 恢复到新版本 |

## 升级与回退

首次启动前停机并一起备份 stateDir 和 memoryDir，保持目录权限。启动时从 orchestrator.sqlite 复制旧 IM 表到 im-archive.sqlite，逐行验证和完整性检查通过后移除旧表。首次启动只读导出旧的 memoryDir/.ledger.sqlite，补齐缺失的 Markdown 文件，迁移技能引用及任务后把原库移入 .legacy-backup-时间戳/。日常读取以 Markdown 为准。

回退时先停止宿主并保存当前状态，再恢复升级前配对备份和旧版本。升级后的投递与建群先按回执核对，避免恢复旧队列导致重复外发。记忆中心的回滚作用于账号快照。
