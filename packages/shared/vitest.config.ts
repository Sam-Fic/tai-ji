import { defaultExclude } from 'vitest/config'
import { taijiTestConfig, guardProjectSetup } from '../../test-guard/factory.ts'
import { loadZeroMockPool } from '../../test-guard/zero-mock-pool.ts'

// 双池维护契约（shared 零特征共享池 + isolated 隔离池，完整契约见 packages/subagent-core/
// vitest.config.ts 文件头同款）：shared = 静态零特征文件 isolate:false——模块图/线程跨文件
// 复用（package.json test 的 --pool=threads 是 CLI 级覆盖，对全部 project 同时生效，
// isolate 差异写在 project 级）；isolated = 特征/门控/出场文件，每文件新 worker（分池前
// 行为）。清单唯一来源 = docs/testing/zero-mock-pool.json（经 loadZeroMockPool 派生，
// 禁手抄；判据/检查 = scripts/check-zero-mock-pool.mjs，给池内文件引入 vi.mock 等特征
// 会被 G3 拦截）。fs-pool 门控成员（integration-fs-pool.json 登记）由 guardProjectSetup
// 自动并入两池 exclude：默认档不收集、门控档（TAIJI_TEST_INTEGRATION）落 isolated 每
// 文件新 worker 执行，与分池前一致。
const shared = loadZeroMockPool(__dirname, 'shared')

export default taijiTestConfig({
  test: {
    projects: [
      {
        // 零特征共享池：模块图/线程跨文件复用；清单来自登记表（禁手抄）
        test: guardProjectSetup({
          name: 'shared',
          include: shared,
          isolate: false,
          environment: 'node',
        }),
      },
      {
        // 隔离池：特征/门控/出场文件，每文件新 worker；include 保持原收集范围，
        // 仅排除共享池成员（fs-pool 门控成员由 guardProjectSetup 自动并入 exclude）
        test: guardProjectSetup({
          name: 'isolated',
          include: ['__tests__/**/*.test.ts', 'src/__tests__/**/*.test.ts'],
          exclude: [...defaultExclude, ...shared],
          environment: 'node',
          sequence: { groupOrder: 1 },
        }),
      },
    ],
  },
})
