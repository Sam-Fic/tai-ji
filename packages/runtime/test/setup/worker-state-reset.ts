import { afterAll, vi } from 'vitest'

/**
 * 共享 worker 的 per-file 状态复位（main project isolate:false，D10）。
 *
 * 每个测试文件结束后执行（setup 的 afterAll 注册早于测试文件自身 hook，栈式逆序下最后执行），
 * 清理 fake timers / vi.stubEnv / vi.stubGlobal / 模块注册表 / mock 注册表，避免污染同
 * worker 后续文件。isolate:true 下这些由 vitest 在每文件前自动做（base run()：
 * moduleRunner.mocker.reset() + resetModules(modules, true)）；isolate:false 时跳过，
 * 由本文件补齐。
 *
 * 已知缺口：测试文件模块顶层抛错时其 afterAll 不执行，残余模块状态可能连带同 worker 后续
 * 文件（D21）。曾验证把复位同时放 setup 模块顶层（每文件重新 import 时执行）可兜住该缺口，
 * 但顶层 `vi.resetModules()` 在 vitest 4.1.9 下会让部分文件（如 rpc-client-bundle）卡死，
 * 故只保留 afterAll；排查与恢复见 docs/TROUBLESHOOTING.md「单元测试同 worker 连带失败」。
 *
 * vi.unstubAllEnvs() 只还原 vi.stubEnv，不还原 process.env 直接赋值——新增测试禁直写
 * process.env，必须直写时在自身 afterEach/afterAll 还原。
 */

type EvaluatedModuleNodeLike = {
  promise?: unknown
  exports?: unknown
  evaluated?: boolean
  importers?: Set<unknown>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/**
 * 复位 vitest 内部 mock 状态：等价 isolate:true 每文件前的
 * `moduleRunner.mocker.reset()` + `resetModules(evaluatedModules, true)`。
 * `vi.resetModules()` 跳过 `mock:` 节点且不清 mocker 注册表，不补这一步时上一文件
 * 的 mock 模块节点会以旧 exports 残留（同模块被不同文件以不同工厂 mock 时串味）。
 */
function resetVitestMockState(): void {
  const mocker: unknown = Reflect.get(globalThis, '__vitest_mocker__')
  if (!isRecord(mocker)) return
  const reset = mocker.reset
  if (typeof reset === 'function') reset.call(mocker)
  const evaluatedModules = mocker.evaluatedModules
  if (!isRecord(evaluatedModules)) return
  const idToModuleMap = evaluatedModules.idToModuleMap
  if (!(idToModuleMap instanceof Map)) return
  for (const [id, node] of idToModuleMap) {
    if (typeof id !== 'string' || !id.startsWith('mock:') || !isRecord(node)) continue
    const moduleNode = node as EvaluatedModuleNodeLike
    moduleNode.promise = undefined
    moduleNode.exports = undefined
    moduleNode.evaluated = false
    moduleNode.importers?.clear()
  }
}

afterAll(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.resetModules()
  resetVitestMockState()
})
