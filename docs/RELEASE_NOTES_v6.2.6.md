# SoftGraph v6.2.6 —— 稳定性修复

发布日期：2026-12-19

本版是 v6.2.5 之后的补丁版，修复 5 个真机可复现的问题，并补齐回归测试与文档。

## 修复

### 垃圾扫描
- **点「停止」不再无效**：此前 `cancelJunkScan` 只改主进程 token，从未把取消消息发给
  `utilityProcess`，取消后进程退出还会被当成崩溃自动重启续扫。现在取消会送达 Worker，
  且取消后不再自动重启；取消 / 失败分支统一回到「已取消」终态。
- **不再泄漏 Worker 进程**：`JunkScanWorker.run()` 此前只在崩溃重试前 `dispose()`，
  成功路径留下空闲 `utilityProcess` —— 每扫一次泄漏一个。现在 `run()` 用 `finally`
  统一回收。
- **连续点击扫描不再产生竞态**：`ScanService` 用 `junkScanPromise` 串行化新扫描；
  渲染层按 `scanId` 丢弃旧扫描的残留进度事件，进度条不会「复活」。

### 软件发现
- **服务来源名称不再显示 `@%ProgramFiles%\...`**：注册表 `DisplayName` 是资源引用，
  此前未解析就展示。现在优先用 `ServiceController` 解析，按用户服务模板用按需
  P/Invoke `GetServiceDisplayName` 兜底，仍失败退回服务键名。
  本机实测 389 个服务，`@` 引用残留 0。

### 安全白名单
- **`guardPath` 不再误杀合法文件名**：`a..b.tmp` 这类含连续点的文件名此前被
  `p.includes('..')` 判成相对跳转。现在只匹配真正的 `..` 路径段。

### 测试与工程
- 新增 `tests/unit/junk-worker.test.ts`（5 条：回收 / 取消 / 崩溃续扫 / error / 超时）
  与安全用例 1 条。
- E2E 截图失败不再中断后续验证；垃圾扫描等待窗口可用 `SG_E2E_JUNK_WAIT_MS` 调长。

## 验证

| 项目 | 结果 |
|---|---|
| 类型检查 | `npm run typecheck` 通过 |
| 单元测试 | **541 用例 / 124 套件**：540 通过 · 0 失败 · 1 条件跳过 |
| 构建 | `npm run build` 通过 |
| 真机验证 | 停止后 Worker 1 秒内退出、进度条不复活；成功扫描后 Worker 立即回收；服务显示名 0 个 `@` 引用 |

## 升级

v6.2.5 → v6.2.6：「设置 → 关于」→ 检查更新，或到 Release 页面下载安装包覆盖安装。

> 本版仍未做代码签名（正式证书待接入）。首次运行如遇 SmartScreen 提示，选择「仍要运行」即可。
