/**
 * Vitest 全局 setup（locale 预注入）——把 zh-CN locale 图的 import 从「每测试文件
 * 一次」收敛到「每 vitest 进程一次」。
 *
 * 为什么：vitest-i18n-setup.ts（每文件 setup）此前直接 import 整棵 zh-CN locale 图
 * （22 个纯数据模块 + vue-i18n），152 个测试文件 × 每 file 重复执行 ≈ 50s CPU 聚合，
 * 是 renderer 包 setup 计数（55s）的主要构成——对照其余各包 setup 均 ≤2s。
 * locale 是静态数据，走 vitest 官方 provide/inject 通道跨进程边界传一次即可
 * （globalSetup 先于一切 worker 派生执行，worker 内 inject 拿到的是同一份序列化值）。
 *
 * 为什么 JSON round-trip：一是把「locale 混入非纯数据（函数/类实例）」在本阶段
 * 显式暴露成数据丢失而不是静默吞掉，二是保证 worker 侧拿到的是纯数据副本。
 *
 * provide 语义（vitest 4）：独立 provide 导出已移除，globalSetup 的默认导出接收
 * runner 实例（cli-api `_initializeGlobalSetup`：`globalSetupFile.setup?.(this)`），
 * provide 是实例方法；worker 侧 inject 从 'vitest' 读取。key 的类型经 ProvidedContext
 * 模块增强声明（vitest ProvidedContext 为空接口，无增强则 inject(key) 过不了类型检查）。
 */
import type { Vitest } from 'vitest/node'
import zhCN from '@/i18n/locales/zh-CN'
import { ZH_CN_LOCALE_KEY } from './locale-inject-key'

export default function (runner: Vitest): void {
  const plain = JSON.parse(JSON.stringify(zhCN)) as Record<string, unknown>
  // 注入前自证非空：locale 图构建方式变化（如 default 导出消失）时在这里
  // fail-fast，而不是让全部组件测试的 t() 静默退化为返回 key 原文。
  if (!plain || typeof plain !== 'object' || Object.keys(plain).length === 0) {
    throw new Error('[vitest-locale-global-setup] zh-CN locale 序列化后为空——检查 src/i18n/locales/zh-CN.ts 的 default 导出')
  }
  runner.provide(ZH_CN_LOCALE_KEY, plain)
}
