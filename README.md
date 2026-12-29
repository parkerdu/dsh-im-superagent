# IM Superagent

**基于 DSH（DeepSeek Harness）打造的钉钉数字员工工作台——以你本人的真实钉钉身份收发消息，先审后放，越用越像你。**

`IM Superagent`（插件包名 `dsh-im-superagent`，面板 ID `dsh-superagent`）是面向 [DSH（DeepSeek Harness）](https://www.deepseek.com/) `0.3.0-rc.4` 的一体化插件。它把熟悉的钉钉消息体验与透明可控的 AI 助手融为一体：

- **真实本人身份**：左侧顶部提供主对话入口，下面每一条都是与各个联系人的独立对话，直接以你本人的真实钉钉身份接收和回复消息；
- **自动拟稿 · 过程可看**：收到新消息后，数字员工自动查天气、对日程并起草回复等待你把关；点开 **「查看会话」** 即可查看它正在拟稿的对话详情，看完一键返回原对话；
- **极简矫正 · 跨会话生效**：草稿不够贴合？点击 **「矫正」**，在极简单一输入框里直接告诉它以后该怎么处理，无需手动勾选任何选项——提交后自动沉淀进账号记忆并立即重拟，切到其他同事对话立刻生效；
- **先审后放 · 一键放行与黑白名单**：前期推荐由你人工审核、边用边矫正；等积累足够多的个性化记忆后，即可按联系人或全局开启 **「一键放行」**，配合全局黑白名单与单会话右上角开关实时双向同步，重要联系人放进黑名单始终人工把关，随时可一键急停；
- **只读记忆中心 · AI 自动维护**：**`SOUL.md`**（沟通风格与底线）、**`MEMORY.md`**（长期习惯）、**`memory/<topic>.md`**（主题笔记）与历史归档全部由 AI 自动学习维护，无需人工手改，页面只读透明展示并支持随时一键忘却。

> **使用提示**：本项目面向个人与小团队日常效率协作。默认所有消息先审后发，在开启真实外发或一键放行前，请先确认钉钉账号登录状态与黑白名单配置。

---

## 产品演示 Demo

[![DSH 钉钉数字员工工作台有声演示（点击播放 101s 高清视频）](docs/assets/im-superagent-demo-poster.png)](docs/assets/im-superagent-demo.mp4)

**[▶ 观看完整有声高清演示视频（101s · 3.4 MB · 100% 脱敏）](docs/assets/im-superagent-demo.mp4)**

**演示章节导览（13 拍 Audio-First 音画同步，含中文神经网络配音与轻快科技感 BGM）：**

- `00:00 – 00:15` **DSH 钉钉数字员工工作台与真实身份**：开场定位 DSH 工作台，介绍左侧顶部主对话入口与下方各联系人独立对话，以本人真实钉钉身份收发消息
- `00:15 – 00:28` **自动拟稿与拟稿对话详情**：收到陈明消息后自动查天气、对日程并生成待审草稿；点开 **「查看会话」** 查看拟稿对话详情，一键返回原对话
- `00:28 – 00:57` **极简矫正、可追溯发送与跨会话生效**：单一输入框直接告诉 AI 以后怎么处理（无需手选落记忆），自动记入长期记忆并重拟精炼版草稿；发送后标注 **「通过 AI 发送」** 全程可追溯，切到陆羽对话验证新习惯立即自动生效
- `00:57 – 01:15` **先审后放：一键放行与黑白名单双向同步**：在陈明右上角开启 **「一键放行」**，打开 **「安全与门禁」** 亲眼看到陈明实时同步进白名单；将重要联系人林夏加入黑名单禁止放行，并展示全局放行与全部急停
- `01:15 – 01:41` **并发处理与只读记忆中心**：展示灵活调整并发处理数量，浏览只读账号记忆中心（`SOUL.md`、`MEMORY.md`、`people.md`、`archive.md`），强调全部由 AI 自动学习维护且随时可一键忘却

---

## 核心体验一览

### 1. DSH 钉钉数字员工工作台与待审拟稿
在熟悉的桌面工作台界面里直接以本人身份处理全部私聊、群聊与 `@我` 消息，真实风格头像、4 宫格群聊拼图与日程/文档富卡片自然呈现；收到新消息时就地弹出 **Superagent 拟稿** 卡片，支持 **查看会话 / 确认发送 / 编辑 / 矫正**，右上角集成单会话 **「一键放行」** 开关。

![DSH 钉钉数字员工工作台主界面与待审拟稿卡片](docs/assets/screenshots/01-workbench-draft-review.png)

### 2. 极简「矫正」自动落记忆，跨会话立即生效
点击 **「矫正」** 仅弹出一个极简输入框，没有任何繁琐勾选框——直接用自然语言说明以后怎么回复，点击 **「提交并重拟」** 即自动沉淀进全账号通用的长期记忆并刷新草稿；发送后的消息标注 **「通过 AI 发送」** 全程可追溯，切换到其他联系人的对话也会立刻按你的新习惯起草。

![极简矫正单一输入框界面](docs/assets/screenshots/02-simple-correction-cross-session.png)

### 3. 一键放行与黑白名单双向同步
前期由你审核把关、边用边驯化；熟悉你的习惯后，既可在单个联系人右上角点击 **「一键放行」**，也可在 **工作台设置 → 安全与门禁** 统一管理 **全局一键放行**、**白名单**（日常联系人始终允许）与 **黑名单**（重要联系人始终禁止）。会话头开关与全局名单实时双向同步，右上角与设置页均提供 **「急停 / 全部急停」** 随时暂停。

![安全与门禁中的一键放行与黑白名单配置](docs/assets/screenshots/03-auto-release-acl-settings.png)

### 4. 只读账号记忆中心（AI 自动维护）
点击顶部导航栏 **记忆**，透明查看全钉钉账号共享的纯 Markdown 记忆文件：
- **灵魂（`SOUL.md`）**：记录你的沟通风格与协作底线，由 AI 根据长期互动自动维护；
- **长期记忆（`MEMORY.md`）**：按日期一行一条沉淀你的个人习惯，单条支持一键 **「忘却」**；
- **主题笔记（`memory/<topic>.md`）**：按联系人（如 `people.md`）和项目（如 `projects.md`）自动归类背景详情；
- **历史归档（`memory/archive.md`）**：收录被忘却、替换或整理移出的历史记录，方便随时回溯。

![极简只读账号记忆中心](docs/assets/screenshots/04-readonly-memory-center.png)

---

## 快速安装与启动

前置要求：macOS、Node.js `^24.22.3 || >=26.13.1`、pnpm `11.7.0`（使用 DSH CLI 安装插件时需要）、钉钉 CLI（`dws`）。

### 路径 A｜已有 DSH（已有自己的 Profile）：一条命令直接安装

**无需新建独立 profile，保留你现有的模型、插件与个性化配置。** 插件在 npm 公开发布后，在终端运行：

```sh
dsh plugin --profile web add dsh-im-superagent
```

**本地源码安装（任选一种方式即可）**。如果插件尚未发布或你想从源码安装，请在仓库根目录构建并安装。已有源码可跳过第一行，安装后请保留该目录。

```sh
git clone https://github.com/parkerdu/dsh-im-superagent.git && cd dsh-im-superagent
pnpm install --frozen-lockfile && pnpm build
dsh plugin --profile web add .
```

> 使用自定义 profile？把上面命令中的 `--profile web` 改为 `--profile <你的profile名>` 即可（DSH `0.3.0-rc.4` 的 `dsh plugin` 必须显式指定 `--profile`）。

**旧版升级提示**：如果要从旧包迁移到 npm 版，且当前 Profile 已安装旧包 `dsh-superagent`，请先备份 Profile，停用 DSH，执行 `dsh plugin --profile web remove dsh-superagent` 后再安装新包。保留已有数据和配置中的 `id: dsh-superagent`。

首次启用时，在 `~/.dsh/profiles/<profile>/cordis.patch.yml`（默认即 `~/.dsh/profiles/web/cordis.patch.yml`）中补充 3 行本地数据目录配置（保留你原有配置；若文件当前只有 `[]`，直接替换即可；钉钉通道、模型拟稿与记忆目录均已开箱默认启用）：

```yaml
- id: dsh-superagent
  config:
    stateDir: /Users/<你的用户名>/.dsh/data/dsh-im-superagent/state
```

确认钉钉 CLI 已登录（`dws auth status --readonly`，未登录执行 `dws auth login`），重启 `dsh web`（或 `dsh --profile <你的profile名>`）并刷新浏览器，即可在左侧栏看到 **Superagent（钉钉数字员工工作台）**。

### 路径 B｜从未用过 DSH（从零快速上手）：3 步跑起来

1. **安装 DSH 并完成 DeepSeek 登录**

   ```sh
   npm install -g @deepseek-ai/dsh@0.3.0-rc.4
   dsh web
   ```

   首次运行 `dsh web` 会自动初始化默认的 `web` 环境并在浏览器打开 DSH Web。在页面中完成 **DeepSeek 官方账号登录**（或在 **设置 → 模型** 填写 DeepSeek API Key），随后在终端按 `Ctrl+C` 暂时退出。

2. **一条命令将本插件装入默认 `web` 环境**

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

3. **完成钉钉登录并启动 DSH Web，即刻开用**

   ```sh
   dws auth login
   dsh web
   ```

   打开浏览器后，在左侧栏点击 **Superagent**，首屏即进入 **钉钉数字员工工作台**。

### 方式三｜让你的 Coding Agent 陪你一步步装好

如果你更希望由 Coding Agent 自动探测本机环境（已有 DSH 直接装入现有 profile，没有则自动安装并初始化默认 `web`），直接对它说：

> 请阅读本仓库中的 `SETUP.md`，带我一步步安装并配置 IM Superagent。

所有账号登录与私密操作均由你在本机终端或浏览器亲自完成，完整协议见 [SETUP.md](SETUP.md)。

> 更多日常使用指南、黑白名单规则、卸载/升级方法与排错说明，请阅读 **[完整入门安装与使用教程](docs/GETTING_STARTED.md)**。

---

## 文档导航

- **面向安装与使用用户**
  - [SETUP.md](SETUP.md)：Agent 引导式交互安装协议
  - [完整入门安装与使用教程](docs/GETTING_STARTED.md)：从环境准备、DeepSeek 登录、钉钉接入到五步上手与排错
- **设计理念与进阶参考**
  - [000 Philosophy](docs/000-philosophy.md) · [001 Domain model](docs/001-domain.md) · [002 Authorization](docs/002-authorization.md)
  - [003 Execution](docs/003-execution.md) · [004 Prompts](docs/004-prompts.md) · [005 Panel](docs/005-panel.md)
  - [006 Deployment](docs/006-deployment.md) · [007 Architecture](docs/007-architecture.md) · [008 Cookbook](docs/008-cookbook.md)
- **参与仓库开发**
  - 开发者协作规范与本地验证说明见 [AGENTS.md](AGENTS.md)。

## License

[MIT](LICENSE)
