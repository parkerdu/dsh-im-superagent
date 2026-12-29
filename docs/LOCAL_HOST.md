# 本地真实 DSH 插件运行与同端口重启规范

主工作树的 `main` 分支以 DingTalk-only 模式运行真实 DeepSeek Harness Web 宿主。固定监听 `127.0.0.1:58199`。在本机打开 <http://127.0.0.1:58199/>，从宿主侧栏进入 **Superagent**，首个 Tab 为 **钉钉消息**。面板没有独立网页路径。新浏览器先运行 `scripts/dsh-im-superagent open` 完成 DSH 登录，浏览器随后回到固定根 URL。

## 多需求与隔离验证

每个需求先 `git fetch origin`，从最新 `origin/main` 检出独立分支和工作树。运行 `scripts/dsh-im-superagent env` 只读获取 JSON。只有 `branch` 为 `main` 且 `isMainWorktree` 为 true 才使用常驻默认值。脚本从 Git 分支、git-dir 和 git-common-dir 判断，分离 HEAD 和 linked worktree 一律隔离。

其他工作树按绝对路径哈希选择 58200–58999 的端口和 `~/.dsh/data/dsh-im-superagent-worktrees/<hash>`。端口冲突时保留原进程，用 `--port 59001` 和 `--data-dir <独立目录>` 指定配置，也可设置 `DSH_IM_SUPERAGENT_PORT`、`DSH_IM_SUPERAGENT_DATA_DIR`，命令行优先。所有启停命令应使用相同配置。显式或隐式引用 58199、主目录及其子目录均会被拒绝。独立 profile 的端口、stateDir、memoryDir 和插件链接必须匹配当前配置，禁止复用主 profile 或审批密钥。日常验证用 `pnpm e2e` 的临时回环端口和合成数据。

## 合并与重部署

冻结提交经独立对抗验收后提 PR 合入 `main`。将 Orca 的 `github.pr_merged` 限定为本仓库目标分支 `main`，在常驻主工作树根目录执行以下命令。

```sh
scripts/dsh-im-superagent sync-main
```

同步要求 `main` 主工作树完全干净，含未跟踪文件检查。先 `git fetch origin`，再 `git merge --ff-only origin/main`。本地领先或分叉时保留提交并报错。只有本地 HEAD、远端目标与 `runtime/deployed-commit` 三者一致且 `status` 健康，才输出 `up-to-date`。否则依次执行 `pnpm install --frozen-lockfile`、`pnpm build`、`scripts/dsh-im-superagent upgrade-host`、`scripts/dsh-im-superagent restart`、`scripts/dsh-im-superagent status`，核对 PID、回环监听、浏览器套接字和钉钉状态。全部成功后才原子写入已部署 SHA。任一步失败即停，下次同步自动重试。

- `sync-main --dry-run` 仍会 fetch 并比较提交，不移动 HEAD、不安装、不构建、不启停。健康且已部署时输出 `up-to-date`。未部署、记录不匹配或宿主不健康时输出 `needs-deploy`，远端领先时另列出 `fast-forward` 范围。
- 若已快进但部署失败，排除故障后直接重试 `sync-main`。`--force-deploy` 可在已部署且健康时强制重建，仍须通过全部安全检查。恢复旧版本通过回退 PR 合入 `main` 后再次同步。
- 首次切换旧端口前，由运维者在维护窗口用旧版本控制器停止原宿主，将原专用 patch 中 webserver 的端口更新为 58199，保留文件权限、目录、链接和密钥。首次引入本命令时先快进到包含它的提交，再用 `sync-main --force-deploy`。脚本不会自动接管其他端口的进程。

## 专用目录

| 路径 | 用途 |
| --- | --- |
| `~/.dsh/data/dsh-im-superagent/state` | `stateDir`，包含 `orchestrator.sqlite` 和 `im-archive.sqlite` |
| `~/.dsh/data/dsh-im-superagent/memory` | `memoryDir`，保存实际接收后生成的记忆 |
| `~/.dsh/data/dsh-im-superagent/runtime` | 运行目录，权限 `0700` |
| `runtime/dsh-home/profiles/im-superagent/cordis.patch.yml` | 独立 DSH 配置，权限 `0600`。同目录的 `package.json` 将 bundle 链接到本工作树 |
| `runtime/runtime-host` | 专用 DSH 安装，版本固定为 `0.3.0-rc.4`（`upgrade-host` 支持原子升级并保留 `state`/`memory`） |
| `runtime/deployed-commit` | 最近成功部署的提交 SHA，权限 `0600`，禁止软链接 |
| `runtime/host.json`、`runtime/host-*.log` | 实际宿主 PID 记录和每次启动的本机私有日志，权限 `0600` |
| `~/.dsh/data/dsh-im-superagent/approval-secret` | 操作者审批密钥，权限 `0600`。配置中仅保存其 SHA-256 十六进制摘要 |

`runtime/` 开头的路径相对于 `~/.dsh/data/dsh-im-superagent`。本部署使用当前 DWS profile，关闭 GitHub 和飞书，默认启用官方 `llm-deepseek` / `llm-deepseek-account`（页面可正常登录 DeepSeek 账号或配置 API Key）与 `dingtalkModelJobs: true`，第三方 `llm-pi-ai` 适配器默认关闭（可通过 `--enable-local-llm` 按需开启）。外发安全门禁（人工解锁、409 拦截、演练与急停）始终保持默认拒绝。

新装使用包名 `dsh-im-superagent`。已有专用 Profile 若通过旧包名 `dsh-superagent` 链接到同一工作树，保留现有链接和配置即可。启动时只接受新旧包名中的一个，且链接必须指向当前工作树。Cordis 条目 ID 仍为 `dsh-superagent`。

## 首次配置

以下命令只用于全新专用 profile，在确定要长期链接的工作树根目录执行。已有配置请跳过本节，沿用 profile、审批密钥和链接，不要从临时工作树覆盖。使用符合 `package.json` 要求的 Node.js、pnpm，以及已登录的本机 `dws`。

```sh
pnpm install --frozen-lockfile
pnpm build
(
  set -eu
  umask 077
  host_config=$(scripts/dsh-im-superagent env)
  dsh_im_root=$(printf '%s' "$host_config" | python3 -c '
import json, sys
config = json.load(sys.stdin)
if config["branch"] != "main" or not config["isMainWorktree"] or config["port"] != 58199:
    raise SystemExit("Use the primary main checkout and its default port.")
print(config["dataDir"])')
  test "$dsh_im_root" = "$HOME/.dsh/data/dsh-im-superagent"
  mkdir -p "$dsh_im_root/state" "$dsh_im_root/memory" "$dsh_im_root/runtime/runtime-host"
  npm install --prefix "$dsh_im_root/runtime/runtime-host" --cache "$dsh_im_root/runtime/npm-cache" \
    --no-audit --no-fund --save-exact @deepseek-ai/dsh@0.3.0-rc.4
  export DSH_HOME="$dsh_im_root/runtime/dsh-home"
  export DSH_TELEMETRY_DISABLED=1
  dsh_im_cli="$dsh_im_root/runtime/runtime-host/node_modules/@deepseek-ai/dsh/lib/bin.js"
  node "$dsh_im_cli" --profile im-superagent --from-default-profile web --dump-config >/dev/null
  node "$dsh_im_cli" plugin --profile im-superagent add "link:$PWD"
  python3 - <<'PY'
import hashlib
import json
import os
from pathlib import Path
import secrets
import shutil
import stat

root = Path.home() / '.dsh/data/dsh-im-superagent'
secret = root / 'approval-secret'
try:
    fd = os.open(secret, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
except FileExistsError:
    pass
else:
    with os.fdopen(fd, 'w') as stream:
        stream.write(secrets.token_hex(32) + '\n')
if secret.is_symlink() or not secret.is_file() or stat.S_IMODE(secret.stat().st_mode) != 0o600:
    raise SystemExit('Approval secret must be a local regular file with mode 0600.')
value = secret.read_text().strip()
if len(value) != 64 or any(ch not in '0123456789abcdefABCDEF' for ch in value):
    raise SystemExit('Approval secret must encode 32 bytes as hexadecimal.')
digest = hashlib.sha256(value.encode()).hexdigest()
cli = shutil.which('dws')
if not cli:
    raise SystemExit('Put the local dws on PATH.')
patch = root / 'runtime/dsh-home/profiles/im-superagent/cordis.patch.yml'
if [line for line in patch.read_text().splitlines() if line.strip() and not line.startswith('#')] != ['[]']:
    raise SystemExit('Preserve the existing dedicated profile patch.')
patch.write_text(f'''- id: webserver
  config:
    host: 127.0.0.1
    port: 58199
- id: web-runtime
  config:
    printUrl: false
    openBrowser: false
- id: llm-pi-ai
  disabled: true
- id: dsh-superagent-github
  disabled: true
- id: dsh-superagent-feishu
  disabled: true
- id: dsh-superagent
  config:
    stateDir: {json.dumps(str(root / 'state'))}
    memoryDir: {json.dumps(str(root / 'memory'))}
    dingtalkEnabled: true
    dingtalkModelJobs: true
    dingtalkCli: {json.dumps(cli)}
    dingtalkApprovalDigest: "{digest}"
''')
patch.chmod(0o600)
PY
)
```

## Tailscale Serve

仅在部署本版本的主工作树按需启用。Mac 和手机加入同一 tailnet，启用 MagicDNS 和 HTTPS，限制只有获准设备能访问 Mac 的 443 端口。Serve 代理整个 DSH 宿主，禁止使用 Funnel 或开放公网端口。

1. 在专用 profile 的 `cordis.patch.yml` 里，仅把本机完整域名加入 `connection.config.trustedHosts`，保留已有配置和 0600 权限。执行 `scripts/dsh-im-superagent restart`，保持回环监听。
2. 在 Mac 运行 `tailscale serve 58199`，保持终端运行，确认显示的 HTTPS 域名与上一步完全相同。
3. 手机连接 Tailscale，在该 HTTPS 域名下完成 DSH 登录，进入 **Superagent → 钉钉消息**。本机浏览器的 Cookie 不会跨域共享。不要公开或记录登录链接、令牌或 Cookie。

DSH 会先检查 Host 和 Origin，再进入插件。若原配置没有 connection 行，可加以下内容，示例域名须替换为本机域名。不要使用通配符或更改 webserver 的绑定。

```yaml
- id: connection
  config:
    trustedHosts: [mac.tail1234.ts.net]
```

结束验收时在 Serve 终端按 Ctrl+C，移除本次新增的受信域名并重启专用宿主。远程设备的登录状态由 DSH 管理。

## 启停和只读核验

```sh
scripts/dsh-im-superagent start
scripts/dsh-im-superagent status
scripts/dsh-im-superagent stop
# 代码或启动入口变更后，用本工作树重新构建并在同一端口和目录重启。
pnpm verify && scripts/dsh-im-superagent restart
```

命令检查 PID 的进程启动时间、所有者、启动命令和实际监听地址后再发停止信号。端口冲突时保留现有进程。保持同一个 `stateDir` 和 `memoryDir`。首轮持久化验收分别记录停前和重启后的 PID、监听地址、状态和 SQLite `PRAGMA quick_check`，比对 SQLite inode 与记忆目录原有文件。原始宿主日志留在本机。

用 `dws auth status --readonly` 和 `dws profile list` 核对当前登录。处理输出时只保留认证布尔值、退出码和 profile 匹配结果。真实 `all-direct` 和 `at-me` 进程各通过 DWS ready 后，`GET /orchestrator/api/dingtalk/status` 才会进入 `connected`。核对 `historyIncomplete` 和 `reason`，如实报告补历史失败或断流。`GET /orchestrator/api/dingtalk/conversations` 验证本地会话列表，两条 GET 都使用 `X-Orchestrator-Request: 1`。验收记录只保留连接状态、查询窗口和数量。会话为零时单独标明真实入站尚未观察到，也检查是否已有 Markdown。

连接后按当前 profile 从 DWS 读取最近会话目录，每轮最多 30 条。可用 **刷新会话** 重新读取。打开尚无本地消息的会话会读取最多 30 条近期历史，也可在 **会话操作 → 刷新消息** 手动读取。面板把浏览历史和真实入站合并展示。浏览历史只写独立的显示缓存，拟稿、记忆、未读和断流补采仍由原有业务归档处理。

## 本机模型开关与宿主升级

默认启动及同端口重启保持官方 `llm-deepseek`、`llm-deepseek-account` 与 `dingtalkModelJobs: true` 启用，以便在 DSH 首页与设置页登录 DeepSeek 账号后直接运行真实 AI 拟稿、矫正与记忆任务；第三方 `llm-pi-ai` 默认禁用。若需将专用宿主升级到当前锁定版本（`0.3.0-rc.4`）并自动解锁旧 profile 的配置项，运行 `scripts/dsh-im-superagent upgrade-host`（`sync-main` 也会自动调用），该操作以临时目录原子替换 `runtime/runtime-host`，不会修改 `state/`、`memory/` 与 `approval-secret`。

经 Owner 批准启用本机 `~/.dsh/settings.yaml` 中的 `llm-pi-ai` OpenAI Completions provider 时，先通过 DSH 凭据存储配置对应凭据，再使用 `scripts/dsh-im-superagent restart --enable-local-llm`（宿主已停止时用 `start --enable-local-llm`）。启动器生成权限为 `0600` 的专用配置时会省略 provider 的内联 `apiKey` 和 `headers`。

运行 `scripts/dsh-im-superagent probe-model` 可通过权限为 `0600` 的本地 Unix socket 向当前默认模型发送固定合成探针，验证真实模型链路连通性；使用 `scripts/dsh-im-superagent restart` 可关闭 `llm-pi-ai` 并回到官方 DeepSeek 模型配置。真实核心链路端到端验证（隔离临时目录与临时端口、真拟稿、真矫正落盘记忆与二次真拟稿校验，0 次真实外发）可通过 `pnpm verify:live-core` 执行。

## 授权与发信

Owner 指定安全测试目标并明确授权前，禁止真实外发，禁止调用发送、引用发送、直接发送及发送授权接口。只读验收可核对回环授权端点的负、正 HTTP 状态与同源安全头校验。记录不含密钥、Cookie 值、proof 或浏览器登录凭据。

获准发信后，由操作者运行 `scripts/dsh-im-superagent open`。始终在同一个 `127.0.0.1:58199` origin 下的 **钉钉消息** 面板中核对收件目标、正文与 409 安全门禁结果后确认发送（前端自动完成同源单次 `grant` 签发与消费）。
