# IM Superagent 完整入门安装与使用教程

**IM Superagent（插件包名：`dsh-im-superagent`）是基于 DSH（DeepSeek Harness）打造的钉钉数字员工工作台**——直接以你本人的真实钉钉身份接收和回复消息，在熟悉清晰的桌面工作台里实现 **自动拟稿可看详情**、**极简矫正自动记入记忆且跨会话生效**、**先审后放到一键放行与黑白名单同步**，以及 **AI 自动维护的只读账号记忆中心**。

本教程面向首次安装与使用的终端用户，带你从环境准备、DSH `0.3.0-rc.4` 插件安装、DeepSeek 官方账号登录与钉钉接入，到熟练掌握全部日常功能与排错。

> **安全提醒**：IM Superagent 默认先由你人工审核确认再发出消息。只有在你主动为特定联系人或全局开启「一键放行」后，系统才会自动发送通过检查的新回复，且随时可一键急停。
>
> **视频速览**：[![DSH 钉钉数字员工工作台有声演示封面](assets/im-superagent-demo-poster.png)](assets/im-superagent-demo.mp4)
> **[▶ 观看完整 101 秒高清有声演示视频（3.4 MB · 100% 脱敏）](assets/im-superagent-demo.mp4)**

---

## 1. 核心能力总览

| 能力模块 | 你能获得什么 | 体验亮点 |
| --- | --- | --- |
| **DSH 钉钉数字员工工作台** | 左侧顶部提供主对话入口，下方为各个联系人的独立对话；真实风格头像、4 宫格群聊拼图与日程/文档富卡片自然呈现 | 直接以你本人的真实钉钉身份收发消息，4 条分割线自由拖拽，双击恢复默认 |
| **自动拟稿与详情可看** | 收到私聊或群聊 `@我` 消息时自动查天气、对日程并起草回复，等在待审核卡片里 | 点开 **「查看会话」** 即可查看正在拟稿的对话详情，看完点击 **「← 返回钉钉会话」** 一键回来 |
| **极简矫正与跨会话生效** | 点击 **「矫正」** 仅弹出一个极简输入框，直接说以后该怎么处理，无需手选保存选项 | 自动记入全账号长期记忆并立即重拟；发出后标注 **「通过 AI 发送」** 全程可追溯，切到其他同事会话立即生效 |
| **一键放行与黑白名单** | 先人工审核驯化，成熟后按联系人或全局开启 **「一键放行」**，白名单常开、黑名单常禁 | 会话顶部开关与 **安全与门禁** 名单实时双向同步，支持一键 **「急停」** 与 **「安全演练（禁外发）」** |
| **只读账号记忆与实用设置** | 账号记忆中心统一展示 `SOUL.md`、`MEMORY.md`、`memory/<topic>.md` 与历史归档；支持灵活调整并发处理数与自动过滤机器人 | `SOUL.md` 与长期记忆全由 AI 自动学习维护，不用人手修改，随时可一键忘却或立即整理 |

---

## 2. 环境准备与快速安装

### 2.1 运行环境要求

- **操作系统**：macOS
- **Node.js**：`^24.22.3 || >=26.13.1`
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

### 2.2 路径 A：已有 DSH（已有自己的 Profile），一条命令直接安装

如果你已经在使用 DSH（例如默认的 `web` 环境或自己的自定义 profile），**不需要另建独立 profile**，直接把本插件装进你现有环境即可，原有的模型、其他插件与 `cordis.patch.yml` 配置都会完整保留：

1. **插件在 npm 公开发布后，一条命令装入现有 Profile**：

   ```sh
   dsh plugin --profile web add dsh-im-superagent
   ```

   **本地源码安装（备选）**。尚未发布或想使用源码时，改用下面的命令。已有源码可跳过第一行，安装后请保留该目录。

   ```sh
   git clone https://github.com/parkerdu/dsh-im-superagent.git && cd dsh-im-superagent
   pnpm install --frozen-lockfile && pnpm build
   dsh plugin --profile web add .
   ```

   > 如果你平时使用自定义 profile，把 `--profile web` 改为 `--profile <你的profile名>` 即可（DSH `0.3.0-rc.4` 的 `dsh plugin` 要求显式传入 `--profile`；Electron 桌面端内置的 `desktop` profile 需通过桌面端内置命令或插件页管理）。

   **旧版升级提示**：如果要从旧包迁移到 npm 版，且当前 Profile 已安装旧包 `dsh-superagent`，请先备份 Profile，停用 DSH，执行 `dsh plugin --profile web remove dsh-superagent` 后再安装新包。保留已有数据和配置中的 `id: dsh-superagent`。

2. **补充 3 行本地数据目录配置**：

   打开 `~/.dsh/profiles/<profile>/cordis.patch.yml`（默认即 `~/.dsh/profiles/web/cordis.patch.yml`）。如果文件里已有其他配置，在末尾追加以下 3 行；如果当前只是一个空数组 `[]`，直接替换为这 3 行（将 `<你的用户名>` 改为本机用户名）：

   ```yaml
   - id: dsh-superagent
     config:
       stateDir: /Users/<你的用户名>/.dsh/data/dsh-im-superagent/state
   ```

   > 其余常用项均已开箱默认启用：钉钉通道（`dingtalkEnabled: true`）、模型拟稿与记忆任务（`dingtalkModelJobs: true`）、`dws` 命令自动查找（`dingtalkCli: dws`）以及默认记忆目录（`~/.dsh/data/dsh-im-superagent/memory`）。若本机有多个钉钉企业账号，或 `dws` 不在默认 `PATH` 中，可按需在同一 `config:` 下补充 `dingtalkProfile` 或 `dingtalkCli`。

3. **重启 DSH Web 并刷新浏览器**：

   确认钉钉 CLI 已登录（`dws auth status --readonly`），重启 `dsh web`（或 `dsh --profile <你的profile名>`）并在浏览器刷新页面，左侧栏就会出现 **Superagent** 图标，点击即进入 **钉钉数字员工工作台**。

### 2.3 路径 B：从未用过 DSH，3 步从零快速上手

1. **第 1 步：安装 DSH 并完成 DeepSeek 账号登录**

   ```sh
   npm install -g @deepseek-ai/dsh@0.3.0-rc.4
   dsh web
   ```

   首次运行 `dsh web`（`dsh --profile web` 的官方简写）会自动初始化默认的 `web` 环境并打开浏览器。在页面首页登录你的 **DeepSeek 官方账号**（或在 **设置 → 模型** 填入 DeepSeek API Key），登录完成后在终端按 `Ctrl+C` 暂时退出。

2. **第 2 步：一条命令把本插件装入默认 `web` 环境**

   ```sh
   dsh plugin --profile web add dsh-im-superagent
   ```

   上述命令适用于 npm 公开发布后。未发布时请按路径 A 获取并构建源码，再从仓库根目录改用以下命令：

   ```sh
   dsh plugin --profile web add .
   ```

   打开 `~/.dsh/profiles/web/cordis.patch.yml`，将默认的 `[]` 替换为以下 3 行（把 `<你的用户名>` 改为本机用户名）：

   ```yaml
   - id: dsh-superagent
     config:
       stateDir: /Users/<你的用户名>/.dsh/data/dsh-im-superagent/state
   ```

3. **第 3 步：完成钉钉登录并启动 DSH Web，即刻开用**

   ```sh
   dws auth login
   dsh web
   ```

   浏览器打开后，点击左侧栏 **Superagent** 图标，首屏即为 **钉钉数字员工工作台**。

### 2.4 可选方式：Coding Agent 引导安装、独立 Profile 与卸载

- **让 Coding Agent 陪你装好**：直接对你的 Coding Agent 说：

  > 请阅读本仓库中的 `SETUP.md`，带我一步步安装并配置 IM Superagent。

  Agent 会自动探测本机是否已有 DSH 与已有 profile，优先装入现有环境，无则引导安装 DSH 到默认 `web`（详见 [SETUP.md](../SETUP.md)）。

- **如需单独隔离运行（可选）**：仅当你希望把钉钉工作台与日常 DSH 会话分开启停时，可新建一个独立 profile（仅首次创建时运行 `--from-default-profile`，之后切勿重复执行以免覆盖配置）：

  ```sh
  dsh --profile im-superagent --from-default-profile web --dump-config > /dev/null
  dsh plugin --profile im-superagent add dsh-im-superagent
  ```

  按 2.2 节在 `~/.dsh/profiles/im-superagent/cordis.patch.yml` 中写入 `stateDir`（如需自定义端口可追加 `webserver` 配置），再运行 `dsh --profile im-superagent` 即可。

- **升级与卸载**：
  - 升级：通过 npm 安装的用户运行 `dsh plugin --profile web add dsh-im-superagent@latest`。源码用户在仓库目录执行 `git pull && pnpm install --frozen-lockfile && pnpm build`，随后重启 `dsh web`（或对应 profile）；
  - 卸载：执行 `dsh plugin --profile web remove dsh-im-superagent`（自定义 profile 替换为对应名称）即可干净移除插件，本机数据目录默认保留以便备份。

### 2.5 本地数据目录说明

所有运行状态与记忆均保存在你本机私有目录中（首次启动自动创建），升级或备份时建议成对保留：

| 目录 | 用途 |
| --- | --- |
| `~/.dsh/data/dsh-im-superagent/state/` | 本地消息归档、待审草稿、黑白名单与放行状态（由 `stateDir` 指定） |
| `~/.dsh/data/dsh-im-superagent/memory/` | 全账号共享的纯 Markdown 记忆（`SOUL.md`、`MEMORY.md`、`memory/<topic>.md`、`memory/archive.md`） |

---

## 3. 五步上手核心功能

### 第 1 步：认识工作台与待审拟稿卡片

打开 DSH 工作台后，左侧栏顶部是 **主对话** 入口，下方是 **工作台**；进入钉钉工作台后，中间列表按联系人与群聊呈现每一条独立对话，直接以你本人的真实钉钉身份接收和回复消息：

- **自动拟稿等待把关**：同事发来消息时，消息下方自动出现 **Superagent 拟稿** 卡片；
- **随时查看拟稿对话详情**：想了解它是怎么查天气、对日程得出草稿的，只需点开卡片右上角的 **「查看会话」** 即可看到拟稿对话详情，看完点击顶部 **「← 返回钉钉会话」** 一键返回原对话；
- **待审核聚焦**：点击左侧分组栏 **待审核**，即可集中处理当前需要你确认的回复。

![DSH 钉钉数字员工工作台主界面与待审拟稿卡片](assets/screenshots/01-workbench-draft-review.png)

### 第 2 步：极简「矫正」自动落记忆，发送可追溯且跨会话生效

如果草稿还不够贴合你的表达习惯，无需手动复制改写：

1. 点击拟稿卡片上的 **「矫正」**，只弹出一个极简输入框（无任何手动勾选保存项）；
2. 直接写下你希望的回复方式（例如：「以后汇报安排先给结论和时间，控制在两行以内。」），点击 **「提交并重拟」**；
3. 系统会自动把你的习惯沉淀进全账号长期记忆，并立刻为你重拟一版精炼草稿；
4. 点击 **「确认发送」** 后，消息以你本人身份发出并在气泡下方标注 **「通过 AI 发送」**，每条回复都清晰可追溯；
5. 切换到其他同事（例如陆羽）的对话，刚刚矫正形成的风格会立刻自动生效，不用重复交代。

![极简矫正单一输入框界面](assets/screenshots/02-simple-correction-cross-session.png)

### 第 3 步：从人工审核演进到「一键放行」与黑白名单同步

我们推荐 **先审后放** 的渐进式使用节奏：

1. **前期人工审核驯化**：先保持默认人工审核，通过日常发送和随手「矫正」让数字员工充分沉淀专属你的个性化记忆；
2. **单会话一键放行**：等它熟悉某位同事的沟通节奏后，直接在该联系人详情页右上角点击 **「一键放行」** 并确认开启，后续通过检查的新回复将自动代你发出；
3. **全局黑白名单实时同步**：点击右上角齿轮打开 **工作台设置 → 安全与门禁**，刚刚在会话顶部开启一键放行的联系人会自动同步进 **白名单**；
   - **白名单**：始终允许一键放行（适合高频日常对接同事或内部群）；
   - **黑名单**：始终禁止一键放行（适合重要商务或外部联系人，必须人工把关）；
   - **全局一键放行**：开启后，除黑名单外的新回复默认自动发送；此时若在某会话顶部关闭一键放行，会自动将该会话加入黑名单；
   - **急停与恢复**：任何时候点击会话顶部 **「急停」** 或设置页 **「全部急停」** 都会立即暂停全部自动放行，但保留你的黑白名单设置，需要时随时恢复。

![安全与门禁中的一键放行与黑白名单配置](assets/screenshots/03-auto-release-acl-settings.png)

### 第 4 步：探索只读账号记忆中心（AI 自动维护）

点击顶部导航栏 **记忆**，即可透明浏览全钉钉账号共享的纯 Markdown 记忆文件——**全部由 AI 自动学习维护，无需你手动去写或编辑**：

- **灵魂（`SOUL.md`）**：记录你的身份定位、沟通风格与协作底线，由 AI 结合你的长期偏好持续维护；
- **长期记忆（`MEMORY.md`）**：按日期一行一条记录你的习惯与约定，每条右侧均提供 **「忘却」** 按钮，随时一键移入归档；
- **主题笔记（`memory/<topic>.md`）**：按联系人（如 `people.md`）与项目（如 `projects.md`）沉淀详细背景，需要时按需查阅；
- **历史归档（`memory/archive.md`）**：留存已忘却、替换或整理移出的历史条目，方便回看。

无论是提交「矫正」、确认发送、直接编辑草稿，还是你在原生钉钉端亲自回复，都会帮助数字员工越来越懂你。记忆会定期自动整理，你也可以在右上角随时点击 **「立即整理」**。

![极简只读账号记忆中心](assets/screenshots/04-readonly-memory-center.png)

### 第 5 步：按需调整实用设置

- **并发处理数量**：打开顶部 **设置 → 执行**，可按日常消息量调整 **并行工单数**，多条任务同时响应互不阻塞；
- **自动过滤与安全演练**：在 **工作台设置 → 常规与协作** 中，可一键开启自动屏蔽企业/群机器人与系统服务号（如工作通知、审批提醒），或随时切入 **安全演练（禁外发）** 体验完整拟稿流程而不触发任何真实外发；
- **本地技能扩展**：在 **工作台设置 → 本地技能** 中，可引用本机目录的 `SKILL.md` 文件（仅保存本地路径引用，原文件保留在你电脑上），把团队的周报或发版检查规范复用进日常回复。

---

## 4. 常见问题与排错

| 现象 / 报错 | 常见原因 | 解决方法 |
| --- | --- | --- |
| `dsh plugin add .` 报错缺少 `--profile` | DSH `0.3.0-rc.4` 的 `dsh plugin` 必须显式指定 `--profile <name>` | 改为 `dsh plugin --profile web add .`（自定义 profile 则替换为你的 profile 名） |
| 启动日志提示 `$.stateDir missing required value` | Profile 的 `cordis.patch.yml` 尚未配置 `dsh-superagent` 的本地数据目录 | 按 2.2 节在 `~/.dsh/profiles/<profile>/cordis.patch.yml` 中补充 `stateDir`（绝对路径）后重启 `dsh` |
| 打开工作台提示未登录 | 浏览器尚未完成 DSH 本机引导登录，或清理了 Cookie | 通过终端启动后打印的本机链接重新打开浏览器即可 |
| 草稿提示未通过审核或需复核 | 草稿内容可能涉及未经确认的承诺、未核验链接或信息已更新 | 查看卡片上的提示原因，点击「编辑」或「矫正」调整后再发送 |
| 钉钉连接显示未登录或不可用 | `dws` 登录会话过期、未登录或未加入 `PATH` | 终端运行 `which dws` 与 `dws auth status --readonly`，重新执行 `dws auth login` 后在面板点击「刷新状态」 |
| 启动提示端口已被占用 | 默认或自定义本地端口正被其他程序使用 | 启动时临时指定空闲端口（如 `dsh web --port 8080`），或在 `cordis.patch.yml` 中修改 `webserver.port` 后重启 |
| 开启一键放行后想临时全部暂停 | 需要先暂停自动回复，同时不想丢失配好的黑白名单 | 点击右上角 **「急停」** 或 **安全与门禁 → 全部急停**，设置会完整保留，后续可一键恢复 |
| 升级前如何备份数据 | 跨版本升级前希望保留完整聊天记录与记忆文件 | 先停止 `dsh` 进程，成对备份 `~/.dsh/data/dsh-im-superagent/state/` 与 `memory/` 目录后再更新构建 |

---

## 下一步阅读

- [README](../README.md)：产品全景概览与视频导览
- [SETUP.md](../SETUP.md)：Agent 引导式安装协议
- [000 Philosophy](000-philosophy.md) – [008 Cookbook](008-cookbook.md)：设计理念、权限模型与进阶参考
- [AGENTS.md](../AGENTS.md)：仓库维护者开发规范
