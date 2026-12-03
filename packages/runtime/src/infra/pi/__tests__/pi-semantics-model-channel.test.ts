/**
 * PS-103 探针：模型调用通道对虚拟模型的感知能力不对称（扩展侧选通道的依据）。
 *
 * 登记条目（docs/pi-semantics.json PS-103）：
 * - ① `@earendil-works/pi-ai/compat` 的 streamSimple/completeSimple 是静态目录分发层：
 *   按 `model.api` 查 compat 自带的 apiProviderRegistry（BUILTIN_APIS 十项，无 `pi-virtual`），
 *   虚拟模型恒抛 `No API provider registered for api: ${api}`（resolveApiProvider）。
 * - ② `ModelRegistry.streamSimple`（→ ModelRuntime.streamSimple）有 `if (isVirtualModel(model))`
 *   分支：先 resolveModel 选物理端点与档位，再递归走物理端点通道。
 * - ③ `lazyStream` 把 setup 期异常转成 `stopReason:"error"` + `errorMessage`（content 空、
 *   不 reject）——消费方必须读 errorMessage 才能拿到失败原因。（1.8.0 起 stopReason 由调用点
 *   传入：信号已 abort 记 `"aborted"`，否则 `"error"`；setup 失败走后者。）
 *
 * 漂移后果：①的通路被扩展误用 = 会话模型是聚合路由时所有扩展侧 LLM 调用全灭
 * （2026-11-23 事故：smart-context 后台压缩连续失败三次熔断，错误仅进 warn 日志）；
 * ③漂移 = 失败原因再次不可见。
 *
 * 形态 = 静态断言（直读 node_modules 实装 dist）+ 运行时对拍（真实 compat 调虚拟模型必抛
 * 该错误；ModelRegistry 原型上两条通路俱在）。dist 不可达整文件 skip。
 *
 * 运行：cd packages/runtime && npx vitest run src/infra/pi/__tests__/pi-semantics-model-channel.test.ts
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { completeSimple } from '@earendil-works/pi-ai/compat'
import { describe, expect, it } from 'vitest'
import { extractFunctionBody, stripToCode } from './helpers/pi-dist-fn-extract.js'
import { locatePiCodingAgentDist, locatePiDist, methodWindow } from './helpers/pi-semantics-probe.js'

const PI_DIST = locatePiCodingAgentDist()
const AI_DIST = locatePiDist('pi-ai', 'compat.js')

const SKIP_REASON = PI_DIST && AI_DIST ? '' : 'node_modules/@earendil-works/{pi-coding-agent,pi-ai}/dist 不可达（cwd 上溯 6 级未命中）'

const COMPAT_SRC = AI_DIST ? readFileSync(join(AI_DIST, 'compat.js'), 'utf-8') : ''
const LAZY_SRC = AI_DIST ? readFileSync(join(AI_DIST, 'api', 'lazy.js'), 'utf-8') : ''
const RUNTIME_SRC = PI_DIST ? readFileSync(join(PI_DIST, 'core', 'model-runtime.js'), 'utf-8') : ''
const REGISTRY_SRC = PI_DIST ? readFileSync(join(PI_DIST, 'core', 'model-registry.js'), 'utf-8') : ''
const VIRTUAL_SRC = PI_DIST ? readFileSync(join(PI_DIST, 'core', 'virtual-models.js'), 'utf-8') : ''

// 1.8.0 形态：createSetupErrorMessage 从 lazyStream 内的匿名分支抽出为模块级函数，签名从
// (model, error) 扩为 (model, error, timestamp, stopReason)。它是该 dist 文件唯一的 function
// 声明（lazyStream 是 export function，其余全是箭头函数），故 methodWindow 的类方法边界正则
// 对它恒返回空窗口，须按函数头精确配对花括号截取函数体。
const CREATE_SETUP_ERROR_MESSAGE_HEADER =
  'function createSetupErrorMessage(model, error, timestamp, stopReason) {'
const LAZY_CODE = LAZY_SRC ? stripToCode(LAZY_SRC) : ''
const LAZY_SETUP_ERROR_BODY = LAZY_CODE
  ? extractFunctionBody(LAZY_CODE, CREATE_SETUP_ERROR_MESSAGE_HEADER)
  : null

describe.skipIf(!PI_DIST || !AI_DIST)(
  `PS-103 探针：模型调用通道 × 虚拟模型（${SKIP_REASON || 'compat 静态分发 / registry 虚拟分支 / lazyStream 错误载荷'}）`,
  () => {
    it('① compat 是静态 api 分发层：BUILTIN_APIS 不含 pi-virtual，未命中即 throw', () => {
      expect(
        COMPAT_SRC.includes('const BUILTIN_APIS = ['),
        'PS-103 漂移：BUILTIN_APIS 常量消失/改名——复核 PS-103 锚点 pi-ai dist/compat.js',
      ).toBe(true)
      expect(
        COMPAT_SRC.includes('pi-virtual'),
        'PS-103 漂移：compat 现在认识 pi-virtual —— 通道不对称消失，PS-103 结论与 ①锚点需重写（扩展侧可直连 compat）',
      ).toBe(false)
      const win = methodWindow(COMPAT_SRC, 'function resolveApiProvider(api) {')
      expect(win, 'PS-103 漂移：resolveApiProvider 消失/改名——复核 PS-103 锚点').not.toBe('')
      expect(
        win.includes('No API provider registered for api:'),
        'PS-103 漂移：compat 未命中错误文案变更（taiji 侧排障串与事故归因依据）——复核 PS-103',
      ).toBe(true)
      // streamSimple / completeSimple 都经 resolveApiProvider 分发（不是各自持有注册表）
      expect(
        COMPAT_SRC.includes('const provider = resolveApiProvider(model.api);'),
        'PS-103 漂移：compat 的 streamSimple/completeSimple 不再经 resolveApiProvider 分发——复核 PS-103',
      ).toBe(true)
    })

    it('② ModelRuntime.streamSimple 有虚拟模型分支（先 route 再递归物理端点），completeSimple 委托它', () => {
      const win = methodWindow(RUNTIME_SRC, '    streamSimple(model, context, options) {')
      expect(win, 'PS-103 漂移：ModelRuntime.streamSimple 消失/改名——复核 PS-103').not.toBe('')
      expect(
        win.includes('if (isVirtualModel(model))'),
        'PS-103 漂移：虚拟模型分支消失——扩展侧唯一的虚拟模型感知通路断裂（压缩/标题/分类器全灭）',
      ).toBe(true)
      expect(
        win.includes('resolveModel(model, transcript.messages'),
        'PS-103 漂移：虚拟分支不再先 resolveModel（路由）——复核 PS-103',
      ).toBe(true)
      expect(
        win.includes('this.streamSimple(route.model'),
        'PS-103 漂移：虚拟分支不再递归转发到物理端点——复核 PS-103',
      ).toBe(true)
      expect(
        win.includes('thinkingLevel: options?.reasoning ?? "off"'),
        'PS-103 漂移：路由此刻的档位取值变更（缓存一致性前提：调用方 reasoning 必须与会话同值透传）——复核 PS-103',
      ).toBe(true)
      const completeWin = methodWindow(RUNTIME_SRC, '    completeSimple(model, context, options) {')
      expect(
        completeWin.includes('this.streamSimple(model, context, options).result()'),
        'PS-103 漂移：completeSimple 不再委托 streamSimple（虚拟分支绕行）——复核 PS-103',
      ).toBe(true)
    })

    it('② 扩展侧门面：ModelRegistry.streamSimple / complete 委派随 runtime（虚拟感知通路可达）', () => {
      const win = methodWindow(REGISTRY_SRC, '    streamSimple(model, context, options) {')
      expect(win, 'PS-103 漂移：ModelRegistry.streamSimple 消失/改名——复核 PS-103').not.toBe('')
      expect(
        win.includes('this.runtime.streamSimple(model, context, options)'),
        'PS-103 漂移：门面不再委派 runtime（虚拟分支丢失）——复核 PS-103',
      ).toBe(true)
      expect(
        REGISTRY_SRC.includes('this.runtime.complete(model, context, options)'),
        'PS-103 漂移：ModelRegistry.complete 不再委派 runtime——复核 PS-103',
      ).toBe(true)
      // 虚拟模型 api 常量（taiji 侧 provider-aggregation 的注册语义与探针共享同一字面值）
      expect(
        VIRTUAL_SRC.includes('export const VIRTUAL_MODEL_API = "pi-virtual"'),
        'PS-103 漂移：pi-virtual 常量值变更——provider-aggregation 注册与所有虚拟模型判定失效',
      ).toBe(true)
    })

    it('③ lazyStream 把 setup 失败转成 errorMessage（content 空、不 reject）', () => {
      expect(
        LAZY_SETUP_ERROR_BODY,
        'PS-103 漂移：createSetupErrorMessage 未提取到函数体（消失/改名/改签名）——复核 PS-103 锚点 pi-ai dist/api/lazy.js',
      ).not.toBeNull()
      expect(
        LAZY_SETUP_ERROR_BODY?.includes('content: []'),
        'PS-103 漂移：setup 失败载荷不再以空 content 起手——「不产出内容、只报错」的终态语义变化，消费方按 content 判空的前提失效',
      ).toBe(true)
      expect(
        LAZY_SETUP_ERROR_BODY?.includes('errorMessage: error instanceof Error ? error.message : String(error)'),
        'PS-103 漂移：setup 失败不再写入 errorMessage——失败原因对消费方不可见（压缩失败只剩「未返回结果」）',
      ).toBe(true)
      expect(
        LAZY_SETUP_ERROR_BODY?.includes('stopReason,'),
        'PS-103 漂移：setup 失败载荷不再携带 stopReason（1.8.0 形态为形参透传）——复核 PS-103',
      ).toBe(true)
      // lazyStream 体内 setup()…catch(…) 两段：methodWindow 的边界正则会把 `setup()` 误判为
      // 下一个方法头，故这层断言按 catch 分支起点切片（函数与 body 同文件、`.catch` 全文唯一）。
      const catchIdx = LAZY_SRC.indexOf('.catch((error) => {')
      const catchWin = catchIdx === -1 ? '' : LAZY_SRC.slice(catchIdx, catchIdx + 700)
      expect(
        catchWin,
        'PS-103 漂移：lazyStream 不再 catch setup 异常（改为 reject）——消费方错误归一路径需同步复核',
      ).not.toBe('')
      expect(
        catchWin.includes('const reason = signal?.aborted ? "aborted" : "error";'),
        'PS-103 漂移：catch 分支不再按 signal 区分 aborted/error（setup 失败判为 error 的基准变化）——复核 PS-103',
      ).toBe(true)
      expect(
        catchWin.includes('createSetupErrorMessage(model, error, startedAt, reason)'),
        'PS-103 漂移：catch 分支不再把异常交给 createSetupErrorMessage 组装载荷——复核 PS-103',
      ).toBe(true)
      expect(
        catchWin.includes('outer.push(event);') && catchWin.includes('outer.end(message);'),
        'PS-103 漂移：catch 分支不再经 error 事件 + outer.end 双通道送出错误载荷——复核 PS-103',
      ).toBe(true)
    })

    it('运行时对拍：真实 compat 对虚拟模型必抛该错误（通道不对称的活证据）', async () => {
      const virtualModel = {
        id: 'route',
        provider: 'aggregation',
        name: 'GLM-Flash',
        api: 'pi-virtual',
        baseUrl: '',
        reasoning: false,
      }
      await expect(completeSimple(virtualModel as never, { messages: [] }, {})).rejects.toThrow(
        /No API provider registered for api: pi-virtual/,
      )
    })
  },
)
