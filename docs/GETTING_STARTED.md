# IM Superagent 完整入门安装与使用教程

**IM Superagent（插件包名：`dsh-superagent`）是一个老板视角的 Agent 钉钉工作台**——告别不可控、不可审计的黑盒数字员工，让你在 1:1 Mac 原生钉钉体验里清清楚楚地看着 AI 为你工作：**看得见**（原生 Worker 工具调用轨迹全透明）、**审得住**（Worker 禁直连外发 + 409 安全门禁硬拦截）、**训得会**（一句矫正落盘单轨 `MEMORY.md`）、**越用越像你**（跨会话全局生效 + 本地 `SKILL.md` 渐进式披露）。

本教程面向首次安装与使用的终端用户，带你从环境准备、DSH `0.3.0-rc.4` 插件安装、DeepSeek 官方账号登录与钉钉接入，到熟练掌握全部日常功能与排错。

> **安全边界提示**：IM Superagent 默认拒绝任何静默外发。Worker 只能生成拟稿并回传审核队列，真实发送必须由你在本机同源面板中确认。
>
> **视频速览**：[![IM Superagent 有声演示封面](assets/im-superagent-demo-poster.png)](assets/im-superagent-demo.mp4)
> **[▶ 观看完整 106 秒高清有声演示视频（8.5 MB · 100% 脱敏）](assets/im-superagent-demo.mp4)**

---

## 1. 核心能力总览

| 能力模块 | 你能获得什么 | 安全与体验亮点 |
| --- | --- | --- |
| **1:1 Mac 原生钉钉工作台** | 真实风格联系人头像、4 宫格群聊拼图、日程/文档/通知富消息卡片与 4 条可拖拽分割线 | 彻底告别冗余的「发送审核密钥」弹窗；浏览历史仅入展示缓存，不篡改未读与归档 |
| **原生 SuperAgent 派单** | 收到私聊或群聊 `@我` 时自动调度原生 Worker 查实时信息（联网检索、读写工作区、按需调用技能） | 点击 **「查看运行轨迹」** 直达左侧 **「钉钉工作台」** 原生 Worker 会话，严禁 Worker 直连钉钉外发 |
| **审后外发与多层门禁** | 每条草稿先审后发，支持确认发送、就地编辑、一句矫正、安全演练、单会话一键放行与红色急停 | 本机同源 30 秒一次性授权；草稿若触碰 `SOUL.md` 绝不越界红线，**409 安全门禁** 立即硬拦截 |
| **Orca 同构单轨记忆** | 全钉钉账号统一管理 **灵魂（`SOUL.md`）**、**长期记忆（`MEMORY.md`）** 与 **详细笔记（`memory/<topic>.md`）** | 助手根据矫正与实际回复自动学习，查看主题笔记与历史归档时可搜索具体内容 |
| **精简 4 页签设置与本地技能** | `常规与协作 / 安全与门禁 / 本地技能 / 灵魂与记忆` 四页签 Mac 弹窗，从 Finder 一键引用本地 `SKILL.md` | 渐进式披露：上下文仅注入技能名称与简介元数据，Worker 按需只读加载正文，原文件完全留在本地 |

---

## 2. 环境准备与快速安装

### 2.1 运行环境要求

- **操作系统**：macOS（支持原生 Finder 技能选择器）
- **Node.js**：`^22.19.0 || >=24.0.0`
- **pnpm**：`11.7.0`（可通过 `corepack enable && corepack prepare pnpm@11.7.0 --activate` 启用）
- **DSH**：`@deepseek-ai/dsh@0.3.0-rc.4`
- **钉钉 CLI（`dws`）**：用于本机钉钉消息实时收发与历史读取

先在终端检查基础环境与钉钉登录状态：

```sh
node -v
pnpm -v
which dws && dws auth status --readonly
dws profile list
```

如果 `dws` 尚未登录，请先在本机终端执行 `dws auth login` 完成授权。

### 2.2 一句话让 Coding Agent 自动陪你装好（推荐）

直接对你的 Coding Agent 说：

> 请阅读本仓库中的 `SETUP.md`，带我一步步安装并配置 IM Superagent。

Agent 会逐题确认你的偏好并给出完整计划，待你确认后自动完成依赖构建、独立 Profile 初始化与配置写入（详见 [SETUP.md](../SETUP.md)）。

### 2.3 手动安装与首次启动

1. **安装 DSH `0.3.0-rc.4` 并构建插件**：

   ```sh
   npm install -g @deepseek-ai/dsh@0.3.0-rc.4
   git clone <仓库地址> dsh-im-superagent
   cd dsh-im-superagent
   pnpm install --frozen-lockfile
   pnpm build
   ```

2. **创建独立的 DSH Web Profile 并挂载本插件**（仅首次安装执行；已有 Profile 请勿重复执行 `--from-default-profile`）：

   ```sh
   dsh --profile im-superagent --from-default-profile web --dump-config > /dev/null
   dsh plugin --profile im-superagent add "link:$PWD"
   mkdir -p ~/.dsh/data/im-superagent/{state,memory}
   ```

3. **配置 `~/.dsh/profiles/im-superagent/cordis.patch.yml`**（将其中的 `<HOME>` 与 `<DWS_PATH>` 替换为你的实际路径，例如通过 `which dws` 获取，端口可设为任意空闲本地回环端口如 `58210`）：

   ```yaml
   - id: webserver
     config:
       host: 127.0.0.1
       port: 58210
   - id: dsh-superagent-github
     disabled: true
   - id: dsh-superagent-feishu
     disabled: true
   - id: dsh-superagent
     config:
       stateDir: <HOME>/.dsh/data/im-superagent/state
       memoryDir: <HOME>/.dsh/data/im-superagent/memory
       dingtalkEnabled: true
       dingtalkModelJobs: true
       dingtalkCli: <DWS_PATH>
   ```

4. **启动工作台并登录 DeepSeek 官方账号**：

   ```sh
   dsh --profile im-superagent
   ```

   在浏览器打开终端输出的本地访问地址后：
   - 点击首页登录入口，使用你的 **DeepSeek 官方账号** 登录（或在模型设置中添加 API Key）；
   - 点击左侧栏 **Superagent** 图标，首屏即为 **IM → 钉钉工作台**。

### 2.4 本地数据目录说明

所有运行状态与记忆均保存在你本机私有目录中，升级或备份时建议成对保留：

| 目录 | 用途 |
| --- | --- |
| `~/.dsh/data/im-superagent/state/` | 本地消息归档、待审草稿、放行白名单与审计数据库 |
| `~/.dsh/data/im-superagent/memory/` | 账号级单轨记忆（`SOUL.md`、`MEMORY.md`、`memory/<topic>.md`）与历史版本快照 |

---

## 3. 五步上手核心功能

### 第 1 步：1:1 Mac 原生钉钉工作台与富消息卡片

进入 **Superagent → IM** 后，你可以像使用原生 Mac 钉钉客户端一样浏览全部私聊、群聊、`@我` 与待审核会话：

- **逼真头像与富卡片**：联系人头像、4 宫格群聊拼图与 `[日程]`、`[文档]`、`[工作通知]` 等钉钉富卡片原生渲染；
- **4 条可拖拽分割线**：分组栏、会话列表、回复目录与输入区均支持自由拖拽比例，**双击分割线**一键恢复默认布局；
- **待审核聚焦**：点击左侧分组栏 **待审核**，即可只看当前需要你拍板把关的会话。

![1:1 Mac 原生钉钉工作台与拟稿待审核卡片](assets/screenshots/01-workbench-draft-review.png)

### 第 2 步：原生 SuperAgent 派单与「查看运行轨迹」

当同事发来消息需要查实时天气、翻阅本地日程或核对发布清单时：

1. 消息下方会亮起轻量的 **正在拟稿中** 卡片，由 SuperAgent 统一派单给隔离沙箱内的原生 Worker；
2. 点击卡片上的 **「查看运行轨迹」**（拟稿完成后为 **「查看会话」**），即可直达 DSH 左侧工作区 **「钉钉工作台」** 下的专属 Worker 会话，完整查看联网搜索、文件读取与技能调用每一步结果；
3. 看完后点击右上角悬浮的 **「← 返回钉钉会话」**，精准回到原会话与原草稿。

![钉钉工作台原生 Worker Session 运行轨迹页](assets/screenshots/02-worker-trace-session.png)

### 第 3 步：一句「矫正」沉淀单轨长期记忆，跨会话全局生效

对草稿满意时，直接点击 **确认发送**（本机同源自动签发 30 秒一次性授权，发出后气泡清晰标注 **通过 AI 发送**）；如果希望调整语气或补充长期约定：

1. 点击拟稿卡片上的 **矫正**；
2. 写下以后该怎么处理这类消息，点击 **提交并重拟**。系统会自动记入账号长期记忆并重新拟稿，不会改动灵魂或直接发送；
3. 切到另一位同事的会话，刚才记入 `MEMORY.md` 的偏好会立刻在新拟稿中生效，彻底告别重复交代。

### 第 4 步：使用极简 Mac 原生「记忆」中心

点击顶部导航栏 **记忆**，即可浏览全账号共享的记忆。无需手写 Markdown。

- **灵魂（`SOUL.md`）** 显示身份和沟通方式，助手可按主人的长期偏好更新。
- **长期记忆（`MEMORY.md`）** 每行记录一条带日期的事实。点击「忘却」即可将该条移至归档。
- **主题笔记（`memory/<topic>.md`）** 按人或项目查看详情。助手只在需要时读取正文。
- **历史归档（`memory/archive.md`）** 保留忘却、替换和整理移出的内容，标明移入日期。

关闭草稿时可以填写原因。确认发送、直接改稿和在钉钉原生端自行回复，也会帮助助手学习。记忆每六小时自动整理，超过体量限制会提前整理。右栏显示上次整理时间，也可以点击「立即整理」。

![极简 Mac 原生 Orca 账户记忆中心](assets/screenshots/03-orca-memory-center.png)

### 第 5 步：精简 4 页签 Mac 设置与本地 `SKILL.md`

点击工作台右上角齿轮图标打开 **工作台设置** 弹窗，4 个页签井然有序：

1. **常规与协作**：一键切换 **正常协作** 与 **安全演练（禁外发）**，或开启自动屏蔽企业机器人与系统服务号；
2. **安全与门禁**：搜索联系人或群聊，管理全局一键放行、黑白名单和已屏蔽会话。名单会与会话顶部开关同步；
3. **本地技能**：点击 **从 Finder 选择本地 SKILL.md…** 或手动输入路径（如 `~/.dsh/skills/release-brief/SKILL.md`），随时开关生效状态，点击 **预览拟稿 Worker 技能注入** 可查看实际注入的元数据摘要；
4. **灵魂与记忆**：一览当前长期记忆条数、主题笔记数量与上次整理时间，一键直达记忆中心。

![精简 4 页签 Mac 钉钉设置页与本地 SKILL.md 开关管理](assets/screenshots/04-mac-settings-skills.png)

#### 标准本地 `SKILL.md` 示例

本地技能文件需小于 256 KB，顶部包含 `name` 与 `description` 两个 YAML Frontmatter 字段：

```markdown
---
name: release-brief
description: 发版与评审回复规范：自动核对日程、会议室与灰度检查清单，输出简洁可执行的回复草稿。
---

# 发版与评审回复指引

1. 日程确认回复统一附上准确时间与会议室位置。
2. 涉及灰度发版时，简要同步回滚预案与监控检查责任人。
3. 整体控制在 2–3 行以内，方便同事在 IM 中一眼读完。
```

**渐进式披露原理**：系统仅保存本地路径与 Frontmatter 元数据，**不复制、不上传技能正文**。拟稿上下文只注入 `<available-skills>` 名称与简介列表；仅当 Worker 判定当前问题需要某项技能时，才会通过原生 `skill` 工具按需只读加载正文，并在草稿卡片上透明标注已调用技能。

---

## 4. 安全外发防线一览

IM Superagent 内置多层互补门禁，让你既能放心提效、又绝不担心 AI 越权误发：

1. **Worker 零外发权限**：拟稿 Worker 在隔离沙箱内工作，没有任何直连钉钉发送消息的工具或凭据；
2. **同源 30 秒一次性授权**：点击「确认发送」时，面板自动通过本机同源安全头申请 30 秒单次 `grant`（严格绑定目标会话、引用消息与正文哈希），用完即失效；
3. **409 安全门禁硬拦截**：草稿生成后与发信前均会核对 `SOUL.md` 绝不越界红线与确定性外发规则；任何越界承诺（如未经授权的报价折扣、未核验外链等）都会标红进入拦截状态并返回 **HTTP `409`**，拒绝放行；
4. **安全演练模式**：随时一键切入 **安全演练（禁外发）**，立即收回全部自动放行权限并全局锁定一切人工与审核发送；
5. **一键放行与急停**：默认由你审核。可先在会话顶部开启，加入白名单。等 AI 熟悉你的习惯后，再到「安全与门禁」开启全局放行。黑名单始终需要人工审核。全局开启时，关闭会话放行会将它加入黑名单。全局关闭时，关闭会话放行会把它移出白名单。移出任一名单后，跟随全局设置。
6. **暂停与恢复**：急停、进入演练或重启后保留设置，所有自动回复暂停。回到正常协作后，在「安全与门禁」确认恢复放行，仅对之后收到的新消息生效。已提交给钉钉的消息无法在这里撤回。

---

## 5. 常见问题与排错

| 现象 / 报错 | 常见原因 | 解决方法 |
| --- | --- | --- |
| 打开工作台提示未登录或 `401` | 浏览器尚未完成 DSH 本机引导登录，或清理了 Cookie | 通过终端启动后打印的本机引导链接重新打开浏览器，并在同一地址下操作 |
| 发送时提示 `409` 拦截或版本冲突 | 1）草稿命中 `SOUL.md` 红线被 409 安全门禁拦截；2）草稿或记忆在别处更新导致版本过期 | 查看卡片内红色「拦截原因」并编辑/矫正修正；若是版本冲突，刷新读取最新版本后重试 |
| 钉钉连接显示未登录或不可用 | `dws` 会话过期、未登录或未加入 `PATH` | 终端运行 `which dws` 与 `dws auth status --readonly`，重新执行 `dws auth login` 后在面板点击「刷新状态」 |
| 启动提示端口已被占用 | `cordis.patch.yml` 中配置的本地回环端口正被其他程序使用 | 修改 `webserver.port` 为其他空闲回环端口后重新启动 `dsh --profile im-superagent` |
| 本地技能卡片显示 `● 文件缺失` | 引用的本地 `SKILL.md` 被移动或重命名 | 点击卡片上的 **重新定位** 重新选择新路径，或点击 **移除引用**（原文件不会被删除） |
| 升级前如何备份数据 | 跨版本升级前希望保留完整聊天归档与记忆历史 | 先停止 `dsh` 进程，成对备份 `~/.dsh/data/im-superagent/state/` 与 `memory/` 目录后再更新构建 |

---

## 下一步阅读

- [README](../README.md)：产品全景概览与视频导览
- [SETUP.md](../SETUP.md)：Agent 引导式安装协议
- [000 Philosophy](000-philosophy.md) – [008 Cookbook](008-cookbook.md)：架构设计理念、权限模型与扩展指南
- [AGENTS.md](../AGENTS.md)：仓库维护者开发规范与工程门禁
