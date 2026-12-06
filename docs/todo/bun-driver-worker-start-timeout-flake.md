# bun 驱动趟 forks worker 启动超时偶发（Invariants bun-driver）

**状态**：偶发 flake（2026-12-06 记录，未修复——复现路径未收敛，先留证据；复发连续两次再立项处置）。

## 症状

CI Invariants job 的 Bun driver dual-run（`node scripts/check-bun-driver.mjs --require-bun`，bun 1.3.8）偶发红：unit 组 8 个文件全部通过后，slow-sqlite 组 `error-contract.test.ts` 的 forks worker 启动挂死，恰 60s 后 vitest 报 `Failed to start forks worker ... Timeout waiting for worker to respond`（run 47598715793 首轮，2026-12-06 02:33:13→02:34:13）。check-bun-driver 内嵌的 taiji-vitest-patch 分类器输出「unhandled error(s) did NOT match teardown-race signatures — keeping upstream failure」，即现有两族供应商补丁签名不覆盖 worker 启动超时这一形态。

## 证据与判定

- 同一内容第 2 轮 CI（run 47598095234）Invariants 全绿（bun-driver 通过）；
- 同一轮 node 驱动（Test integration pool）zcode-session-source 9 文件全绿；
- `gh run rerun --failed` 后同 job 绿（Invariants 1m6s）。
判定：负载相关的 vitest forks pool worker 启动超时（bun 运行时 × CI fleet 负载），非代码回归。与本包 vitest.config.ts 的 slow-sqlite 串行尾组设计无关（worker 起不来在测试执行之前）。

## 复发时处置候选

① 在 taiji-vitest-patch 分类器登记 worker 启动超时签名（保留 fail-visible 语义需逐条附证据）；② check-bun-driver 层做单次重跑（属测试基建重试，ADR-0190 白名单⑤测试断言语义范畴）；③ 升级 vitest/bun 组合实测。先取证再动。
