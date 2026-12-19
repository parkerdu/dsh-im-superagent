# IM Superagent

**全新的 Agent 钉钉工作台——告别不可控、不可审计的黑盒数字员工，让你像老板一样，清清楚楚地看着你的 AI 为你工作。**

`IM Superagent`（插件包名与面板 ID：`dsh-superagent`）是一个面向 [DSH（DeepSeek Shell）](https://www.deepseek.com/) `0.3.0-rc.4` 的一体化插件。它把 **1:1 Mac 原生钉钉工作台**、**原生 SuperAgent Worker 派单**、**Orca 同构单轨账号记忆** 与 **SuperAgent 团队工单控制台** 融为一体，真正做到：

- **看得见**：来信自动派单给原生 Worker 查实时信息与本地文档；点击 **「查看运行轨迹」** 直达 **「钉钉工作台」** 会话，每一步工具调用与技能使用全透明可查；
- **审得住**：Worker 严禁直连 IM 发信；所有拟稿均先进入审核流，配合本机同源 30 秒一次性授权、**409 安全门禁硬拦截**、安全演练与红色急停，默认拒绝一切静默外发；
- **训得会**：觉得草稿不够贴合？一句 **「矫正」** 即可按需单次改写、记入全账号通用的 **`MEMORY.md`**，或发起仅主人可确认的 **`SOUL.md`** 灵魂更新；
- **越用越像你**：在任意会话里沉淀的习惯与约定，切到其他同事或群聊立即全局生效，配合本地 `SKILL.md` 渐进式披露，把你的工作方法沉淀成稳定复用能力。

> **研究原型说明**：本项目面向个人与小团队效率协作场景，当前处于研究原型阶段。在启用真实消息外发前，请先确认安全边界、账号登录状态与本地数据目录权限。

---

## 产品演示 Demo

[![IM Superagent · Agent 钉钉工作台有声演示（点击播放 106s 高清视频）](docs/assets/im-superagent-demo-poster.png)](docs/assets/im-superagent-demo.mp4)

**[▶ 观看完整有声高清演示视频（106s · 8.5 MB · 100% 脱敏）](docs/assets/im-superagent-demo.mp4)**

**演示章节导览（12 拍 Audio-First 音画同步，含中文神经网络配音与科技感 BGM）：**

- `00:00 – 00:18` **老板视角与 1:1 Mac 原生体验**：对比黑盒数字员工的核心价值；还原真实头像、群聊拼图与富日程卡片，告别冗余发送审核密钥弹窗
- `00:18 – 00:45` **原生派单与运行轨迹透明**：SuperAgent 调度原生 Worker 联网查天气、核对本地评审日程；点击 **「查看运行轨迹」** 直达 **「钉钉工作台」** 会话再一键返回待审稿
- `00:45 – 01:10` **一句矫正与跨会话全局生效**：勾选记入长期记忆 `MEMORY.md` 并重拟 v2、同源单次授权发送（标注「通过 AI 发送」），切至另一位同事会话验证新习惯立即生效
- `01:10 – 01:37` **极简记忆中心、安全红线与本地技能**：Orca 同构记忆中心（`SOUL.md` / `MEMORY.md` / `people.md`）、409 安全门禁硬拦截、精简 4 页签 Mac 设置与本地 `SKILL.md` 渐进式披露
- `01:37 – 01:46` **开箱即用**：DSH `0.3.0-rc.4` + DeepSeek 官方账号登录快速上手

---

## 核心体验一览

### 1. 1:1 Mac 原生钉钉工作台
真实风格联系人头像、4 宫格群聊拼图与钉钉富消息卡片（日程、文档、通知）自然呈现；收到新消息时就地展示 **Superagent 拟稿卡片**，附带引用来源、参考记忆版本、按需调用技能微标与 **查看会话 / 确认发送 / 编辑 / 矫正** 操作，彻底移除繁琐的「发送审核密钥」弹窗。

![1:1 Mac 原生钉钉工作台与 SuperAgent 拟稿待审核卡片](docs/assets/screenshots/01-workbench-draft-review.png)

### 2. 原生 SuperAgent 派单 · 「查看运行轨迹」直达 Worker 执行过程
拟稿任务统一由 SuperAgent 派发给隔离沙箱内的原生 Worker，复用完整原生工作工具（联网搜索、文件读写、按需技能加载），同时 **严禁 Worker 直连 IM 发信**。所有拟稿过程均归集在左侧工作区 **「钉钉工作台」**，点击顶部 **「← 返回钉钉会话」** 一键回到原草稿位置。

![钉钉工作台原生 Worker Session 运行轨迹与返回钉钉会话入口](docs/assets/screenshots/02-worker-trace-session.png)

### 3. Orca 同构账户级单轨记忆（跨会话全局生效）
告别碎片化配置，全钉钉账号共享一套极简三层记忆：
- **灵魂（`SOUL.md`）**：定义身份、沟通风格与绝不越界的底线，助手根据主人的长期偏好自动维护，工具不得移除外发红线；
- **长期记忆（`MEMORY.md`）**：一行一条带日期的偏好与约定，在会话 A 矫正写入后，会话 B 拟稿立即生效；
- **详细笔记（`memory/<topic>.md`）**：按主题沉淀联系人（如 `people.md`）与项目背景，Worker 按需检索，正文不会预先注入。
- **历史归档（`memory/archive.md`）** 收录忘却、替换和定期整理移出的条目。记忆中心支持只读浏览、搜索、单条忘却和立即整理。

![极简 Mac 原生 Orca 账户记忆中心](docs/assets/screenshots/03-orca-memory-center.png)

### 4. 精简 4 页签 Mac 设置与本地 `SKILL.md` 渐进式披露
点击齿轮即可在精简的 4 个页签（**常规与协作 / 安全与门禁 / 本地技能 / 灵魂与记忆**）完成全部配置：一键切换安全演练、管理单会话自动放行与急停，或直接从 Finder 引用本地 `SKILL.md`（仅保存路径与元数据，拟稿时按需只读加载正文）。

![精简 4 页签 Mac 钉钉设置页与本地 SKILL.md 开关管理](docs/assets/screenshots/04-mac-settings-skills.png)

---

## 快速安装与启动

### 方式一：让你的 Coding Agent 陪你一步步装好（推荐）

首次安装涉及 DSH Profile 初始化、DeepSeek 账号登录与钉钉 CLI（`dws`）认证，最省心的方式是直接对你的 Coding Agent 说：

> 请阅读本仓库中的 `SETUP.md`，带我一步步安装并配置 IM Superagent。

它会每次只问一个简短问题，先给出完整安装计划，待你确认后再自动完成安装与配置（所有账号登录与私密操作均由你在本机终端或浏览器亲自完成）。详细引导协议见 [SETUP.md](SETUP.md)。

### 方式二：手动 4 步快速启动

前置要求：macOS、Node.js `^22.19.0 || >=24.0.0`、pnpm `11.7.0`、已登录的钉钉 CLI（`dws`）。

```sh
# 1. 安装 DSH 0.3.0-rc.4 并构建本插件
npm install -g @deepseek-ai/dsh@0.3.0-rc.4
pnpm install --frozen-lockfile && pnpm build

# 2. 创建独立 DSH Web Profile 并链接本插件（仅全新安装执行一次）
dsh --profile im-superagent --from-default-profile web --dump-config > /dev/null
dsh plugin --profile im-superagent add "link:$PWD"

# 3. 确认钉钉 CLI（dws）已登录
dws auth status --readonly

# 4. 启动 DSH Web 工作台（在浏览器登录 DeepSeek 官方账号后，从左侧栏进入 Superagent）
dsh --profile im-superagent
```

> 完整的配置模板、本地 `SKILL.md` 编写示例、安全防线说明与常见问题排错，请阅读 **[完整入门安装与使用教程](docs/GETTING_STARTED.md)**。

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
  - 开发者协作规范、架构边界与本地验证命令见 [AGENTS.md](AGENTS.md)。

## License

[MIT](LICENSE)
