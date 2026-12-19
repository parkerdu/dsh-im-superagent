# SETUP

本文件是供 Coding Agent 引导用户安装和配置 **IM Superagent**（基于 DSH 的钉钉数字员工工作台，包名：`dsh-superagent`）的交互协议。如果你是终端用户，直接对你的 Coding Agent 说：

> 请阅读本仓库中的 `SETUP.md`，带我一步步安装并配置 IM Superagent。

## 引导原则

安装过程遵循 [docs/000-philosophy.md](docs/000-philosophy.md)：**尽量少打扰用户，把决定权和安全感留给用户。**

- **提问前先做一次静默探测**：只阅读本文件与 `docs/000-philosophy.md`，运行第 1 节探测命令一次；在收齐全部回答前不要提前改动用户环境。
- **每次只问一个简短问题**：每条回复控制在 250 字以内，附上推荐默认值（中括号标出）及一句话说明原因；探测已确定的项直接跳过。
- **先给完整计划，确认后再执行**：收齐回答后，用一条清晰的消息展示将创建的 Profile、数据目录、端口、需要用户亲手完成的登录步骤与默认配置，得到确认后再动手。
- **绝不在对话中索要密钥或登录凭据**：凡涉及登录钉钉 `dws`、登录 DeepSeek 官方账号、配置 API Key 或授权 GitHub/飞书应用，必须给出明确命令或浏览器入口，让用户在自己的终端/浏览器中完成。

---

## 1. 环境探测（静默执行一次）

在当前仓库根目录执行以下命令，记住结果供后续提问参考：

```sh
node -v; pnpm -v; git --version; python3 --version; dsh --version 2>/dev/null || true
command -v dws && dws auth status --readonly 2>/dev/null || true
dws profile list 2>/dev/null || true
grep -l -E 'id: dsh-superagent\b' "${DSH_HOME:-$HOME/.dsh}"/profiles/*/cordis.patch.yml 2>/dev/null || true
```

- **基础依赖检查**：需要 Node.js `^22.19.0 || >=24.0.0`、pnpm `11.7.0`、DSH `0.3.0-rc.4`（须满足 `package.json` 中的 `engines.dsh`）。缺少项直接列入安装计划，无需反复追问。
- **钉钉 CLI（`dws`）状态**：如果尚未登录，将 `dws auth login` 列入用户手动步骤。
- **已有 Profile 检测**：若已有包含 `dsh-superagent` 的 Profile，询问用户是否保留现有数据与配置继续升级（升级时切勿重复执行 `--from-default-profile`，以免覆盖原有 `cordis.patch.yml`）。

---

## 2. 逐项确认（每次只问一题）

1. **启用场景**：先仅开启**个人钉钉数字员工工作台**，还是同时接入 GitHub / 飞书机器人团队工单？【仅开启个人钉钉工作台：开箱最轻量，专注以本人真实身份收发消息、拟稿审核与自动记忆。】
2. **模型登录方式**：启动后使用 **DeepSeek 官方账号浏览器登录**，还是自行配置 API Key？【DeepSeek 官方账号登录：DSH `0.3.0-rc.4` 开箱支持，在工作台首页直接登录即可驱动拟稿与记忆，无需手写配置文件。】
3. **钉钉账号 Profile**（仅当 `dws profile list` 存在多个企业账号时询问）：希望绑定哪一个企业账号？【沿用当前默认激活的 `dws` Profile。】
4. **独立 Profile 名称与本机端口**：为 IM Superagent 创建独立的 DSH Web Profile，方便单独启停且不影响你日常的 DSH 会话。确认 Profile 名称与本地端口？【Profile 名 `im-superagent`，监听 `127.0.0.1` 的本机空闲端口（例如 `58210`）。】
5. **仅当第 1 题选择了 GitHub / 飞书团队工单时继续追问**：
   - 目标 GitHub 仓库（`owner/name`）及专用 Agent GitHub 账号；
   - 允许触发工单的人员名单（推荐先仅允许用户本人）；
   - 如开启飞书机器人，确认目标群名称与专用 `lark-cli` 机器人配置（详见 [docs/006-deployment.md](docs/006-deployment.md)）。

以下优质默认值无需逐一追问，直接在计划中列明即可：

- **数据目录**：`stateDir` 使用 `~/.dsh/data/im-superagent/state`，`memoryDir` 使用 `~/.dsh/data/im-superagent/memory`（写入 `cordis.patch.yml` 时展开为绝对路径）；
- **拟稿与记忆任务**：默认开启 `dingtalkEnabled: true`、`dingtalkModelJobs: true`；
- **默认安全策略**：默认由你先人工审核确认再发出，不开启静默自动放行；待 AI 熟悉你的沟通风格后，再按需在会话顶部或「安全与门禁」中配置一键放行与黑白名单；
- **只读透明记忆**：`SOUL.md`、`MEMORY.md` 与主题笔记均由 AI 自动学习维护，可在记忆中心随时查阅或一键忘却。

---

## 3. 出具计划并等待确认

汇总一条不超过 300 字的计划清单，包含：将安装的软件/构建步骤、Profile 名称与监听地址、数据目录路径、需要用户亲手完成的登录步骤，以及上述默认值。请用户回复确认后再进入第 4 节。

---

## 4. 执行安装与配置

### 4.1 先完成需用户亲手操作的登录步骤

若探测显示 `dws` 尚未登录，请引导用户在自己的终端执行：

```sh
dws auth login
dws auth status --readonly
```

等待用户确认登录成功后再继续。

### 4.2 安装 DSH、构建插件并创建独立 Profile

```sh
# 若本机未安装匹配版本的 DSH
npm install -g @deepseek-ai/dsh@0.3.0-rc.4

# 在本仓库根目录安装依赖并构建插件
pnpm install --frozen-lockfile
pnpm build
```

仅当该 Profile 尚不存在时创建（已有 Profile 请跳过 `--from-default-profile`）：

```sh
dsh --profile <profile> --from-default-profile web --dump-config > /dev/null
dsh plugin --profile <profile> add "link:$PWD"
```

### 4.3 写入 Profile 配置（`cordis.patch.yml`）

创建数据目录 `~/.dsh/data/<profile>/{state,memory}`，并将以下配置写入 `${DSH_HOME:-$HOME/.dsh}/profiles/<profile>/cordis.patch.yml`（所有路径写为绝对路径；若未启用 GitHub / 飞书则保持 `disabled: true`）：

```yaml
- id: webserver
  config:
    host: 127.0.0.1
    port: <选定的本机空闲端口>
- id: dsh-superagent-github
  disabled: true
- id: dsh-superagent-feishu
  disabled: true
- id: dsh-superagent
  config:
    stateDir: <HOME>/.dsh/data/<profile>/state
    memoryDir: <HOME>/.dsh/data/<profile>/memory
    dingtalkEnabled: true
    dingtalkModelJobs: true
    dingtalkCli: <which dws 的绝对路径>
```

### 4.4 启动并完成 DeepSeek 账号登录

启动独立 Profile：

```sh
dsh --profile <profile>
```

根据终端打印的本地访问链接在浏览器打开 DSH Web 工作台：

1. 在首页或模型设置中登录 **DeepSeek 官方账号**（或填入 API Key）；
2. 在左侧栏点击 **工作台（Superagent）** 图标，首屏即进入 **钉钉数字员工工作台**。

---

## 5. 核验与交付

向用户发一条简短的交付说明（300 字以内）：

- **访问入口**：本地工作台地址，以及左侧栏 **主对话** 与 **钉钉工作台** 入口；
- **第一次体验建议**：在工作台内任选一条同事私聊或群聊 `@我` 消息，观察 **Superagent 拟稿** 卡片生成回复，点开 **「查看会话」** 查看拟稿对话详情，再试一次 **「矫正」**（直接输入你希望的回复风格，系统会自动记入长期记忆并立即重拟），最后切到另一位同事的对话感受跨会话生效；
- **三条好用的习惯**：前期先人工审核把关、觉得不够贴合随手点「矫正」沉淀记忆、熟悉后在 **安全与门禁** 配好白名单/黑名单再按需开启 **「一键放行」**；
- **延伸阅读**：[完整入门安装与使用教程](docs/GETTING_STARTED.md) 与 `docs/000-philosophy.md` – `docs/008-cookbook.md`。
