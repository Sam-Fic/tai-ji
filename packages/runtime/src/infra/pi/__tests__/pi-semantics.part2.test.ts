import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { completeSimple } from '@earendil-works/pi-ai/compat'
import { PI_CREDENTIAL_MISSING_PREFIX, PI_VIRTUAL_ROUTE_NO_CREDENTIALS_PATTERN, formatCredentialMissingPresentation } from '@taiji/shared'
import { describe, expect, it } from 'vitest'
import { extractFunctionBody, stripToCode } from './helpers/pi-dist-fn-extract.js'
import { locatePiCodingAgentDist, locatePiDist, methodWindow, methodWindowUntil } from './helpers/pi-semantics-probe.js'

// ======================================================================
// 合并来源：pi-semantics-model-channel.test.ts
// ======================================================================
{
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
}

// ======================================================================
// 合并来源：pi-semantics-virtual-route.test.ts
// ======================================================================
{
/**
 * PS-98 / PS-99 / PS-100 / PS-101 探针：pi 虚拟模型路由域（provider-aggregation 域）。
 *
 * 登记条目（docs/pi-semantics.json）：
 * - PS-98：resolveModel 凭据拦截恒抛 `Virtual model <p>/<id> routed to <p>/<id>,
 *   which has no credentials.`（model-runtime.js:748-749），同函数 not-a-physical 前置分支
 *   （:746-747）同前缀非凭据形态——taiji 出站呈现映射按 PI_VIRTUAL_ROUTE_NO_CREDENTIALS_PATTERN
 *   整体形态判定（@taiji/shared formatCredentialMissingPresentation 形态二先行分流）。
 * - PS-99：registerVirtualModel 幂等替换（models.set 覆盖 + 物理冲突 throw + 纯虚拟 provider
 *   virtual auth 占位）+ 启动时序（pendingVirtualModelRegistrations 在 createAgentSessionServices
 *   内 flush，先于 main.js createRuntime 后段的 --model/--models 解析消费 modelRuntime）。
 * - PS-100：虚拟选择下消息自带**物理端点** key——选择只存 agent state，逐请求经
 *   prepareRequest 路由（agent-session.js _installAgentRequestProjection），resolveModel 返回
 *   物理端点模型作请求侧 model（model-runtime.js :744/:750），assistant 消息 model = 请求侧
 *   model.id（pi-ai 全 provider 构造点统一，PS-25）→ 采样桶落物理 key。
 * - PS-101：极少数通路把会话选择写进消息自身——路由失败（resolveModel throw）→ run 以
 *   error 收终，handleRunFailure 合成的 failureMessage model 取 this._state.model.id（此刻
 *   仍是虚拟选择）→ turn_end.message 带虚拟 key 进 taiji 采样链（gen-stats 反向场景）。
 *
 * 漂移后果：PS-98 词形漂移 = 出站错误结构化映射失守（错误原文经 stream_error 裸透传）；
 * PS-99 时序漂移 = CLI --model 引用虚拟路由 id 时注册未生效；PS-100 漂移 = 虚拟选择下消息
 * model 不再是物理端点 key——gen-stats 展开层正向场景失效（current/窗口聚合分叉）;
 * PS-101 漂移 = 虚拟 key 样本形态消失/变化——gen-stats 反向命中与 current-only 落盘豁免
 * 语义失效。pi 升级若改词形/时序/取值，本探针变红拦截（C-proc-08 版本门禁强制重验）。
 *
 * 形态 = 探针族静态断言（直读 node_modules 实装 dist；dist 不可达整文件 skip）+ 双向对拍
 * （用 pi 模板串按运行时拼接方式合成错误文本，喂 taiji 词表断言仍命中）——pi 侧词形变化或
 * taiji 侧词表漂移任一发生都红。装置（locatePiCodingAgentDist / locatePiDist / methodWindow /
 * methodWindowUntil）复用探针族共享单源 helpers/pi-semantics-probe.ts。
 *
 * 运行：cd packages/runtime && npx vitest run src/infra/pi/__tests__/pi-semantics-virtual-route.test.ts
 */

const PI_DIST = locatePiCodingAgentDist()

const SKIP_REASON = PI_DIST
  ? ''
  : 'node_modules/@earendil-works/pi-coding-agent/dist 不可达（cwd 上溯 6 级未命中）'

const MODEL_RUNTIME_SRC = PI_DIST ? readFileSync(join(PI_DIST, 'core', 'model-runtime.js'), 'utf-8') : ''
const SERVICES_SRC = PI_DIST ? readFileSync(join(PI_DIST, 'core', 'agent-session-services.js'), 'utf-8') : ''
const MAIN_SRC = PI_DIST ? readFileSync(join(PI_DIST, 'main.js'), 'utf-8') : ''
const AGENT_SESSION_SRC = PI_DIST ? readFileSync(join(PI_DIST, 'core', 'agent-session.js'), 'utf-8') : ''

const AGENT_CORE_DIST = locatePiDist('pi-agent-core', 'agent.js')
const AGENT_CORE_SRC = AGENT_CORE_DIST ? readFileSync(join(AGENT_CORE_DIST, 'agent.js'), 'utf-8') : ''

describe.skipIf(!PI_DIST)(
  `PS-98 探针：虚拟模型路由凭据拦截词形（resolveModel 双分支 + taiji 词表对拍${SKIP_REASON ? `｜skip：${SKIP_REASON}` : ''}）`,
  () => {
    it('resolveModel 内 routed 复合串模板与 not-a-physical / no-credentials 两分支 throw 词形在位', () => {
      const win = methodWindow(MODEL_RUNTIME_SRC, 'async resolveModel(model, messages, options) {')
      expect(win, 'PS-98 漂移：resolveModel 方法消失/改签名——复核 PS-98 锚点 dist/core/model-runtime.js').not.toBe('')
      expect(
        win.includes('const routed = `${name} routed to ${route.model.provider}/${route.model.id}`'),
        'PS-98 漂移：routed 复合串模板变更（词形 `<p>/<id> routed to <p>/<id>` 不再成立）——复核 PS-98 与 provider.ts 词表注释',
      ).toBe(true)
      expect(
        win.includes('which is not a physical model.'),
        'PS-98 漂移：not-a-physical 前置分支消失/改名（同前缀封闭性判定基准变化）——复核 PS-98',
      ).toBe(true)
      expect(
        win.includes('which has no credentials.'),
        'PS-98 漂移：凭据拦截分支词形变更（taiji 出站映射失守）——复核 PS-98 与 PI_VIRTUAL_ROUTE_NO_CREDENTIALS_PATTERN',
      ).toBe(true)
    })

    it('双向对拍：按 pi 模板运行时拼接的错误文本命中 taiji 词表并提取端点复合串', () => {
      // pi 实际拼接（model-runtime.js:744-745/749）：name = `Virtual model ${model.provider}/${model.id}`，
      // routed = `${name} routed to ${route.model.provider}/${route.model.id}`，终串附 `, which has no credentials.`
      const name = 'Virtual model agg-provider/route-1'
      const routed = `${name} routed to endpoint-provider/endpoint-1`
      const errorText = `${routed}, which has no credentials.`
      expect(
        errorText.startsWith(PI_CREDENTIAL_MISSING_PREFIX),
        '形态二不以 No API key 开头（formatCredentialMissingPresentation 先行分流的前提）',
      ).toBe(false)
      const captured = PI_VIRTUAL_ROUTE_NO_CREDENTIALS_PATTERN.exec(errorText)
      expect(
        captured,
        'PS-98 漂移：taiji 词表未命中 pi 实际词形——PI_VIRTUAL_ROUTE_NO_CREDENTIALS_PATTERN 须随 pi 词形同步改',
      ).not.toBeNull()
      expect(captured?.[1], 'PS-98 漂移：端点复合串捕获组偏移（routed to 与尾锚之间不再是端点标识）').toBe(
        'endpoint-provider/endpoint-1',
      )
      const presentation = formatCredentialMissingPresentation(errorText)
      expect(
        presentation,
        'PS-98 漂移：结构化映射未命中——formatCredentialMissingPresentation 对 pi 实际词形返回 undefined（错误原文将裸透传）',
      ).toBeDefined()
      expect(presentation).toContain('endpoint-provider/endpoint-1')
    })

    it('封闭性：not-a-physical 形态不被凭据词表误捕获（非凭据缺失走原文透传）', () => {
      const notPhysical =
        'Virtual model agg-provider/route-1 routed to endpoint-provider/endpoint-1, which is not a physical model.'
      expect(
        PI_VIRTUAL_ROUTE_NO_CREDENTIALS_PATTERN.exec(notPhysical),
        'PS-98 漂移：非凭据形态被误捕获——词表需收紧（which is not a physical model 不属凭据缺失）',
      ).toBeNull()
      expect(formatCredentialMissingPresentation(notPhysical)).toBeUndefined()
    })
  },
)

describe.skipIf(!PI_DIST)(
  `PS-99 探针：registerVirtualModel 幂等替换 + pending flush 先于 --model 解析（${SKIP_REASON ? `skip：${SKIP_REASON}` : '注册替换语义 + 启动时序'}）`,
  () => {
    it('registerVirtualModel：物理冲突 throw + models.set 覆盖注册（重复注册替换旧定义）+ virtual auth 占位', () => {
      const win = methodWindow(MODEL_RUNTIME_SRC, 'registerVirtualModel(definition) {')
      expect(win, 'PS-99 漂移：registerVirtualModel 消失/改名——复核 PS-99 锚点 dist/core/model-runtime.js').not.toBe('')
      expect(
        win.includes('conflicts with a physical model'),
        'PS-99 漂移：物理模型冲突拦截消失（物理 id 可被虚拟定义覆盖）——复核 PS-99',
      ).toBe(true)
      expect(
        win.includes('models.set(id, '),
        'PS-99 漂移：覆盖注册形态变更（重复注册不再替换旧定义，幂等前提失效）——复核 PS-99',
      ).toBe(true)
      expect(
        win.includes('source: "virtual"'),
        'PS-99 漂移：纯虚拟 provider 的 virtual auth 占位消失（session restore 在 refresh 落地前判 configured 的前提变化）——复核 PS-99',
      ).toBe(true)
    })

    it('启动时序：pendingVirtualModelRegistrations 在 createAgentSessionServices 内 flush（注册→清空→refresh）', () => {
      // 窗口下界 = flush 段首个出现点（:98 循环），上界 = 其后的 createAgentSessionFromServices（:129）
      const win = methodWindowUntil(SERVICES_SRC, 'pendingVirtualModelRegistrations', 'createAgentSessionFromServices')
      expect(win, 'PS-99 漂移：pending flush 段消失——复核 PS-99 锚点 dist/core/agent-session-services.js').not.toBe('')
      expect(
        win.includes('modelRuntime.registerVirtualModel(definition)'),
        'PS-99 漂移：flush 不再逐条调 registerVirtualModel——扩展注册通路断裂',
      ).toBe(true)
      const clearIdx = win.indexOf('pendingVirtualModelRegistrations = []')
      const refreshIdx = win.indexOf('await modelRuntime.refresh({ allowNetwork: false })')
      expect(clearIdx, 'PS-99 漂移：flush 后不再清空队列（重复 flush / 重复注册）——复核 PS-99').toBeGreaterThanOrEqual(0)
      expect(
        refreshIdx,
        'PS-99 漂移：flush 后的 refresh({allowNetwork:false}) 消失——快照不含虚拟模型',
      ).toBeGreaterThan(clearIdx)
    })

    it('main.js createRuntime 内 services 创建（flush 点）先于 --model/--models 解析消费 modelRuntime', () => {
      // 窗口 = createRuntime 函数体（定义起点到其后 time("createRuntime") 计时点，两边界全文唯一）
      const win = methodWindowUntil(MAIN_SRC, 'const createRuntime = async (', 'time("createRuntime")')
      expect(win, 'PS-99 漂移：createRuntime 结构变化——复核 PS-99 锚点 dist/main.js').not.toBe('')
      const servicesIdx = win.indexOf('await createAgentSessionServices(')
      // 1.8.0 改名：resolveModelScope → resolveModelScopeWithDiagnostics（正文 `return
      // resolveModelScopeFromModels(patterns, await modelRuntime.getAvailable(...))`）；
      // 消费点分两段——:736 scopedModels 解析、:743 buildSessionOptions 里 resolveCliModel
      // 再按 --model/--provider 消费同一 modelRuntime。
      const scopeIdx = win.indexOf('await resolveModelScopeWithDiagnostics(modelPatterns, modelRuntime')
      const optionsIdx = win.indexOf('buildSessionOptions(parsed, scopedModels')
      expect(servicesIdx, 'PS-99 漂移：services 创建点消失——复核 PS-99').toBeGreaterThanOrEqual(0)
      expect(
        scopeIdx,
        'PS-99 漂移：resolveModelScopeWithDiagnostics 消费点消失（1.0.0 名为 resolveModelScope）——复核 PS-99',
      ).toBeGreaterThanOrEqual(0)
      expect(optionsIdx, 'PS-99 漂移：buildSessionOptions 消费点消失——复核 PS-99').toBeGreaterThanOrEqual(0)
      expect(
        servicesIdx < scopeIdx && servicesIdx < optionsIdx,
        `PS-99 漂移：--model/--models 解析（offset ${scopeIdx}/${optionsIdx}）先于 services 创建（offset ${servicesIdx}）——虚拟路由注册晚于解析，--model 引用路由 id 将未定义`,
      ).toBe(true)
    })
  },
)

describe.skipIf(!PI_DIST)(
  `PS-100 探针：虚拟选择下消息自带物理端点 key（选择存 state、逐请求路由）${SKIP_REASON ? `｜skip：${SKIP_REASON}` : ''}`,
  () => {
    it('prepareRequest 包装：非虚拟选择直通；虚拟选择经 resolveModel 逐请求路由且请求侧模型换成路由结果', () => {
      // 窗口 = _installAgentRequestProjection 方法体（含 agent.prepareRequest 闭包，
      // 到下一个同类方法 _dispatchTurnEndBoundary 为止）
      const win = methodWindowUntil(AGENT_SESSION_SRC, '_installAgentRequestProjection() {', '_dispatchTurnEndBoundary')
      expect(win, 'PS-100 漂移：_installAgentRequestProjection 消失/改名——复核 PS-100 锚点 dist/core/agent-session.js').not.toBe('')
      expect(
        win.includes('if (!isVirtualModel(model))'),
        'PS-100 漂移：物理选择直通分支消失（虚拟判定不再前置，物理选择可能被路由改写）——复核 PS-100',
      ).toBe(true)
      expect(
        win.includes('The selection stays in agent state; only this request uses the routed model'),
        'PS-100 漂移：选择存 state、仅本请求用路由模型的语义声明变更——复核 PS-100（gen-stats「会话权威 = 虚拟 key × 采样 = 物理 key」两套命名空间前提）',
      ).toBe(true)
      expect(
        win.includes('await this._modelRuntime.resolveModel(model,'),
        'PS-100 漂移：虚拟选择不再逐请求 resolveModel（消息将回带虚拟 key，正向场景失效）——复核 PS-100',
      ).toBe(true)
      expect(
        win.includes('model: route.model'),
        'PS-100 漂移：请求侧模型不再换成路由结果（route.model）——assistant 消息将自带虚拟 key，gen-stats 展开层正向场景失效——复核 PS-100',
      ).toBe(true)
    })

    it('resolveModel 返回物理端点模型（getPhysicalModel 校验 + target 作请求侧 model）', () => {
      const win = methodWindow(MODEL_RUNTIME_SRC, 'async resolveModel(model, messages, options) {')
      expect(win, 'PS-100 漂移：resolveModel 消失/改签名——复核 PS-100 锚点 dist/core/model-runtime.js').not.toBe('')
      expect(
        win.includes('const target = this.getPhysicalModel(route.model.provider, route.model.id)'),
        'PS-100 漂移：路由结果不再校验落物理模型——请求侧可能携带非物理形态——复核 PS-100',
      ).toBe(true)
      expect(
        win.includes('return { model: target,'),
        'PS-100 漂移：resolveModel 返回值不再用物理端点 target 作 model——PS-100 主断言失效——复核 PS-100',
      ).toBe(true)
    })
  },
)

describe.skipIf(!AGENT_CORE_DIST)(
  `PS-101 探针：路由失败通路把会话选择写进消息自身（虚拟 key 样本来源）${AGENT_CORE_DIST ? '' : '｜skip：node_modules/@earendil-works/pi-agent-core/dist 不可达'}${PI_DIST ? '' : '｜skip：pi-coding-agent dist 不可达'}`,
  () => {
    it('路由失败 → run 以 error 收终的语义声明在位（agent-session.js 注释自述）', () => {
      const win = methodWindowUntil(AGENT_SESSION_SRC, '_installAgentRequestProjection() {', '_dispatchTurnEndBoundary')
      expect(
        win.includes('failure rejects, which ends the run with an error response'),
        'PS-101 漂移：路由失败收终语义声明变更（虚拟 key 样本的触发通路不再成立）——复核 PS-101 锚点 dist/core/agent-session.js',
      ).toBe(true)
    })

    it('handleRunFailure：failureMessage model/provider 取 state.model（此刻仍是虚拟选择）+ usage 全 0 + 四事件原样发射', () => {
      const win = methodWindow(AGENT_CORE_SRC, 'async handleRunFailure(error, aborted) {')
      expect(win, 'PS-101 漂移：handleRunFailure 消失/改名——复核 PS-101 锚点 pi-agent-core dist/agent.js').not.toBe('')
      expect(
        win.includes('provider: this._state.model.provider') && win.includes('model: this._state.model.id'),
        'PS-101 漂移：failureMessage 不再取 state.model（极少数通路写会话选择进消息的前提消失或改形态）——复核 PS-101（gen-stats 反向命中与 current-only 落盘豁免的前提）',
      ).toBe(true)
      expect(
        win.includes('usage: EMPTY_USAGE'),
        'PS-101 漂移：failureMessage usage 全 0 语义变更——taiji 侧 totalTokens gate 判定前提变化——复核 PS-101',
      ).toBe(true)
      expect(
        win.includes('type: "turn_end", message: failureMessage'),
        'PS-101 漂移：failureMessage 不再经 turn_end 下发（taiji 采样链收不到该消息）——复核 PS-101',
      ).toBe(true)
    })
  },
)
}
