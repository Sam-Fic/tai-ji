// Bun 专用 vitest 配置（runner 的 Bun 运行时兼容门禁 · 设计 R1 / 层 1）。
//
// 为什么存在独立 config 而不加进默认 vitest.config.ts：pi 打包宿主是 Bun 编译的
// pi-<plat>-<arch> 二进制（多引擎退役 D1），runner（src/execution/pi/**）迁移进该
// Bun 进程内运行——runner 的 mock 型单测必须在 Bun 运行时下再跑一遍才能证明
// 「Bun 下行为一致」（node 趟只证明 node 宿主形态）。默认 config 的 threads 池在
// Bun 下直接崩（见下），不能共用。
//
// 为什么 pool: 'forks'：Bun 1.3.x 的 worker_threads 实现与 Node 不兼容——
// Worker 的 stdout 不是 Node 流（缺 .pipe），vitest threads 池的 IPC 管道装配即崩
// （实测 `TypeError: null is not an object (evaluating 'this._thread.stdout.pipe')`，
// 本机 Bun 1.3.8）。forks 池走 child_process，每文件一个 Bun 子进程，行为等价于
// node 下的 isolated 语义。node 趟不受本文件影响（入口 = 默认 vitest.config.ts）。
//
// 为什么不启用 experimental.fsModuleCache：Bun 运行时下该缓存未被验证（默认档
// fsModuleCache 的 A/B 收益数据均来自 node threads 池），bun 趟是门禁趟不是热路径，
// 不引入未验证面。
//
// 为什么 include 平铺 src/execution/**：默认 config 用 projects 把测试分 shared /
// isolated 两池；本文件单 project 平铺（每文件独立 fork 进程 ≈ isolated 语义），
// 不继承 projects 过滤。范围只圈 src/execution/**（runner 与 execution 聚合）——
// src/workflow/** 是另一 agent 的变更面且已有 node 趟覆盖，不进 bun 门禁趟。
//
// 门控：fs-pool 集成文件（spawn-runner.test.ts 等 runner 核心用例，mkdtemp 真文件
// 探测）是否收集由 TAIJI_TEST_INTEGRATION 决定（经 taijiTestConfig → integration-gate
// 注入 exclude），与默认档同一门控语义；编排器 scripts/check-bun-runner.mjs 开门控
// 跑（同 scripts/check-bun-driver.mjs 的现行形态）。
//
// 防线：必须经 taijiTestConfig 工厂（TAIJI_AGENT_DATA_DIR tmp 脱钩 + fs-guard 切面
// + junit 报告），与默认 config 同一铁律（scripts/check-vitest-guard.mjs 的机器检查
// 扫全部 vitest*.config.*——本文件被它直接纳入校验，绕过防线跑测试 = 2026-09-02
// 会话丢失事故的复发形态，禁止）。
import { taijiTestConfig, guardProjectSetup } from "../../test-guard/factory.ts";

export default taijiTestConfig({
  test: {
    pool: "forks",
    include: ["src/execution/**/*.test.ts"],
    projects: [
      {
        test: guardProjectSetup({
          name: "bun-execution",
          include: ["src/execution/**/*.test.ts"],
          // worktree-reconcile（WorktreeManager 域，非 runner）移出 bun 趟：
          // [HISTORICAL] 2026-12-31 实测，该文件真 git fixture 在 bun 门禁全链语境下
          // ① flaky（同一代码手动趟 19 全绿 / pre-commit 趟 5 红交替）；
          // ② 曾把 fixture init commit 漂移写进宿主真实仓库 HEAD 并清空宿主索引
          //（committer = fixture 身份 test@test.local，铁证归属本文件）。
          // 根因已定位并修复：pre-commit 钩子注入 GIT_DIR / GIT_INDEX_FILE 等 git 仓库
          // 重定向 env（env 覆盖优先于 -C 与 cwd），fixture 的 git 调用因此漂向宿主仓；
          // 修复 = WorktreeManager.gitRunAsync 经 stripGitRepoEnv 剥 env + 显式 -C
          // （worktree-manager.ts）+ 本文件测试侧 env 净化与 toplevel 断言。
          // 排除保留为待复验：bun 趟范围收敛回设计初衷 = runner 核心用例（spawn-runner /
          // pi-invocation / prompt-ack）；退役条件 = 修复后在 bun 门禁趟复验稳定后恢复进趟。
          exclude: ["src/execution/__tests__/worktree-reconcile.integration.test.ts"],
        }),
      },
    ],
  },
});
