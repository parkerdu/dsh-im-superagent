# 可靠性约束

## 双流与断流

`all-direct` 与 `at-me` 都收到 DWS ready 才进入 connected。单流退出时废弃本轮读取并重连。connected 仍可能处在补采阶段，必须一起读 `historyIncomplete` 和 `reason`。

- 首次保存 catchupStart，重连优先读取已持久化的 checkpoint。从该边界回退 120 秒，最低为 0，按最多 6 小时切片补至双流就绪时刻。
- 实时和补采共用入站事务，以 profile 与消息 ID 去重。全窗口成功后推进至就绪时间与本轮实时边界中的较大值，之后只单调推进。
- 失败保留原边界并重试，标记 `catchup_failed` 和 `historyIncomplete`。只有明确无组织的系统账号单聊返回永久 CrossOrgPermissionDenied 才写入 historySkipped 并跳过。普通单聊、群聊、认证和瞬时故障仍阻止推进。
- 会话目录每轮至多 30 条，浏览近期消息至多 30 条。展示历史写 `dt_display_message`，不增加未读、不触发抽取和拟稿、不推进补采。真实入站到达后只展示一份。

## 外发与幂等

回环管理请求必须带 `X-Orchestrator-Request: 1`。解锁与外发另校验 Origin 和 Sec-Fetch-Site。审批摘要校验成功后，进程内会话要求 HttpOnly、SameSite=Strict 的 Cookie 配合独立 proof。未授权返回 403。

点击发送时签发 30 秒一次性 grant，绑定会话、profile、目标、引用、规范化正文哈希及模式。人工消息绑定 clientMsgId，草稿绑定 ID、revision 和过期上下文确认。发送时重新计算，篡改、过期或重放均拒绝。草稿版本冲突或缺少过期确认返回 409。

事务先认领 `dt_send`，再把幂等键交给 DWS。人工键由 profile 和 clientMsgId 派生，草稿键含 profile、草稿 ID、revision 和正文。明确失败为 send_failed，重试需重新授权。未知结果或进程中断遗留 sending 转为 delivery_unknown，核实原会话或回执后再处理，禁止盲重发。

**内容双门禁默认拒绝。** 生成后审稿，发送前再次校验来源 URL 白名单、内联图、原消息锚点和最新策略。审稿失败或超时一律 409 并交人工复核。仅对开启后实时入站的新稿允许单会话放行，仍需通过双门禁，演练模式在出口拒绝投递，急停清空放行状态。重启或解锁会话过期后需重新开启。

## 记忆写入与恢复

1. `Memory` 以 realpath 规范化根目录，用 proper-lockfile 跨进程锁包住恢复、抽取、版本分配和提交。队列优先级为 correction > edited > observation，锁失效时中止。
2. SQLite 使用 synchronous=FULL。先把候选写入 pending，同一 job ID 已提交则复用版本。受管投影通过同目录临时文件、文件 fsync、rename、目录 fsync 发布。
3. 拒绝符号链接、非普通文件和缺少受管标记的外部文件，记录 foreign，任务进入 blocked。所有投影成功后才原子提交 entry 和 job 并清除 pending。读者从账本看已提交快照，不能依赖多文件同时切换。
4. 启动恢复或显式重试时保留更新的有效版本。外部文件由操作者另行备份和处理，禁止自动删除或覆盖。规矩、背景笔记和快照共用同一账本入口，按作用域校验 baseRevision。

用 `pnpm test:im` 检查重连、去重、授权和多进程写入。构建后运行 `pnpm e2e` 核对 HTTP、两份 SQLite 的 quick_check、投递次数和外部文件字节。
