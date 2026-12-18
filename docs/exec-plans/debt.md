# 存量大文件水位线

基线为本地 main 的 `3251a14`。按物理行统计，含空行和注释，末尾换行不另计。
guard 读取表格前两列。缩减时同步调低上限，达到 450 行后删除该行。禁止新增豁免、改名续债或提高水位。
M1-A 已移除 `src/dingtalk/service.ts`（1,163 → 20）和 `src/dingtalk/dws.ts` 的豁免。新协议实现为 `src/channels/dingtalk/dws.ts`（394 行）。

M1-B 拆分工作台、消息审核、输入区、设置与样式，移除 `src/client/dingtalk.tsx` 和 `src/client/client.css` 的豁免。
Item #30/31 精简拟稿执行器后，`src/executor/dsh.ts` 降至 443 行，移除其豁免。

| 文件 | 上限 | M1 收敛路径 |
| --- | ---: | --- |
| `src/client/locales.ts` | 895 | 按产品域拆词表，保持双语键一致 |
| `src/app/migration.ts` | 616 | 保留迁移回归，按版本划分 |
| `src/sources/github.ts` | 461 | 分离协议映射与轮询 |
