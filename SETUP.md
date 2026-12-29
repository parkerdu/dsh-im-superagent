# SETUP

本文件是供 Coding Agent 引导用户安装和配置 **IM Superagent**（基于 DSH 的钉钉数字员工工作台，包名：`dsh-im-superagent`）的交互协议。如果你是终端用户，直接对你的 Coding Agent 说：

> 请阅读本仓库中的 `SETUP.md`，带我一步步安装并配置 IM Superagent。

## 引导原则

安装过程遵循 [docs/000-philosophy.md](docs/000-philosophy.md)：**尽量少打扰用户，把决定权和安全感留给用户。**

- **提问前先做一次静默探测**：只阅读本文件与 `docs/000-philosophy.md`，运行第 1 节探测命令一次；在收齐全部回答前不要提前改动用户环境。
- **每次只问一个简短问题**：每条回复控制在 250 字以内，附上推荐默认值（中括号标出）及一句话说明原因；探测已确定的项直接跳过。
- **先给完整计划，确认后再执行**：收齐回答后，用一条清晰的消息展示目标 Profile（优先装入现有 Profile，未安装 DSH 时装入默认 `web`）、数据目录、需要用户亲手完成的登录步骤与默认配置，得到确认后再动手。
- **绝不在对话中索要密钥或登录凭据**：凡涉及登录钉钉 `dws`、登录 DeepSeek 官方账号、配置 API Key 或授权 GitHub/飞书应用，必须给出明确命令或浏览器入口，让用户在自己的终端/浏览器中完成。

---

## 1. 环境探测（静默执行一次）

在当前仓库根目录执行以下命令，记住结果供后续提问参考：

```sh
node -v; pnpm -v; git --version; python3 --version; dsh --version 2>/dev/null || true
ls -1 "${DSH_HOME:-$HOME/.dsh}/profiles" 2>/dev/null || true
grep -l -E 'id: dsh-superagent\b' "${DSH_HOME:-$HOME/.dsh}"/profiles/*/cordis.patch.yml 2>/dev/null || true
command -v dws && dws auth status --readonly 2>/dev/null || true
dws profile list 2>/dev/null || true
```

- **基础依赖检查**：需要 Node.js `^24.22.3 || >=26.13.1`、pnpm `11.7.0`（使用 DSH CLI 安装插件时需要）、DSH `0.3.0-rc.4`（须满足 `package.json` 中的 `engines.dsh`）。缺少项直接列入安装计划，无需反复追问。
- **安装路径自动判断**：
  - **路径 A（已有 DSH 与可用 Profile）**：若已安装匹配版本 DSH 且 `${DSH_HOME:-$HOME/.dsh}/profiles` 下已有 `web` 或自定义 Web Profile，**默认直接装入现有 Profile**（无需新建独立 Profile，保留用户原有模型、插件与 `cordis.patch.yml` 配置；注意忽略 Electron 桌面端保留的 `desktop` 目录，npm CLI 无法直接管理 `desktop`）。
  - **路径 B（尚未安装 DSH 或尚无 Profile）**：直接列入计划安装 `@deepseek-ai/dsh@0.3.0-rc.4`，并装入默认 `web` Profile（首次运行 `dsh plugin --profile web add dsh-im-superagent` 或 `dsh web` 会自动初始化官方 `web` 模板，无需手动 `--from-default-profile`）。
  - **已有安装**：检查目标 Profile 的 `package.json`。若依赖仍是旧包 `dsh-superagent`，先确认迁移计划，备份 Profile 并停用 DSH，再执行 `dsh plugin --profile <target-profile> remove dsh-superagent` 后安装新包。保留原配置中的 `id: dsh-superagent` 和数据目录，切勿重复添加条目。
- **钉钉 CLI（`dws`）状态**：如果尚未登录，将 `dws auth login` 列入用户手动步骤。

---

## 2. 逐项确认（每次只问一题）

1. **安装目标 Profile**（根据探测结果自动推荐）：
   - 若探测到已有 `web` 或其他可用 Profile：**推荐直接装入你现有的 `<已探测到的默认/常用 profile，通常为 web>`**，不新建隔离环境、保留已有模型与插件配置；如用户希望独立隔离运行，再按需新建独立 Profile（如 `im-superagent`）。
   - 若本机尚未安装 DSH 或无已有 Profile：**推荐直接安装 DSH `0.3.0-rc.4` 并装入默认 `web` 环境**，最轻量、开箱即用。
2. **启用场景**：先仅开启**个人钉钉数字员工工作台**，还是同时接入 GitHub / 飞书机器人团队工单？【仅开启个人钉钉工作台：开箱最轻量，专注以本人真实身份收发消息、拟稿审核与自动记忆。】
3. **模型登录方式**（若探测显示用户现有 Profile 已配置好模型，可直接跳过本题）：启动后使用 **DeepSeek 官方账号浏览器登录**，还是自行配置 API Key？【DeepSeek 官方账号登录：DSH `0.3.0-rc.4` 开箱支持，在工作台首页直接登录即可驱动拟稿与记忆，无需手写模型配置。】
4. **钉钉账号 Profile**（仅当 `dws profile list` 存在多个企业账号时询问）：希望绑定哪一个企业账号？【沿用当前默认激活的 `dws` Profile。】
5. **仅当第 2 题选择了 GitHub / 飞书团队工单时继续追问**：
   - 目标 GitHub 仓库（`owner/name`）及专用 Agent GitHub 账号；
   - 允许触发工单的人员名单（推荐先仅允许用户本人）；
   - 如开启飞书机器人，确认目标群名称与专用 `lark-cli` 机器人配置（详见 [docs/006-deployment.md](docs/006-deployment.md)）。

以下优质默认值无需逐一追问，直接在计划中列明即可：

- **本地数据目录**：`stateDir` 使用 `<HOME>/.dsh/data/dsh-im-superagent/state`（启动时自动创建），记忆目录 `memoryDir` 默认落在 `<HOME>/.dsh/data/dsh-im-superagent/memory`；
- **钉钉与拟稿默认开启**：`dingtalkEnabled`、`dingtalkModelJobs` 与 `dingtalkCli: dws` 均已内置默认开启，无需冗余填写；
- **默认安全策略**：默认由你先人工审核确认再发出，不开启静默自动放行；待 AI 熟悉你的沟通风格后，再按需在会话顶部或「安全与门禁」中配置一键放行与黑白名单；
- **只读透明记忆**：`SOUL.md`、`MEMORY.md` 与主题笔记均由 AI 自动学习维护，可在记忆中心随时查阅或一键忘却。

---

## 3. 出具计划并等待确认

汇总一条不超过 300 字的计划清单，包含：走哪条路径（装入现有 Profile 或全新安装 DSH 到默认 `web`）、将执行的构建与安装命令、数据目录路径、需要用户亲手完成的登录步骤，以及上述默认值。请用户回复确认后再进入第 4 节。

---

## 4. 执行安装与配置

### 4.1 先完成需用户亲手操作的登录步骤

若探测显示 `dws` 尚未登录，请引导用户在自己的终端执行：

```sh
dws auth login
dws auth status --readonly
```

等待用户确认登录成功后再继续。

### 4.2 一条命令装入目标 Profile

```sh
# 仅当本机尚未安装匹配版本的 DSH 时执行
npm install -g @deepseek-ai/dsh@0.3.0-rc.4

# npm 公开发布后，装入默认 web 环境。自定义环境请将 web 替换为已确认的名称
dsh plugin --profile web add dsh-im-superagent
```

本地源码安装备选方式（尚未发布或选择源码时使用）：在本仓库根目录执行以下命令，将 `<target-profile>` 替换为目标名称，安装后保留源码目录。

```sh
pnpm install --frozen-lockfile && pnpm build
dsh plugin --profile <target-profile> add .
```

> 说明：
> - DSH `0.3.0-rc.4` 的 `dsh plugin` 必须显式指定 `--profile <name>`；
> - 当 `<target-profile>` 为 `web` 且尚未初始化时，`dsh plugin --profile web add dsh-im-superagent` 会自动基于官方 `web` 模板初始化并安装本插件；当 `<target-profile>` 已存在时，只追加本插件依赖与 bundle 层，**不会覆盖原有 `cordis.patch.yml`**；
> - 仅当用户明确要求新建一个非内置名称的独立 Profile（例如 `im-superagent`）且该目录尚不存在时，才先执行一次 `dsh --profile <target-profile> --from-default-profile web --dump-config > /dev/null`。

### 4.3 写入最小 Profile 配置（`cordis.patch.yml`）

检查 `${DSH_HOME:-$HOME/.dsh}/profiles/<target-profile>/cordis.patch.yml`：

- **禁止覆盖用户已有配置**：若文件当前仅为初始化空数组 `[]`，替换为下面 3 行；若文件中已有其他配置条目，在文件末尾安全追加即可（所有路径展开为绝对路径）；
- 若已有 `id: dsh-superagent` 条目，仅确认其中包含合法的绝对路径 `stateDir`。

```yaml
- id: dsh-superagent
  config:
    stateDir: <HOME>/.dsh/data/dsh-im-superagent/state
```

> 仅在以下按需场景补充额外字段：
> - `dws` 不在默认 `PATH` 中：补充 `dingtalkCli: <which dws 的绝对路径>`；
> - 指定特定企业钉钉账号：补充 `dingtalkProfile: <corpId:userId>`；
> - 同时启用 GitHub / 飞书团队工单：按 [docs/006-deployment.md](docs/006-deployment.md) 补充对应配置。

### 4.4 启动或重启 DSH Web

```sh
# 默认 web profile
dsh web

# 若装入了自定义 profile
dsh --profile <target-profile>
```

- **已有 DSH 用户**：如果该 Profile 此前已在运行，重启后刷新浏览器页面，即可在左侧栏看到 **Superagent（钉钉数字员工工作台）**；
- **全新 DSH 用户**：在终端打开的浏览器页面中，先在首页登录 **DeepSeek 官方账号**（或在 **设置 → 模型** 配置 API Key），再点击左侧栏 **Superagent** 进入 **钉钉数字员工工作台**。

---

## 5. 核验与交付

向用户发一条简短的交付说明（300 字以内）：

- **访问入口**：本地工作台地址，以及左侧栏 **主对话** 与 **钉钉工作台** 入口；
- **第一次体验建议**：在工作台内任选一条同事私聊或群聊 `@我` 消息，观察 **Superagent 拟稿** 卡片生成回复，点开 **「查看会话」** 查看拟稿对话详情，再试一次 **「矫正」**（直接输入你希望的回复风格，系统会自动记入长期记忆并立即重拟），最后切到另一位同事的对话感受跨会话生效；
- **三条好用的习惯**：前期先人工审核把关、觉得不够贴合随手点「矫正」沉淀记忆、熟悉后在 **安全与门禁** 配好白名单/黑名单再按需开启 **「一键放行」**；
- **延伸阅读**：[完整入门安装与使用教程](docs/GETTING_STARTED.md) 与 `docs/000-philosophy.md` – `docs/008-cookbook.md`。
