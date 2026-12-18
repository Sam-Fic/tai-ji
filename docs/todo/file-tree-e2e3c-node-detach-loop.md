# file-tree E2E-3c 文件树节点点击时持续 detach（未修复，待诊断）

状态：未修复，待诊断——dev-0.13.14 线既有失败，与本线 CI 门禁无交集（用例无 `@p0-smoke` 标签，PR CI smoke 子集不跑）；发现于 2026-12-19 v0.13.14 发布期 PR #99 CI 红排查（当时为修侧栏文件 tab 撞号覆盖缺陷跑全量 electron project 时暴露）。

## 现象

`e2e/file-tree.spec.ts` E2E-3c（T6.12：drawer 已开点新文件 → 新增 tab；已开文件再点仅激活）失败：点击第二个文件节点 `file-tree-file-src/existing.ts` 时 Playwright 反复报 `element was detached from the DOM, retrying`，30s 重试窗内持续 detach 直至超时。

关键事实：

- 前置步骤（点第一个文件开 drawer）成功；`detail-pane` 已出现后点击第二个文件节点才触发
- 30s 内 retry 反复 detach = 文件树在持续重挂载（非一次性重渲染竞态；一次性竞态 retry 一次即命中）
- 同 spec 的 E2E-2（点目录展开）/E2E-4（切 session 再切回）均过——差异点 = E2E-3c 先打开了 drawer（detail-pane）
- 疑点指向 realtime-file-refresh 线的「drawer 打开是用户动作边沿 → 经统一入口触发刷新」（E17/F9 补偿边沿）与文件树渲染链的组合：drawer 打开触发树刷新，刷新又触发下一轮边沿（循环），或刷新粒度为整树重挂载而非增量

## 诊断入口

- 复现：`npx playwright test e2e/file-tree.spec.ts --project=electron -g "E2E-3c"`（先 `pnpm build:e2e`）
- 疑似域：`packages/renderer` 文件视图刷新链（realtime-file-refresh 交付线）+ `e2e/fixtures` mock file.tree 供给
- 判别问题：真实使用中 drawer 打开是否也引发文件树循环重挂载（用户可见闪动/性能损耗）还是仅 mock 环境的 watch 误触发
