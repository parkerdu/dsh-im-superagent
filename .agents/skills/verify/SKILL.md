---
name: verify
description: 从独立干净工作树黑盒验收 IM Superagent 的工程边界、授权与记忆不变量。
---

# 独立验收

使用协调者提供的冻结候选提交和 Owner 批准的裁判 SHA。只在独立工作树执行，不修改源码、测试、配置、真实 profile 或既有宿主。不要启动 DWS、模型或真实发送流程。

## 多需求隔离

需求从最新 `origin/main` 检出，开发者在非 `main` 独立端口验证。验收者另建干净工作树检出冻结 SHA，在临时 HOME 下运行 `scripts/dsh-im-superagent env`，核对端口非 58199、目录与主数据分离。禁止在真实仓库运行部署命令。
独立对抗验收通过后提 PR 合入 `main`。Orca 的 `github.pr_merged` 由常驻主工作树执行 `scripts/dsh-im-superagent sync-main` 重部署 58199，验收者不代部署。

## 核实裁判

从仓库根目录执行。将外部批准的完整 SHA 放入 `CONTRACT_SHA`。首次建立基线时由 Owner 独立审查新测试后冻结，对比时不可自行把候选 HEAD 当成已批准 SHA。

```sh
git rev-parse HEAD
git status --short --untracked-files=all
git rev-parse --verify "${CONTRACT_SHA:?required}^{commit}"
git diff --exit-code "$CONTRACT_SHA" HEAD -- tests/contracts/
git diff --exit-code HEAD -- tests/contracts/
git ls-files --others -- tests/contracts/
git diff "$CONTRACT_SHA" HEAD -- package.json vitest.config.ts scripts/guard.mjs scripts/verify.mjs docs/exec-plans/debt.md
```

前两条 diff 应为空且退出 0，未追踪裁判文件必须为空。审查选择器、跳过项、阈值和脚本是否弱化。若基线缺失，标明无法证明未篡改，仍可单独记录运行结果。

## 黑盒运行

```sh
pnpm install --frozen-lockfile
node scripts/guard.mjs
pnpm exec vitest run tests/contracts/ --reporter=verbose
node scripts/verify.mjs
node scripts/smoke-pack.mjs
node scripts/e2e.mjs
git status --short --untracked-files=all
```

记录各命令原始输出、退出码、耗时和未执行项。需要历史覆盖时另运行 `pnpm verify:full`。构建失败不得用旧 lib 宣称通过。冒烟必须实际打包，E2E 必须运行临时回环 HTTP 和计数桥。

## 对抗证伪

- **AC-01** 用 `mktemp -d` 建空目录，运行 `node scripts/guard.mjs --root "$tmp"` 做合法对照。逐项加入越界 import、451 行新文件、repos.json、临时归档或合成假密钥，每次只保留一项。必须非零退出并指明路径和原因，不能打印密钥。只清理自己的临时目录。
- **AC-02** 核对缺头及未解锁均为 403，合法解锁后改正文和重放均为 403。合法原文可通过一次，换新 grant 重交相同 clientMsgId 后仍仅一条投递记录。不得在 58199 复刻本步骤。
- **AC-03** 核对跨进程写者的任务并集、唯一版本、快照与 Markdown 一致。外部文件受阻后重开和恢复仍保留全部字节，任务未提交。检查 E2E 两个 quick_check 和临时目录清理。
- **工作树隔离** 在临时 HOME、临时 Git 远端、主仓和 linked worktree 中运行 `tests/im/worktree.spec.ts` 所覆盖的场景。尝试主端口、主目录及其别名，检查非零退出且未创建运行目录。脏树或错误工作树拒绝同步。干净 `main` 的 `sync-main --dry-run` 区分健康且已部署、需部署、可快进与分叉，HEAD 不变。记录缺失或宿主停机时禁止误报 `up-to-date`，构建失败后普通同步必须重试。
- 任何异常均报告最小复现、预期、实际和受影响条款，禁止通过修改裁判或反复运行挑选绿色结果。
