# M1-A 工作台与记忆中心接口

请求以 `/orchestrator/api/` 为前缀，使用 JSON 和 `X-Orchestrator-Request: 1`。只接受回环同源面板请求。下表中 `C` 代表 `im/dingtalk`，其他渠道未注册。路径参数需单独编码，查询用 URLSearchParams。新增响应类型见 `src/app/im-http.ts` 的 `ImResponses`。

现有 `dingtalk/*` 继续服务旧面板。新面板可在 `C/*` 使用同一套会话、消息、草稿、审批和发送路由。请从同一前缀的 `POST C/panel/unlock` 解锁。审批和外发要求浏览器同源 Origin、Sec-Fetch-Site、HttpOnly Cookie 和 `X-IM-Panel-Proof`。审批返回的一次性 grant 在 30 秒后失效。403 需查授权，409 需重新读取状态和复核。禁止自动重试未知投递。

## 工作台

| 方法与路径 | 输入或行为 |
| --- | --- |
| GET im/status | channels、mode、activeReleases、brain、steward。渠道包含补采完整性和跳过明细 |
| POST im/mode | mode 取 normal 或 drill。进入演练清空放行并拒绝外发和建群。切回 normal 需有效解锁会话和 proof，否则返回 403 |
| POST im/emergency-stop | 立即清空全部放行并返回 revoked。已提交给平台的消息无法撤回 |
| GET / PATCH C/settings | 读取放行、屏蔽与过滤状态，可修改 filterEnterpriseBots 和 filterServiceAccounts |
| POST C/conversations/:id/auto-release | profile、enabled。开启另需解锁与 confirmed=true，仅对开启后的实时新稿生效 |
| POST C/conversations/:id/block | profile、blocked。false 恢复联系人 |
| GET C/replies | 返回 items，优先展示拦截稿。原生端已回复为 replied_externally |
| POST C/drafts/:id/correct | profile、revision、correctionFeedback、可选 baseRevision。执行三分流并排队重拟 |
| POST C/drafts/:id/clue | profile、revision、ownerClue。仅本次重拟使用 |
| POST C/groups/approval | profile、name、members、opening。返回 id 和 grant |
| POST C/groups/:id/create | 消费 grant，建群成功后持久化 openConversationId 再发开场白 |
| GET C/groups/pending / POST C/groups/:id/resume | 仅 opening 可在解锁后续发。creating 或 delivery_unknown 需人工对账 |

拟稿后、面板审批与草稿投递均按当前账号合并 shared、渠道默认和会话三个作用域的启用规则，仅匹配本次消息类别。审稿默认时限 1,500 毫秒。规则不通过、审稿超时或异常分别记录 rule_violation、policy_timeout、policy_unavailable。草稿进入 blocked_for_review，审批或发送请求返回 409。无效、过期或已消费的授权不能改写草稿。最终投递前再次检查放行、会话、原消息、URL、内联图片与当前规则。

可执行 checks 包括行数和字数上限（如 `3行`、`80字`）、同单位时长上限、`require:词语`、`forbid:词语`、文字超链接校验、禁裸长链接、禁内联图片、群内简洁校验、显式@锚点、行动项必填和时间节点明确。自动标签按规矩中的引号、链接限定和消息来源校验。未识别的显式检查项阻止投递。确定性文本检查无法证明自然语言陈述真实。

DWS 普通发送遇到 Markdown 链接走富文本。当前 DWS 的个人原生引用回复只支持纯文本，保留引用，不自动改成无引用发送。

## 技能

| 方法与路径 | 输入或行为 |
| --- | --- |
| GET C/skills | items、preview.xml、approxTokens。预览只列出启用且可读的技能元数据与调用指引 |
| POST C/skills/pick-local | macOS 原生选择器。kind 默认为 file，也可传 directory。仅返回 name、description、sourcePath 或 cancelled=true |
| POST C/skills | sourcePath 指向 SKILL.md 或其目录，可选 enabled |
| PATCH / DELETE C/skills/:id | 修改 enabled 或 sourcePath，删除只移除引用 |

只有模型主动请求已披露的技能 ID 时才会只读加载正文。每次拟稿最多读取两个不同技能，模型无任意文件读取或执行工具。源文件移动或元数据无效后显示 missing。

## 记忆中心

GET 用 scope 查询，默认 shared。dingtalk:default 属于当前账号，conv:会话ID 进一步隔离会话。写入请求体必须带 scope 和从对应工作区读取的 baseRevision。预览中的 revision 是多层版本之和，不能用来提交修改。

| 方法与路径 | 输入或行为 |
| --- | --- |
| GET memory/rules | revision、rules |
| POST memory/rules 或 PATCH / DELETE memory/rules/:id | 新增需 text，其他字段有 category、title、checks、enabled。分类为 proactive-dm、dm-reply、group。改写正文保留旧规则并返回新 ID |
| GET memory/notes / PUT memory/notes/:id | 读取 revision、notes、files。只接受 files 内的文件名和 content |
| POST memory/corrections | feedback，可选 category、draftId。返回 case_only、rule 或 knowledge。需要同时重拟时使用草稿 correct 接口 |
| POST memory/organize | 整理背景 Markdown 和索引，管家无规则写接口 |
| GET memory/preview-injection | 可选 kind=dm 或 group。依次给出规矩、群提示、索引、背景和技能元数据 |
| GET memory/snapshots / POST memory/rollback | 查看历史，传 snapshotId 恢复到新版本。跨作用域和过期写入返回 409 |

## 升级与回退

首次启动前停机并一起备份 stateDir 和 memoryDir，保持目录权限。启动时从 orchestrator.sqlite 复制旧 IM 表到 im-archive.sqlite，逐行验证和完整性检查通过后移除旧表。记忆沿用 memoryDir/.ledger.sqlite，新投影与快照进入 memoryDir/memory-workspace/，保留旧投影。

回退时先停止宿主并保存当前状态，再恢复升级前配对备份和旧版本。升级后的投递与建群先按回执核对，避免恢复旧队列导致重复外发。记忆中心的快照仅回滚选中作用域的规则与背景笔记。
