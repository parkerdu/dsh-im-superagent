# IM Superagent 完整入门安装与使用教程

**IM Superagent（`dsh-im-superagent`）是一个全新的 Agent 钉钉工作台**——区别于市面上不可控、不可审计的黑盒“数字员工”，它让你像老板一样，清清楚楚地看着你的 AI 为你工作：**看得见**（拟稿依据、规矩与技能全透明）、**审得了**（待审核签字、409 安全门禁硬拦截、演练与红色急停）、**驯得动**（一句矫正三分流沉淀规矩、人设指令与本地 `SKILL.md` 扩展），并通过 **RSI（Recursive Self-Improvement）自进化**闭环让它越来越懂你。

本指南面向零基础用户，带你从零完成环境准备、构建安装、首次启动 `127.0.0.1:58199` 专用工作台，到熟练掌握 Agent 钉钉工作台、安全门禁、统一记忆中心与本地 `SKILL.md` 技能配置。

> **安全边界提示**：IM Superagent 严格坚持「**默认拒绝外发、所有真实发送必须可控可审计**」。在完成本机解锁并明确确认目标前，系统不会静默向外发送任何消息。
>
> 🎬 **快速预览**：**[▶ 观看完整有声高清演示视频（103s · 8.1 MB · 100% 脱敏）](assets/im-superagent-demo.mp4)**（13 拍覆盖多源头工作台、三分流矫正与 RSI 自进化、409 安全门禁、统一记忆中心与本地 `SKILL.md` 渐进式披露）。

---

## 1. 产品简介与能力矩阵

`dsh-im-superagent` 以单个 DeepSeek Harness（DSH）插件包（包名与面板 ID 保持为 `dsh-superagent`）交付，将**个人 IM 协同工作台**与 **Superagent 原生工单编排底座**融为一体：

| 能力模块 | 核心功能 | 安全与设计特性 |
| --- | --- | --- |
| **多源头 IM 工作台** | 首页即 **IM → 钉钉** 1:1 桌面布局；左侧 IM 源头轨支持多渠道扩展（当前激活钉钉，飞书个人 IM 诚实标注为 `规划中`） | 支持 4 条分割线自由拖拽调整与双击复位；浏览历史仅入展示缓存，不篡改未读与业务归档 |
| **智能拟稿与三分流矫正** | 消息流内就地生成 Superagent 拟稿卡片，标注参考记忆版本与按需调用的技能微标；支持**编辑**、**矫正**与**补充线索** | 矫正反馈自动分流为「仅修正本条」「沉淀为长期工作规矩」或「写入背景记忆」 |
| **多层外发安全防线** | 人工审批密钥解锁、**409 安全门禁拦截**、**安全演练模式（`drill`）**、单会话**一键放行**、顶部红色**急停（E-Stop）**与**回复目录**审计 | 大脑无外发凭据；发信需同源 Cookie + `X-IM-Panel-Proof` + 30 秒一次性授权 `grant`；未核验外链与违规内容自动 409 拦截 |
| **顶层统一「记忆」中心** | 统一管理跨渠道（`shared`）、账号（`dingtalk:default`）与会话（`conv:<id>`）三级作用域的**工作规矩**、**背景记忆**与**版本快照** | **规矩与笔记硬隔离**：Steward 仅整理背景笔记与索引，严禁修改规矩目录；支持快照一键回滚与脱敏注入预览 |
| **人设与本地 `SKILL.md`** | 在工作台设置抽屉配置账号人设提示词，并从本地引用标准 `SKILL.md` 技能文件 | **渐进式披露**：拟稿上下文仅注入 `<available-skills>` 名称与简介元数据，绝不内联正文；Worker 按需只读加载（单次最多 2 个） |
| **原生 6 页签编排底座** | 无缝衔接顶栏 **概览 / 来源 / 触发 / 评估 / 执行 / 设置** 原生 Superagent 控制台 | 兼顾个人 IM 协同与 GitHub / 飞书机器人事件源的自动化工单治理 |

---

## 2. 环境准备与依赖安装

### 2.1 系统与运行环境要求

请对照 `package.json` 确认本机满足以下版本要求（当前专用宿主面向 macOS）：

- **操作系统**：macOS（内置 `python3`、`lsof`、`osascript`）
- **Node.js**：`^22.19.0 || >=24.0.0`
- **pnpm**：`11.7.0`（可通过 `corepack enable && corepack prepare pnpm@11.7.0 --activate` 安装）
- **Git**：支持 `git worktree`（建议 2.32+）
- **DeepSeek Harness（DSH）**：专用宿主版本固定为 `@deepseek-ai/dsh@0.3.0-rc.4`（首次配置脚本与 `upgrade-host` 会自动安装/原子升级到隔离的 `runtime/runtime-host`，不会污染全局环境）
- **钉钉 CLI（`dws`）**：仅运行真实钉钉宿主时需要；如果只做离线开发、单元测试或合成 E2E 验收，则无需 `dws` 账号。

### 2.2 检查基础环境

```sh
node -v
pnpm -v
git --version
python3 --version
```

### 2.3 验证钉钉 CLI（`dws`）登录状态

在启用真实本机宿主前，请确认 `dws` 已安装并在 `PATH` 中，且已完成本机账号登录：

```sh
which dws
dws auth status --readonly
dws profile list
```

确认输出显示已登录且目标 profile 处于激活状态后，即可进入构建与首次启动流程。

> 如果你暂时没有配置 `dws`，也可以直接先运行离线验收链路体验与验证全部核心逻辑：
> ```sh
> pnpm install --frozen-lockfile
> pnpm verify
> pnpm smoke:pack
> pnpm e2e
> ```

---

## 3. 克隆构建与首次启动 `58199` 工作台

### 3.1 克隆仓库并完成安装构建

```sh
git clone <仓库地址> dsh-im-superagent
cd dsh-im-superagent
pnpm install --frozen-lockfile
pnpm build
```

先核对当前工作树与默认端口配置（仅主工作树的 `main` 分支会绑定常驻端口 `58199`）：

```sh
scripts/dsh-im-superagent env
```

主工作树 `main` 分支应返回类似如下 JSON：

```json
{
  "branch": "main",
  "isMainWorktree": true,
  "port": 58199,
  "dataDir": "~/.dsh/data/dsh-im-superagent"
}
```

### 3.2 首次初始化专用 Profile（仅全新部署执行一次）

如果你此前已经初始化过 `~/.dsh/data/dsh-im-superagent`，请**跳过本步**直接沿用已有 profile、审批密钥与工作树链接。

全新环境请按 [本机运行规范](LOCAL_HOST.md#首次配置) 在主工作树根目录执行首次初始化（会自动安装专用 `@deepseek-ai/dsh@0.3.0-rc.4`、创建 `im-superagent` profile、生成 `0600` 权限的 32 字节审批密钥 `approval-secret` 并仅将 SHA-256 摘要写入配置、默认启用 DeepSeek 官方登录与 `dingtalkModelJobs: true` 并关闭 GitHub/飞书事件源）。

### 3.3 启动、健康检查与打开面板

```sh
# 1. 启动常驻专用宿主（监听 127.0.0.1:58199）
scripts/dsh-im-superagent start

# 2. 检查进程 PID、回环监听、浏览器引导套接字与钉钉连接状态
scripts/dsh-im-superagent status

# 3. 通过本机安全引导打开浏览器并完成 DSH 会话认证
scripts/dsh-im-superagent open
```

打开浏览器后，页面会停留在 `http://127.0.0.1:58199/`：

1. 在 DSH 宿主**左侧栏**找到并点击 **Superagent** 图标；
2. 面板默认首页即为 **IM → 钉钉** 工作台。

### 3.4 为什么必须通过 `scripts/dsh-im-superagent open` 访问？

- **防止本机未授权访问**：DSH Web 宿主在 `127.0.0.1:58199` 默认开启会话鉴权。新浏览器直接手输 URL 访问会触发 `401 Unauthorized`；
- **私有引导通道**：`scripts/dsh-im-superagent open` 通过权限为 `0600` 的本机 Unix 域套接字向宿主换取一次性登录引导链接并拉起系统浏览器，认证完成后自动回到固定同源地址 `http://127.0.0.1:58199/`；
- **无独立网页路径**：Superagent 是挂载在 DSH 主容器内的侧栏插件面板，没有单独的二级路由，所有操作均需在同一个 `127.0.0.1:58199` origin 下完成（确保 `HttpOnly` Cookie 与 `X-IM-Panel-Proof` 同源校验生效）。

### 3.5 持久化数据目录与权限说明

所有真实运行态数据都集中在 `~/.dsh/data/dsh-im-superagent/`，且严格校验权限（拒绝软链接重定向）：

| 目录 / 文件 | 权限 | 用途说明 |
| --- | --- | --- |
| `~/.dsh/data/dsh-im-superagent/state/` | 私有目录 | 存放 `orchestrator.sqlite`（工单编排）与 `im-archive.sqlite`（IM 归档、草稿、放行策略与审计记录） |
| `~/.dsh/data/dsh-im-superagent/memory/` | 私有目录 | 存放记忆账本 `.ledger.sqlite`、工作区 `memory-workspace/`（规矩、背景笔记、快照）及投影 Markdown |
| `~/.dsh/data/dsh-im-superagent/runtime/` | `0700` | 专用 DSH 宿主安装（`runtime-host`）、独立 `dsh-home`、`host.json`、`deployed-commit` 及私有运行日志 `host-*.log`（`0600`） |
| `~/.dsh/data/dsh-im-superagent/approval-secret` | `0600` | 64 位十六进制操作者审批密钥；`cordis.patch.yml` 中仅存其 SHA-256 摘要，解锁发信时在面板输入 |

---

## 4. 核心功能五步上手

### 4.1 第 1 步：熟悉多源头 IM 界面与 4 条拖拽分割线

进入 **Superagent → IM** 后，界面从左到右分为五个协作区：

1. **最左侧 IM 源头轨（`IM 源`）**：当前激活**钉钉**（显示全局待审核红点计数）；下方展示**飞书**渠道入口（诚实标注 `规划`，点击可见「个人 IM 尚未接入」与「Feishu Bot 工单来源」状态卡，并可一键切回钉钉）。
2. **分组栏**：提供 `消息 / 置顶 / 未读 / @我 / 单聊 / 群聊 / 稍后处理 / 消息免打扰 / 特别关注`，以及底部的 `待审核`、`回复目录`、`工作台设置` 与账号状态入口（可点击左上角按钮折叠）。
3. **会话列表**：支持 `全部 / 私聊 / 群聊` 快捷筛选、实时搜索联系人/消息与手动刷新目录；每条会话醒目标注 `待审核`、`拦截`、`求助`、`自动放行` 与 `有人@我` 状态标签。
4. **主聊天区与输入区**：完整呈现双流实时入站与按需拉取的近期历史；底部提供状态胶囊（`待审 N ↓`、`正常协作 / 安全演练`、快捷打开回复目录）与可切换快捷键（`Enter` 或 `Cmd/Ctrl + Enter`）的手动发送框。
5. **右侧抽屉**：按需展开**回复目录**或**工作台设置**。

> **布局自定义技巧**：分组栏右侧、会话列表右侧、右侧抽屉左侧以及输入区上方共有 **4 条可拖拽分割线**（悬停高亮为蓝色）。按住鼠标左右/上下拖拽即可无级调整宽度或高度，**双击任意分割线**即可瞬间恢复默认比例（键盘聚焦后也可用方向键微调、`Home` 键复位）。

### 4.2 第 2 步：智能拟稿、三分流矫正与待审核队列

收到新的单聊消息或群聊 `@我` 时，Superagent 会在对应消息下方生成一张虚线高亮的 **✦ Superagent 拟稿卡片**：

- **透明溯源微标**：卡片内清晰列出引用的原消息、**参考记忆文件与版本号**（点击直达记忆中心），以及 **✦ 拟稿 Worker 按需调用了技能** 微标（点击可查看本次注入的技能元数据）。
- **四项就地操作**：
  - **确认发送**：审核通过后签发 30 秒一次性 `grant` 并外发，发出后气泡带 `通过 AI 发送` / `编辑后发送` 标记；
  - **编辑**：直接修改拟稿文本，可点击「暂存 vN」保存草稿版本或「还原原文」；
  - **矫正（三分流）**：输入你的修改意见（例如「以后给对方发日程确认时附带会议室号，保持 2 行以内」），系统会自动路由分流为：
    - `case_only`（仅修正本条）
    - `rule`（自动沉淀为长期工作规矩，并提示 `已写入工作规矩`）
    - `knowledge`（沉淀为背景记忆）
    同时排队重拟新版本草稿；
  - **补充线索**：当草稿处于 `求助主人（ask_owner）` 状态（如需要主人拍板或提供关键事实）时，点击「补充线索」即可提供仅本次生效的上下文并触发重拟。
- **聚焦处理**：点击左侧分组栏的 **待审核**，即可过滤出所有存在未处理拟稿的会话，逐条快速审阅。

### 4.3 第 3 步：掌握多层安全防线

IM Superagent 内置六道互补防线，确保高自动化与零误发兼得：

1. **人工解锁审批密钥**：涉及真实发信、开启自动放行或退出安全演练前，需点击左下角账号卡片（或设置抽屉）中的 **解锁发送审核**，输入 `~/.dsh/data/dsh-im-superagent/approval-secret` 中的密钥。解锁态仅保存在当前浏览器同源会话中，刷新页面或重启宿主后需重新解锁。
2. **409 安全门禁硬拦截**：草稿生成后、审批前与最终投递前均会合并校验 `shared`、`dingtalk:default` 与当前会话的启用规矩（默认审稿超时 1500ms）及确定性规则检查（如字数/行数上限、禁裸长链接、禁内联图片、未核验 URL、显式 `@` 锚点等）。任何违规草稿会进入 `blocked_for_review` 红色状态，审批或发送接口返回 **HTTP `409`** 并展示具体拦截原因，拒绝放行。
3. **安全演练模式（`drill`）**：点击输入框上方或设置中的 **安全演练（禁外发）**，立即清空全部自动放行权限，并全局锁定人工发送、审核发送与建群操作，顶部弹出黄色警示条；切回「正常协作」必须通过有效解锁校验。
4. **单会话「一键放行」**：在单个会话顶部开启 **一键放行** 前，必须勾选「我理解消息发出后无法通过接口撤回」并确认。放行**仅对该会话开启之后的新拟稿生效**（绝不补发历史待审稿），且仍需通过全部安全门禁校验。
5. **红色「急停（E-Stop）」**：只要存在任意已开启放行的会话，会话顶栏与设置抽屉会自动亮起红色 **急停** 按钮，一键即可收回全部会话的放行权限并弹出收回数量提示。
6. **回复目录审计抽屉**：点击会话顶栏文件夹图标或左侧「回复目录」，可按「当前会话 / 全部会话」查看 **待审与拦截 / 求助主人 / 已处理**（含你在原钉钉客户端手动回复后自动标记的 `原生端已回复`）全量审计列表，点击任意条目直达原消息。

### 4.4 第 4 步：使用顶层统一「记忆」中心

点击顶部导航栏 **记忆**，进入跨渠道、账号与会话三维隔离的统一记忆中心：

- **作用域切换**：右上角下拉框支持切换 `钉钉 · 个人账号 (dingtalk:default)`、`跨渠道共享 (shared)` 及任意单个会话 (`conv:<id>`)。所有写操作均携带乐观锁 `baseRevision`，防止并发覆盖。
- **工作规矩（Rules）**：按「主动私聊 / 私聊回复 / 群消息」分类管理硬性约束，支持勾选启停、配置可执行检查项（如 `3行`、`80字`、`禁裸长链接`、`显式@锚点`、`时间节点明确` 等）。改写已有规矩正文时会生成新 ID 并保留原规矩审计链。
- **背景记忆（Notes）与 Steward 整理边界**：管理 `MEMORY.md`、`style.md`、`people.md`、`group-prompt.md` 等 Markdown 笔记。点击 **立即整理（Steward）** 后，记忆管家会自动归并杂项并生成新快照——**架构级强约束保证 Steward 没有任何规矩写接口，严禁触碰 `notes/rules/*` 目录**，同时外部非受管文件会保留原字节不被覆盖。
- **版本与回滚（Snapshots）**：每次主人修改、矫正沉淀或 Steward 整理都会留下不可篡改快照，点击任意历史版本的 **一键回滚** 即可原子恢复为新版本。
- **分层上下文注入预览**：点击右上角 **预览注入**，可实时查看拼接后的脱敏 XML 上下文与 Token 估算，确认零本机路径泄漏。

### 4.5 第 5 步：配置人设指令与本地 `SKILL.md` 技能

切回 **IM** 页签，点击右上角齿轮图标打开 **工作台设置** 3 页签抽屉：

1. **常规**：切换正常协作 / 安全演练模式、查看 DWS 实时连接与大脑就绪状态、解锁发送审核、配置自动屏蔽企业机器人与系统服务号、集中管理/收回白名单放行会话。
2. **人设与指令**：直接编辑 `总体风格 · style.md`、`称呼规范与联系人 · people.md` 与 `群聊约束 · group-prompt.md`，保存后与顶层「记忆中心」账号笔记实时双向同步。
3. **技能（本地 `SKILL.md` 引用）**：
   - 点击 **从 Finder 选择本地 SKILL.md…**（调用 macOS 原生文件选择器）或 **手动输入路径**（支持 `~/...` 或绝对路径，指向 `SKILL.md` 或包含它的目录）；
   - 系统**只保存本地引用路径与 Frontmatter 元数据，绝不复制或上传正文**；移除引用时原文件完整保留；若原文件被移动或格式无效，卡片会诚实标注 `● 文件缺失` 并支持「重新定位」。

#### 标准本地 `SKILL.md` Frontmatter 示例

一个合法的本地技能文件大小不得超过 256 KB，开头必须包含 YAML Frontmatter（至少含 `name` 和 `description` 字段）：

```markdown
---
name: weekly-report-helper
description: 周报与里程碑纪要整理：将零散群消息提炼为已完成项、风险清单与下周计划。
---

# 周报与里程碑纪要整理指引

1. 先按模块归类本周已完成交付物，并标注对应责任人。
2. 明确列出阻塞项、风险等级与预期解决时间节点。
3. 控制总长度在 150 字以内，便于在 IM 中快速阅读。
```

#### 渐进式披露（Progressive Disclosure）原理

点击技能页签中的 **预览拟稿 Worker 技能注入**，可以看到系统注入给拟稿模型的 `<available-skills>` 片段：

```xml
<available-skills>
Request {"read_skill":"id"} to read_skill(id) only when needed.
<skill id="skill-weekly" name="weekly-report-helper"><description>周报与里程碑纪要整理：将零散群消息提炼为已完成项、风险清单与下周计划。</description></skill>
</available-skills>
```

- **默认只披露元数据**：系统仅将已启用且可读技能的 `id`、`name` 与 `description` 注入提示词，大幅节省上下文 Token；
- **按需受控只读**：只有当拟稿 Worker 判断确实需要某技能时，才通过受控协议请求 `read_skill(id)` 只读加载该技能正文（单次拟稿最多读取 **2 个**不同技能，且自动脱敏路径）；模型不具备任意文件读取或命令执行工具。

---

## 5. 升级同步、多 Worktree 隔离开发与常见问题排错

### 5.1 常驻主工作树更新与自动重部署（`sync-main`）

当新代码合入远端 `origin/main` 后，在干净的主工作树 `main` 分支执行：

```sh
# 先只读预检是否有更新或需要重部署（不改动 HEAD、不启停进程）
scripts/dsh-im-superagent sync-main --dry-run

# 正式快进并完成安装、构建、同端口重启与健康检查
scripts/dsh-im-superagent sync-main
```

`sync-main` 严格要求主工作树在 `main` 且工作区完全干净，只允许 `--ff-only` 快进，依次完成 `pnpm install --frozen-lockfile` → `pnpm build` → `upgrade-host` → `restart` → `status`，全部健康后才原子写入 `runtime/deployed-commit`。如需在当前提交强制重建并重启，可使用 `sync-main --force-deploy`。

本地调试或手动变更构建后，也可以直接同端口安全重启：

```sh
pnpm verify && scripts/dsh-im-superagent restart
```

### 5.2 多需求 Worktree 隔离开发（绝不污染 `58199`）

开展新需求开发或独立验收时，务必从最新 `origin/main` 检出独立分支与 worktree：

```sh
git fetch origin
git worktree add -b feature/my-task ../im-my-task origin/main
cd ../im-my-task
scripts/dsh-im-superagent env
```

控制器会自动识别非 `main` 分支与 linked worktree：
- **自动隔离端口**：按绝对路径哈希分配 `58200–58999` 范围内的独立端口（也可用 `--port` 或 `DSH_IM_SUPERAGENT_PORT` 指定）；
- **自动隔离数据**：默认使用 `~/.dsh/data/dsh-im-superagent-worktrees/<hash>`（可用 `--data-dir` 或 `DSH_IM_SUPERAGENT_DATA_DIR` 覆盖）；
- **强制防误触**：在非主工作树显式或隐式指定 `58199` 或 `~/.dsh/data/dsh-im-superagent` 会被立即拒绝。

### 5.3 可选：本机模型探针与真实核心链路验证

默认启动与重启保持 DeepSeek 官方账号登录与 `dingtalkModelJobs: true` 开启（可在页面直接点击「登录」DeepSeek 账号或添加 API Key）；若需启用 `~/.dsh/settings.yaml` 中的本机 `llm-pi-ai` provider，可按需开启并执行合成探针：

```sh
# 启用本机 llm-pi-ai 默认模型（宿主已停止时用 start --enable-local-llm）
scripts/dsh-im-superagent restart --enable-local-llm

# 运行固定合成探针，返回 {"modelProbe": "matched"} 即验证通过
scripts/dsh-im-superagent probe-model

# 验证完毕后关闭 llm-pi-ai 并回到官方 DeepSeek 模型配置
scripts/dsh-im-superagent restart

# 在完全隔离的临时端口与临时目录运行真拟稿 + 真矫正落记忆 + 二次真拟稿实测（0 次真实外发）
pnpm verify:live-core
```

### 5.4 常见问题速查表

| 现象 / 报错 | 常见原因 | 解决方案 |
| --- | --- | --- |
| 打开 `http://127.0.0.1:58199/` 返回 `401 Unauthorized` | 新浏览器或清理 Cookie 后直接访问，未经过宿主认证引导 | 运行 `scripts/dsh-im-superagent open` 重新完成本机引导登录，并在同源地址操作 |
| 点击发送、开启放行或退出演练弹出解锁框 / `403 approval_required` | 尚未解锁发送审核，或页面刷新 / 宿主重启导致内存解锁态失效 | 点击 **解锁发送审核**，输入 `~/.dsh/data/dsh-im-superagent/approval-secret` 中的 64 位十六进制密钥 |
| 审核发送或修改记忆返回 `409` | （1）草稿命中安全门禁（`blocked_for_review`）；（2）草稿或记忆 `baseRevision` 过期冲突 | 拦截稿请先查看卡片内「拦截原因」并编辑修正；版本冲突请点击刷新/放弃本地修改重新读取最新版本 |
| 状态显示 `signed_out` / `cli_unavailable` | `dws` 未登录、token 失效或不在 `PATH` 中 | 执行 `which dws`、`dws auth status --readonly`、`dws profile list` 重新认证后点击「刷新状态」 |
| 启动报 `The selected port is in use` | 目标端口已被其他进程占用 | 脚本不会强杀未知进程；用 `lsof -nP -iTCP:58199 -sTCP:LISTEN` 核查，非主工作树请改用 `--port <空闲端口> --data-dir <独立目录>` |
| 首次启动或升级后担心数据损坏，如何备份与回滚？ | 升级跨版本前未配对备份状态库与记忆目录 | 先执行 `scripts/dsh-im-superagent stop`，**成对备份** `state/` 与 `memory/` 并保留原始目录权限；如需回滚代码，停机后恢复配对备份并切回目标版本再启动（详细升级与回退步骤见 [M1-A 接口与升级说明](IM_API.md#升级与回退)） |

---

## 下一步阅读

- [本机真实宿主部署与只读核验规范](LOCAL_HOST.md)
- [M1-A 工作台与记忆中心接口说明](IM_API.md)
- [系统架构与迁移边界](../ARCHITECTURE.md)
- [协作契约与工程门禁](../AGENTS.md)
- [通用 GitHub / 飞书工单部署指南](../SETUP.md)
