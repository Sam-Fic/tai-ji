import { PI_REJECTION_COMPACTING, PI_REJECTION_PROCESSING } from '../pi-rejection.js';
import { extractFunctionBody, stripComments, stripToCode } from './helpers/pi-dist-fn-extract.js';
import { locatePiCodingAgentDist, locatePiDist, methodWindow, methodWindowUntil } from './helpers/pi-semantics-probe.js';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, beforeAll } from 'vitest';
import { parseCommandArgs, substituteArgs } from '../prompt-template.js';

// ======================================================================
// 合并来源：pi-semantics-bundle-1.test.ts
// ======================================================================
{
// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。


// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。


// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。


// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。


// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。


// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。


// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。

// ======================================================================
// ← src/infra/pi/__tests__/pi-semantics-agent-session.test.ts
// ======================================================================

const PI_DIST = locatePiCodingAgentDist()

const SKIP_REASON = PI_DIST
  ? ''
  : 'node_modules/@earendil-works/pi-coding-agent/dist 不可达（cwd 上溯 6 级未命中）'


const SESSION_SRC = PI_DIST ? readFileSync(join(PI_DIST, 'core', 'agent-session.js'), 'utf-8') : ''


const count = (text: string, needle: string): number => text.split(needle).length - 1

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('pi-semantics-agent-session', () => {
if (!PI_DIST) console.warn(`[pi-semantics] skip：${SKIP_REASON}`)
describe.skipIf(!PI_DIST)(
  `PS-04 探针：setThinkingLevel 条件落盘/发声（isChanging 门控${SKIP_REASON ? `｜skip：${SKIP_REASON}` : ''}）`,
  () => {
    it('isChanging = effective !== previousLevel；appendThinkingLevelChange 与 thinking_level_changed 均在 if (isChanging) 块内', () => {
      // pi 1.0.0：签名第二参 options（ModelMutationOptions.persist）保留——会话内切档默认
      // 不再写全局默认。taiji 单参调用（rpc-mode.js:389
      // session.setThinkingLevel(command.level)）不触发 settings 写入，与 model-service
      // 「per-session runtime state — no persistence needed」设计一致；全局默认由
      // pi-provider-store 独立通路读写。条件落盘/发声（claim 本体）逐行未变。
      const win = methodWindow(SESSION_SRC, 'setThinkingLevel(level, options = {}) {')
      expect(win, 'PS-04 漂移：setThinkingLevel 方法消失/改签名——复核 PS-04 锚点 dist/core/agent-session.js').not.toBe('')
      const isChangingIdx = win.indexOf('const isChanging = effectiveLevel !== previousLevel')
      expect(
        isChangingIdx,
        'PS-04 漂移：isChanging 判定形态消失（同值是否仍跳过落盘？）——复核 PS-04（D9 删轮询的依据）',
      ).toBeGreaterThanOrEqual(0)
      expect(
        win.includes('if (options.persist) {'),
        'PS-04 漂移：options.persist 门控消失（全局默认写入恢复无条件/自动触发？taiji 单参调用将重新污染全局默认）——复核 PS-04',
      ).toBe(true)
      const ifIdx = win.indexOf('if (isChanging) {')
      expect(ifIdx, 'PS-04 漂移：if (isChanging) 块消失——复核 PS-04').toBeGreaterThanOrEqual(0)
      const block = win.slice(ifIdx, ifIdx + 900)
      expect(
        block.includes('appendThinkingLevelChange') && block.includes('thinking_level_changed'),
        'PS-04 漂移：落盘/发声移出 isChanging 块（同值也会发声？）或事件类型改名——复核 PS-04',
      ).toBe(true)
    })
  },
)
describe.skipIf(!PI_DIST)(
  `PS-06 探针：_pendingNextTurnMessages 唯一 drain 点（注入即清空${SKIP_REASON ? `｜skip：${SKIP_REASON}` : ''}）`,
  () => {
    it('全文恰好 1 个 push 点 + 1 个清空点 + 1 个注入消费点，且消费点与清空点相邻（_runAgentPrompt 注入段）', () => {
      expect(
        count(SESSION_SRC, 'this._pendingNextTurnMessages.push('),
        'PS-06 漂移：nextTurn 入队点数量 ≠ 1——入队面变化，复核 PS-06 锚点',
      ).toBe(1)
      expect(
        count(SESSION_SRC, 'this._pendingNextTurnMessages = []'),
        'PS-06 漂移：nextTurn 清空点数量 ≠ 1——出现了额外 drain（pi 自身开始消费？）或消费点消失，复核 PS-06',
      ).toBe(1)
      // 1.8.0：注入从 for-of 逐条 push 改为单次展开 push(...pending)，语义不变
      //（仍是「读同一数组 → 紧随清空」的原子注入段）。
      const injectIdx = SESSION_SRC.indexOf('messages.push(...this._pendingNextTurnMessages)')
      expect(
        injectIdx,
        'PS-06 漂移：注入消费形态消失——drain 改形，复核 PS-06',
      ).toBeGreaterThanOrEqual(0)
      const clearIdx = SESSION_SRC.indexOf('this._pendingNextTurnMessages = []')
      expect(
        clearIdx - injectIdx > 0 && clearIdx - injectIdx < 300,
        'PS-06 漂移：注入与清空不再相邻（消费-清空原子性破坏？）——复核 PS-06',
      ).toBe(true)
    })
  },
)
describe.skipIf(!PI_DIST)(
  `PS-07 探针：_emitAgentSettled 先复位 busy 标志再发事件（${SKIP_REASON ? `skip：${SKIP_REASON}` : ''}）`,
  () => {
    it('方法体首条语句 = _isAgentRunActive = false，先于 agent_settled 事件发射', () => {
      const win = methodWindow(SESSION_SRC, '_emitAgentSettled() {')
      expect(win, 'PS-07 漂移：_emitAgentSettled 方法消失——settled 边沿语义改形，复核 PS-07 锚点').not.toBe('')
      const resetIdx = win.indexOf('this._isAgentRunActive = false')
      const emitIdx = win.indexOf('type: "agent_settled"')
      expect(resetIdx, 'PS-07 漂移：settled 内 busy 复位语句消失——复核 PS-07').toBeGreaterThanOrEqual(0)
      expect(emitIdx, 'PS-07 漂移：agent_settled 事件类型改名——复核 PS-07').toBeGreaterThanOrEqual(0)
      expect(
        resetIdx < emitIdx,
        'PS-07 漂移：busy 复位晚于事件发射——边沿回调内 isIdle 不再恒真，settled 驱动的通知通道时序假设失效，复核 PS-07',
      ).toBe(true)
    })
  },
)
describe.skipIf(!PI_DIST)(
  `PS-08 探针：sendCustomMessage 四分支 + triggerTurn 直达（${SKIP_REASON ? `skip：${SKIP_REASON}` : ''}）`,
  () => {
    it('分支齐全：nextTurn 入队 / isStreaming 分流 / triggerTurn 直达 / isStreaming+triggerTurn:false 延迟落盘 / 其余仅 append', () => {
      // pi 0.84.4：原 else 内联 append 抽成 _appendCustomMessage（push + appendCustomMessageEntry
      // 落盘 + message_start/end 双发，逐行等价），并新增第五分支 defer：isStreaming &&
      // triggerTurn===false 时延迟到 turn 末尾落盘（修 replay 顺序 bug：立即 append 会插进
      // tool call 与 result 之间）。taiji 全侧调用形态 = {triggerTurn:true}（D5 单通道）/
      // {deliverAs:"nextTurn"} / 非流式不传 options——defer 场景 taiji 不可达，claim 四条
      // taiji 消费路径行为不变。
      const win = methodWindow(SESSION_SRC, 'async sendCustomMessage(message, options) {')
      expect(win, 'PS-08 漂移：sendCustomMessage 方法消失/改签名——复核 PS-08 锚点').not.toBe('')
      expect(win.includes('options?.deliverAs === "nextTurn"'), 'PS-08 漂移：nextTurn 分支消失——复核 PS-08').toBe(true)
      expect(
        win.includes('this.isStreaming && options?.triggerTurn !== false'),
        'PS-08 漂移：isStreaming 分流分支（steer|followUp）条件消失——复核 PS-08',
      ).toBe(true)
      const triggerIdx = win.indexOf('else if (options?.triggerTurn)')
      expect(triggerIdx, 'PS-08 漂移：triggerTurn 分支消失——直达起轮路径改形，复核 PS-08').toBeGreaterThanOrEqual(0)
      // 直达语句锚 = 行首语句位的 await（m 模式 ^\s+await …;）。窗口内另有 deferred
      // 形态 this._deferredSettledActions.push(async () => await this._runAgentPrompt(...))
      // ——它的行首是 push 调用非 await 语句，本锚不会命中；旧写法（slice 窗口裸 includes）
      // 命中的恰是 deferred 行，pi 删直达只留延迟时仍绿（审查 2026-10-03 修正）
      // 1.8.0：起轮方法 _runAgentPrompt → _startRun，且入参从单 message 变为
      // `{ messageType: "custom", message: appMessage }`（messageType 判别联合见 1.2.0
      // before_agent_start 变更）。直达语句位（行首 await）形态保持——deferred 形态仍是
      // push(async () => …)，行首非 await，本锚不会误命中。
      expect(
        /^ +await this\._startRun\(\{ messageType: "custom", message: appMessage \}\);/m.test(win.slice(triggerIdx)),
        'PS-08 漂移：triggerTurn 不再走 _startRun 直达（行首语句位）——投递语义变化，复核 PS-08（事故 A 基线 session 唯一成功样本路径）',
      ).toBe(true)
      expect(
        win.includes('else if (this.isStreaming)'),
        'PS-08 漂移：defer 分支（isStreaming+triggerTurn:false 延迟落盘，0.84.4 新增）消失——复核 PS-08',
      ).toBe(true)
      expect(
        win.includes('this._appendCustomMessage(appMessage)'),
        'PS-08 漂移：无 trigger 分支不再走 _appendCustomMessage append——复核 PS-08 与 PS-09',
      ).toBe(true)
      // 落盘/双发下沉在 _appendCustomMessage（0.84.4 从 else 内联抽出）：持久化与双发形态不得再漂
      const appendWin = methodWindow(SESSION_SRC, '_appendCustomMessage(appMessage) {')
      expect(appendWin, 'PS-08 漂移：_appendCustomMessage 方法消失——复核 PS-08').not.toBe('')
      expect(
        appendWin.includes('appendCustomMessageEntry'),
        'PS-08 漂移：custom_message 持久化移出 _appendCustomMessage——复核 PS-08 与 PS-09',
      ).toBe(true)
      expect(
        appendWin.includes('"message_start"') && appendWin.includes('"message_end"'),
        'PS-08 漂移：custom 消息 message_start/end 双发形态变化——core 去双计（effects/registry.ts custom role 跳过）依赖该行为——复核 PS-08',
      ).toBe(true)
    })
  },
)
});

// ======================================================================
// ← src/infra/pi/__tests__/pi-semantics-compaction-details.test.ts
// ======================================================================

const PI_DIST_m2_m2_m2_m2_m2_m2 = locatePiCodingAgentDist()

const SKIP_REASON_m2_m2_m2_m2_m2_m2 = PI_DIST_m2_m2_m2_m2_m2_m2
  ? ''
  : 'node_modules/@earendil-works/pi-coding-agent/dist 不可达（cwd 上溯 6 级未命中）'


// dist 不可达时 skip（describe.skipIf 命中时 vitest 仍执行工厂体——读取必须在模块级
// 三元检查内完成，不能放 describe 体，否则收集期抛错而非 skip）
const SESSION_MANAGER_SRC = PI_DIST_m2_m2_m2_m2_m2_m2 ? readFileSync(join(PI_DIST_m2_m2_m2_m2_m2_m2, 'core', 'session-manager.js'), 'utf-8') : ''

const AGENT_SESSION_SRC = PI_DIST_m2_m2_m2_m2_m2_m2 ? readFileSync(join(PI_DIST_m2_m2_m2_m2_m2_m2, 'core', 'agent-session.js'), 'utf-8') : ''


/** 行为级断言用：动态 import session-manager.js（取 SessionManager 类做原型桩）。 */
type SessionManagerModule = {
  SessionManager?: { prototype: object }
}

const sessionManager: SessionManagerModule | null = await (async () => {
  if (!PI_DIST_m2_m2_m2_m2_m2_m2) return null
  try {
    return (await import(pathToFileURL(join(PI_DIST_m2_m2_m2_m2_m2_m2, 'core', 'session-manager.js')).href)) as SessionManagerModule
  } catch {
    return null
  }
})()

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('pi-semantics-compaction-details', () => {
if (!PI_DIST_m2_m2_m2_m2_m2_m2) console.warn(`[pi-semantics] skip：${SKIP_REASON}`)
describe.skipIf(!PI_DIST_m2_m2_m2_m2_m2_m2)(
  `PS-28 探针：appendCompaction details 透传链静态断言（代码形态${SKIP_REASON ? `｜skip：${SKIP_REASON_m2_m2_m2_m2_m2_m2}` : ''}）`,
  () => {
    const sessionManagerSrc = SESSION_MANAGER_SRC
    const agentSessionSrc = AGENT_SESSION_SRC

    it('appendCompaction：entry 字面量 details 字段逐字引用入参（无克隆/无白名单）', () => {
      const win = methodWindowUntil(
        sessionManagerSrc,
        'appendCompaction(summary, firstKeptEntryId, tokensBefore, details, fromHook, usage)',
        'appendCustomEntry(',
      )
      expect(
        win,
        'PS-28 漂移：appendCompaction 方法消失/改名——compaction 落盘入口改形，复核 PS-28 锚点',
      ).not.toBe('')
      // entry 字面量：details 入参逐字透传（pi 1.0.0 形态：id/timestamp 收简写、
      // firstKeptEntryId 新增 ?? id 自指兜底、新增可选 systemMessage 快照展开；
      // details/usage/fromHook 六字段序透传语义不变）
      expect(
        win,
        'PS-28 漂移：entry 字面量不再逐字引用 details 入参（字段被克隆/裁剪/改名）——extension 写入 details 的自定义字段将静默丢失，复核 session-manager.js appendCompaction 与 PS-28',
      ).toMatch(/\{\s*type: "compaction",\s*id,\s*parentId: this\.leafId,\s*timestamp,\s*summary,\s*firstKeptEntryId: firstKeptEntryId \?\? id,\s*tokensBefore,\s*details,\s*usage,\s*fromHook,/)
      // 防未来克隆化：details 不得出现展开/克隆形态（PS-28 本体负断言）
      expect(
        win.includes('...details') || win.includes('structuredClone(details)'),
        'PS-28 漂移：appendCompaction 出现 details 克隆/展开形态——逐字透传语义被破坏，extension 自定义字段将静默丢失',
      ).toBe(false)
      // 落盘仍走 _appendEntry（append-only 追加，与 PS-18 一致）
      expect(
        win.includes('this._appendEntry(entry);'),
        'PS-28 漂移：appendCompaction 不再经 _appendEntry 落盘——落盘管线改形，复核 PS-28 与 PS-18',
      ).toBe(true)
    })

    it('agent-session：hook 分支 details 原样引用 ×2，调用点与 appendCompaction 形参名一致 ×2', () => {
      // 两条压缩路径（manual/threshold auto）都从 hook result.compaction 取 details 原样引用
      const hookAssign = agentSessionSrc.match(/details = extensionCompaction\.details;/g) ?? []
      expect(
        hookAssign,
        'PS-28 漂移：hook 分支 details 引用点数量变化（≠2）——压缩路径改形，复核 agent-session.js 与 PS-28 锚点',
      ).toHaveLength(2)
      // 调用点：details 变量未经中间变换直接传入（标识符连续，两路径调用形态一致）
      const callRe = /this\.sessionManager\.appendCompaction\(summary, firstKeptEntryId, tokensBefore, details, fromExtension, usage\);/g
      const calls = agentSessionSrc.match(callRe) ?? []
      expect(
        calls,
        'PS-28 漂移：appendCompaction 调用点不再原样传 details（形参改形/加了变换）——details 落盘语义变化，复核 agent-session.js 两个调用点',
      ).toHaveLength(2)
    })
  },
)
describe.skipIf(!sessionManager?.SessionManager)(
  'PS-28 探针：appendCompaction 行为断言（动态 import 实装 dist，原型桩零 fs 写）',
  () => {
    /** 原型桩宿主形状（只暴露 appendCompaction 依赖的成员；_appendEntry 被覆写为捕获器）。
     * pi 1.0.0 起 appendCompaction 前置调 buildSessionProjection()（读 fileEntries + byId 提取
     * systemMessage 快照），桩需提供空 fileEntries 与空 Map 型 byId（空派生视图 → 无 systemMessage 展开）。 */
    type AppendCompactionHost = {
      byId: Map<string, unknown>
      leafId: string
      fileEntries: Array<unknown>
      _appendEntry: (entry: Record<string, unknown>) => void
      appendCompaction: (
        summary: string,
        firstKeptEntryId: string,
        tokensBefore: number,
        details: unknown,
        fromHook: boolean,
        usage: unknown,
      ) => string
    }

    function makeHost(): { host: AppendCompactionHost; captured: Array<Record<string, unknown>> } {
      // Cls 提取在 it 体执行时进行（skip 态不走到这里）——describe 体级非空断言会在
      // 收集期对 null 崩溃，破坏「dist 不可达时 skip 不 fail」契约
      const Cls = sessionManager!.SessionManager!
      const host = Object.create(Cls.prototype) as AppendCompactionHost
      host.byId = new Map()
      host.leafId = 'leaf-0'
      host.fileEntries = []
      const captured: Array<Record<string, unknown>> = []
      // 覆写落盘钩子：捕获 entry 即返回，不触 fileEntries/_persist（零 fs 写）
      host._appendEntry = (entry) => {
        captured.push(entry)
      }
      return { host, captured }
    }

    it('hook 返回的 details（含自定义 model 字段）同引用落盘——逐字透传非克隆', () => {
      const { host, captured } = makeHost()
      const details = {
        engine: 'smart-context',
        mode: 'cross-model',
        model: 'zai-coding-cn/glm-5.3-flash',
        readFiles: ['/a.ts'],
      }
      const usage = { input: 1, output: 2 }
      host.appendCompaction('summary text', 'kept-1', 1234, details, true, usage)

      expect(captured).toHaveLength(1)
      const entry = captured[0]
      expect(entry.type).toBe('compaction')
      // 同一引用 = 逐字透传（克隆/重建对象会 here 红）
      expect(entry.details).toBe(details)
      const gotDetails = entry.details as Record<string, unknown>
      expect(gotDetails.model).toBe('zai-coding-cn/glm-5.3-flash')
      expect(gotDetails.readFiles).toEqual(['/a.ts'])
      // 其余透传字段同verbatim：usage / fromHook / 树形结构
      expect(entry.usage).toBe(usage)
      expect(entry.fromHook).toBe(true)
      expect(entry.parentId).toBe('leaf-0')
      expect(typeof entry.id).toBe('string')
      expect((entry.id as string).length).toBeGreaterThan(0)
      expect(typeof entry.timestamp).toBe('string')
    })
  },
)
});

// ======================================================================
// ← src/infra/pi/__tests__/pi-semantics-compaction-resume.test.ts
// ======================================================================

const AGENT_CORE_DIST = locatePiDist('pi-agent-core', 'agent.js')

const PI_DIST_m2_m2_m2_m2_m2_m2_d1 = locatePiCodingAgentDist()

const SKIP_REASON_m2_m2_m2_m2_m2_m2_d1 =
  PI_DIST_m2_m2_m2_m2_m2_m2_d1 && AGENT_CORE_DIST
    ? ''
    : `node_modules/@earendil-works/{pi-agent-core,pi-coding-agent}/dist 不可达（cwd 上溯 6 级未命中：agent-core=${Boolean(AGENT_CORE_DIST)} coding-agent=${Boolean(PI_DIST)}）`


const AGENT_SRC = AGENT_CORE_DIST ? readFileSync(join(AGENT_CORE_DIST, 'agent.js'), 'utf-8') : ''

const SESSION_SRC_m2_m2_m2_m2 = PI_DIST_m2_m2_m2_m2_m2_m2_d1 ? readFileSync(join(PI_DIST_m2_m2_m2_m2_m2_m2_d1, 'core', 'agent-session.js'), 'utf-8') : ''


const count_m2_m2_m2_m2 = (text: string, needle: string): number => text.split(needle).length - 1

const countRe = (text: string, re: RegExp): number => (text.match(re) ?? []).length

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('pi-semantics-compaction-resume', () => {
if (SKIP_REASON_m2_m2_m2_m2_m2_m2_d1) console.warn(`[pi-semantics] skip：${SKIP_REASON}`)
describe.skipIf(!PI_DIST_m2_m2_m2_m2_m2_m2_d1 || !AGENT_CORE_DIST)(
  `PS-61 探针：manual 压缩掐断语义与事件序（续跑判定条件①③ 承重${SKIP_REASON ? `｜skip：${SKIP_REASON_m2_m2_m2_m2_m2_m2_d1}` : ''}）`,
  () => {
    it('abort() 只置 activeRun 的 AbortController signal（不清队列、无补投副作用）', () => {
      const win = methodWindow(AGENT_SRC, 'abort() {')
      expect(win, 'PS-61 漂移：pi-agent-core abort() 方法消失/改名——复核 PS-61 锚 dist/agent.js:202-204').not.toBe('')
      expect(
        win.includes('this.activeRun?.abortController.abort();'),
        'PS-61 漂移：abort() 不再是纯 signal 置位（出现队列清理/补投副作用？）——「掐断即停、pi 不自续跑」前提变化，复审 PS-61',
      ).toBe(true)
    })

    it('compact() 第一步 await this.abort() 先于 compaction_start{manual} emit；JSDoc never retries 原文在场', () => {
      const win = methodWindow(SESSION_SRC_m2_m2_m2_m2, 'async compact(customInstructions) {')
      expect(win, 'PS-61 漂移：compact() 方法消失/改签名——复核 PS-61 锚 dist/core/agent-session.js:2132').not.toBe('')

      const abortIdx = win.indexOf('await this.abort();')
      expect(
        abortIdx,
        'PS-61 漂移：compact() 不再先 abort 当前 run（被掐 turn 语义消失？）——续跑判定条件③ 失效，复审 PS-61',
      ).toBeGreaterThanOrEqual(0)
      const startIdx = win.indexOf('this._emit({ type: "compaction_start", reason: "manual" });')
      expect(
        startIdx,
        'PS-61/PS-62 漂移：manual compaction_start emit 改形——复核 PS-62 锚 dist/core/agent-session.js:2135',
      ).toBeGreaterThanOrEqual(0)
      expect(
        abortIdx < startIdx,
        'PS-61 漂移：compaction_start 先于 abort（agent_end 不再保证先于 compaction_start 到达）——续跑判定条件③ 的事件序前提变化，复审 PS-61 并重跑探针 P-reason(c)',
      ).toBe(true)

      expect(
        countRe(SESSION_SRC_m2_m2_m2_m2, /Manual compaction never retries or\s*\n\s*\*\s*continues the interrupted agent turn/),
        'PS-61 漂移：never retries 契约文案消失/变更——pi 对被掐 turn 的「不续跑」承诺变化，runtime 续跑投递须复审是否变重复起 run',
      ).toBe(1)
    })
  },
)
describe.skipIf(!PI_DIST_m2_m2_m2_m2_m2_m2_d1)(
  `PS-62 探针：compaction reason 词表恒三值（manual / threshold / overflow${SKIP_REASON ? `｜skip：${SKIP_REASON_m2_m2_m2_m2_m2_m2_d1}` : ''}）`,
  () => {
    it('manual 路径 start/end 恒字面量 manual（end 成功/aborted 两处）', () => {
      expect(
        count_m2_m2_m2_m2(SESSION_SRC_m2_m2_m2_m2, 'this._emit({ type: "compaction_start", reason: "manual" });'),
        'PS-62 漂移：manual compaction_start 字面量 emit 消失/改形/复制——复核 PS-62 锚 dist/core/agent-session.js:2135',
      ).toBe(1)
      expect(
        countRe(SESSION_SRC_m2_m2_m2_m2, /type: "compaction_end",\s*\n\s*reason: "manual",/g),
        'PS-62 漂移：manual compaction_end 不再是成功/aborted 两处 reason:"manual"——runtime 续跑判定的 reason==="manual" 词表面变化，复审 PS-62',
      ).toBe(2)
    })

    it('auto 路径 reason 经 _runAutoCompaction 变量透传，词表仅 threshold/overflow 两值', () => {
      expect(
        SESSION_SRC_m2_m2_m2_m2.includes('async _runAutoCompaction(reason, willRetry)'),
        'PS-62 漂移：_runAutoCompaction 签名/参数改形——reason 透传链断锚，复核 PS-62 锚 dist/core/agent-session.js:2423',
      ).toBe(true)
      expect(
        count_m2_m2_m2_m2(SESSION_SRC_m2_m2_m2_m2, 'this._emit({ type: "compaction_start", reason });'),
        'PS-62 漂移：auto compaction_start 不再透传 reason 变量——词表锚改形，复核 PS-62 锚 :1747',
      ).toBe(1)
      expect(
        count_m2_m2_m2_m2(SESSION_SRC_m2_m2_m2_m2, 'this._emit({ type: "compaction_end", reason,'),
        'PS-62 漂移：auto compaction_end 不再透传 reason 变量——词表锚改形，复核 PS-62 锚 :1844',
      ).toBe(1)
      // pi 1.0.0 第三处：_checkCompaction post-run 复查段超限即 threshold 压缩
      expect(
        count_m2_m2_m2_m2(SESSION_SRC_m2_m2_m2_m2, '_runAutoCompaction("threshold"'),
        'PS-62 漂移：threshold 调用点数量变化（预期 3：_compactBeforeNextAssistantResponse / prepareRequest 重试 / _checkCompaction post-run 复查）——auto 词表构成变化，复审 PS-62',
      ).toBe(3)
      expect(
        count_m2_m2_m2_m2(SESSION_SRC_m2_m2_m2_m2, '_runAutoCompaction("overflow"'),
        'PS-62 漂移：overflow 调用点数量变化（预期 2）——auto 词表构成变化，复审 PS-62',
      ).toBe(2)
    })
  },
)
describe.skipIf(!PI_DIST_m2_m2_m2_m2_m2_m2_d1)(
  `PS-63 探针：extension 命令 args = 首个空格后的原样余串（revoke entryId 投递承重${SKIP_REASON ? `｜skip：${SKIP_REASON_m2_m2_m2_m2_m2_m2_d1}` : ''}）`,
  () => {
    it('_tryExecuteExtensionCommand 以首个空格切分且 args 为原样余串（无 trim/引号解析）', () => {
      const win = methodWindow(SESSION_SRC_m2_m2_m2_m2, 'async _tryExecuteExtensionCommand(text) {')
      expect(win, 'PS-63 漂移：_tryExecuteExtensionCommand 消失/改签名——复核 PS-63 锚 dist/core/agent-session.js:1600-1602').not.toBe('')

      const splitIdx = win.indexOf('const spaceIndex = text.indexOf(" ");')
      expect(
        splitIdx,
        'PS-63 漂移：首空格切分（indexOf(" ")）消失/改形——host-internals __taiji_nav__ 的 entryId 投递前提变化，复审 PS-63',
      ).toBeGreaterThanOrEqual(0)
      const argsIdx = win.indexOf('text.slice(spaceIndex + 1)')
      expect(
        argsIdx,
        'PS-63 漂移：args 不再是首空格后的原样余串（trim/引号解析/二次切分？）——单空格拼接的 entryId 失真即 nav mismatch，复审 PS-63',
      ).toBeGreaterThanOrEqual(0)
      expect(
        win.indexOf('text.slice(1, spaceIndex)'),
        'PS-63 漂移：commandName 切分形态变化——命令名/args 切分整体改形，复审 PS-63',
      ).toBeGreaterThanOrEqual(0)
      expect(splitIdx < argsIdx, 'PS-63 漂移：切分行相对序变化——复核 PS-63').toBe(true)
      expect(
        win.includes('.trim()'),
        'PS-63 漂移：args 切分段出现 trim——余串不再是原样（首尾空格被剥），单空格形态等价性破坏，复审 PS-63',
      ).toBe(false)
    })
  },
)
});

// ======================================================================
// ← src/infra/pi/__tests__/pi-semantics-defer-marker-survival.test.ts
// ======================================================================

/** 定位仓库根（含 docs/pi-semantics.json 的目录，cwd 逐级上溯）。 */
function locateRepoRoot(): string | null {
  let dir = process.cwd()
  for (let i = 0; i < 6; i++) {
    if (existsSync(join(dir, 'docs', 'pi-semantics.json'))) return dir
    const parent = join(dir, '..')
    if (parent === dir) break
    dir = parent
  }
  return null
}


const CODING_AGENT_DIST = locatePiDist('pi-coding-agent', 'config.js')

const AGENT_CORE_DIST_m2 = locatePiDist('pi-agent-core', 'agent.js')

const REPO_ROOT = locateRepoRoot()

const SKIP_REASON_m2_m2_m2_m2 = CODING_AGENT_DIST && AGENT_CORE_DIST_m2 && REPO_ROOT
  ? ''
  : 'node_modules/@earendil-works/{pi-coding-agent,pi-agent-core}/dist 或仓库根不可达（cwd 上溯 6 级未命中）'


// dist 不可达时 skip（describe.skipIf 命中时 vitest 仍执行工厂体——读取必须在模块级
// 三元检查内完成，不能放 describe 体，否则收集期抛错而非 skip）
const AGENT_SESSION_SRC_m2 = CODING_AGENT_DIST ? readFileSync(join(CODING_AGENT_DIST, 'core', 'agent-session.js'), 'utf-8') : ''

const AGENT_CORE_SRC = AGENT_CORE_DIST_m2 ? readFileSync(join(AGENT_CORE_DIST_m2, 'agent.js'), 'utf-8') : ''

const AGENT_LOOP_SRC = AGENT_CORE_DIST_m2 ? readFileSync(join(AGENT_CORE_DIST_m2, 'agent-loop.js'), 'utf-8') : ''

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('pi-semantics-defer-marker-survival', () => {
if (SKIP_REASON_m2_m2_m2_m2) console.warn(`[pi-semantics] skip：${SKIP_REASON}`)
describe.skipIf(SKIP_REASON_m2_m2_m2_m2 !== '')(
  `PS-26 探针：transform 面唯一性与裸标记两通路存活（静态断言${SKIP_REASON ? `｜skip：${SKIP_REASON_m2_m2_m2_m2}` : ''}）`,
  () => {
    const agentSession = AGENT_SESSION_SRC_m2
    const agentCore = AGENT_CORE_SRC
    const agentLoop = AGENT_LOOP_SRC

    it('pi-coding-agent prompt()：input hook 是全文唯一 transform 询问点（hasHandlers("input")/emitInput 各仅 1 处）', () => {
      // 唯一性 = steer/followUp/_queueSteer/_queueFollowUp 无 input hook 的结构性依据：
      // transform 询问点不在任何 steer 侧函数中出现（steer 通路无改写侧的静态证明）
      expect(agentSession.match(/hasHandlers\("input"\)/g), 'hasHandlers("input") 出现 >1 处——transform 询问面扩大，复核 PS-26 锚点').toHaveLength(1)
      expect(agentSession.match(/\.emitInput\(/g), '.emitInput( 出现 >1 处——input 事件发射侧扩大，复核 PS-26 锚点').toHaveLength(1)
    })

    it('pi-coding-agent prompt()：文本替换仅由 hook transform 结果驱动（非 transform 不改文本）', () => {
      // pi 1.0.0：hook 拦截段从 prompt() 内联抽为独立方法 _runInputHandlers（检查反转为早退，
      // handled → undefined 终止），transform 条件分支语义不变
      const hook = /async _runInputHandlers\(text, images, source, streamingBehavior\) \{\s*\n\s*if \(!this\._extensionRunner\.hasHandlers\("input"\)\) \{\s*\n\s*return \{ text, images \};\s*\n\s*\}\s*\n\s*const inputResult = await this\._extensionRunner\.emitInput\(/
        .exec(agentSession)
      expect(hook, 'PS-26 漂移：prompt() 的 input hook 拦截段（_runInputHandlers）形态改变——复核 agent-session.js').not.toBeNull()
      expect(
        agentSession.includes('if (inputResult.action === "transform") {'),
        'PS-26 漂移：prompt() 不再按 inputResult.action === "transform" 条件替换文本——hook 语义变化，复核 PS-26',
      ).toBe(true)
    })

    it('pi-coding-agent _queueSteer：原文本构造消息对象（无标记剥离），经 agent.steer 入队', () => {
      // _queueSteer 消息 content 直接由入参 text 构造——steer 通路文本从入队起原样
      expect(
        agentSession.includes('const content = [{ type: "text", text }];'),
        'PS-26 漂移：_queueSteer 不再以入参 text 原样构造 content——steer 通路出现改写点，复核 agent-session.js',
      ).toBe(true)
      // 1.8.0：steer 入参从内联对象改为先构造 message 常量再传入
      //（`const message = { role: "user", content, timestamp: Date.now() }; … this.agent.steer(message);`）。
      // 语义不变：content 仍由原文本构造，无任何标记剥离。
      expect(
        agentSession.includes('this.agent.steer(message);'),
        'PS-26 漂移：_queueSteer 不再经 this.agent.steer 入队——steering 链变化，复核 agent-session.js',
      ).toBe(true)
    })

    it('pi-coding-agent _handleAgentEvent：message_end 的 event.message 原样落盘（事件与持久化同源）', () => {
      expect(
        agentSession.includes('this.sessionManager.appendMessage(event.message);'),
        'PS-26 漂移：message_end 落盘不再原样 appendMessage(event.message)——落盘文本可能与事件分流，复核 agent-session.js _handleAgentEvent',
      ).toBe(true)
    })

    it('pi-agent-core runAgentLoop：初始 prompt 消息原样 emit message_start/message_end（send 通路落盘/回流来源）', () => {
      // pi 1.0.0：prompts 先经 declareToolChanges（工具装载有增量时插入 system 消息，无增量原样直通
      // ——user prompt 文本零改写），循环变量改名 prompt → message
      const init = /const initialMessages = declareToolChanges\(context, prompts\);[\s\S]*?for \(const message of initialMessages\) \{\s*\n\s*await emit\(\{ type: "message_start", message \}\);\s*\n\s*await emit\(\{ type: "message_end", message \}\);\s*\n\s*\}/
        .exec(agentLoop)
      expect(init, 'PS-26 漂移：runAgentLoop 初始 prompt 不再原样 emit message_start/message_end——send 通路 user 消息事件/落盘来源变化，复核 agent-loop.js').not.toBeNull()
    })

    it('pi-agent-core runLoop：steering drain 后的消息直接 emit + push 上下文（steer 通路零 transform 注入）', () => {
      // pi 1.0.0：循环头 = declareToolChanges 包裹（prepared + pending 合并注入；steering 消息
      // 无工具增量时原样直通），注入块 emit + push 四行同现不变
      const inject = /for \(const message of declareToolChanges\(currentContext, \[\.\.\.preparedMessages, \.\.\.pendingMessages\]\)\) \{\s*\n\s*await emit\(\{ type: "message_start", message \}\);\s*\n\s*await emit\(\{ type: "message_end", message \}\);\s*\n\s*currentContext\.messages\.push\(message\);\s*\n\s*newMessages\.push\(message\);/
        .exec(agentLoop)
      expect(inject, 'PS-26 漂移：steering 消息注入块不再「原样 emit + 直接 push 上下文」——steer 通路出现改写点，复核 agent-loop.js runLoop').not.toBeNull()
    })

    it('pi-agent-core agent.js：getSteeringMessages = steeringQueue.drain() 原样返回（队列到注入点间无变换）', () => {
      expect(
        agentCore.includes('steeringQueue.enqueue(message);'),
        'PS-26 漂移：agent.steer 不再直接 enqueue 消息——入队面出现改写，复核 agent.js',
      ).toBe(true)
      const drain = /getSteeringMessages: async \(\) => \{[\s\S]*?return this\.steeringQueue\.drain\(\);/.exec(agentCore)
      expect(drain, 'PS-26 漂移：getSteeringMessages 不再原样返回 steeringQueue.drain()——drain 面出现变换，复核 agent.js createLoopConfig').not.toBeNull()
    })

    it('taiji 标记身份面单源对齐（message-identity 单源 + LLM 视野过滤）', () => {
      // [消息域身份契约] uuid 段 SSOT = shared message-identity.ts 的
      // MESSAGE_ID_UUID_SEGMENT 单处字面量；提取/构造/剥离单源（extractMessageId /
      // markerLiteral / stripMarkers），core/runtime 派生面零手写模式段。
      // 标记随文本落盘全程存活（会话文件谁都不剥），LLM 视野过滤归 host-internals
      // marker-context-filter 窄镜像。
      // 探针保持源码直读（不 import 生产模块，独立性不变）：提取 segment 重建正则，
      // 行为断言与生产消费方等价。
      const identitySrc = readFileSync(join(REPO_ROOT as string, 'packages', 'shared', 'src', 'message-identity.ts'), 'utf-8')
      const messageSrc = readFileSync(join(REPO_ROOT as string, 'packages', 'shared', 'src', 'message.ts'), 'utf-8')
      const coreSrc = readFileSync(join(REPO_ROOT as string, 'packages', 'core', 'src', 'domain', 'chat', 'apply-entry-convert.ts'), 'utf-8')
      const rtSrc = readFileSync(join(REPO_ROOT as string, 'packages', 'runtime', 'src', 'infra', 'pi', 'entry-tree-builder.ts'), 'utf-8')
      const extSrc = readFileSync(join(REPO_ROOT as string, 'extensions', 'taiji', 'host-bridge', 'src', 'internals', 'marker-context-filter.ts'), 'utf-8')
      const segmentDef = /export const MESSAGE_ID_UUID_SEGMENT = '(.+?)'/.exec(identitySrc)
      expect(segmentDef, 'shared MESSAGE_ID_UUID_SEGMENT 字面量提取失败——复核 packages/shared/src/message-identity.ts').not.toBeNull()
      // [MF-1-11] uuid 模式段手写体全仓单点：message-identity.ts 恰 1 处；message.ts /
      // core apply-entry-convert / runtime entry-tree-builder 零残留（残留 = 派生器回退
      // 或新问题点）
      expect(identitySrc.match(/\[0-9a-f\]\{8\}/g)?.length, 'shared message-identity.ts uuid 模式段手写体超出 MESSAGE_ID_UUID_SEGMENT 单点').toBe(1)
      expect(/\[0-9a-f\]\{8\}/.test(messageSrc), 'shared message.ts 残留手写 uuid 模式段——身份段未随契约换源清理').toBe(false)
      expect(/\[0-9a-f\]\{8\}/.test(coreSrc), 'core apply-entry-convert 残留手写 uuid 模式段——SSOT 回退').toBe(false)
      expect(/\[0-9a-f\]\{8\}/.test(rtSrc), 'runtime entry-tree-builder 残留手写 uuid 模式段——SSOT 回退').toBe(false)

      // 提取面行为对齐（重建 EXTRACT_MESSAGE_ID_RE：新单形态裸 uuid + legacy `u-` 前缀
      // 只读兼容，i 旗标容忍历史大写 hex）；收养 `m-` 形态不在 uuid 提取面（只读兼容
      // 归消费侧宽松剥除面，不进身份判定）。
      const extractRe = new RegExp(`<!--taiji:msg:(?:u-)?(${segmentDef![1]})-->`, 'i')
      const bareUuid = '3f2a1b4c-5d6e-4f7a-8b9c-0d1e2f3a4b5c'
      expect(`queue text <!--taiji:msg:${bareUuid}-->`.match(extractRe)?.[1], '裸标记未被提取正则命中——出站单形态提取失效').toBe(bareUuid)
      expect(`prompt text\n<!--taiji:msg:u-${bareUuid}-->`.match(extractRe)?.[1], 'legacy u- 标记未被提取正则命中——只读兼容断裂').toBe(bareUuid)
      const upper = '3F2504E0-4F89-41D3-9A0C-0305E82C3301'
      expect(`<!--taiji:msg:${upper}-->`.match(extractRe)?.[1]).toBe(upper)
      expect('<!--taiji:msg:not-a-uuid-->'.match(extractRe)).toBeNull()
      expect('<!--taiji:msg:m-lz3k00-7-->'.match(extractRe)).toBeNull()

      // LLM 视野过滤（marker-context-filter 窄镜像源码重建）：剥体宽松 `[^>]*`（识别面
      // 必须超集于产生面——新单形态 / legacy u- / 旧 m- / 残缺形态全剥），只剥紧邻单个
      // 前导分隔符（空格或换行）；会话文件本体不剥（标记是跨 pi 边界唯一身份载体）。
      const prefixDef = /const MESSAGE_MARKER_PREFIX = "(.+?)"/.exec(extSrc)
      const suffixDef = /const MESSAGE_MARKER_SUFFIX = "(.+?)"/.exec(extSrc)
      expect(prefixDef, 'marker-context-filter MESSAGE_MARKER_PREFIX 窄镜像缺失').not.toBeNull()
      expect(suffixDef, 'marker-context-filter MESSAGE_MARKER_SUFFIX 窄镜像缺失').not.toBeNull()
      expect(extSrc.includes('[^>]*'), 'marker-context-filter 剥体不再是宽松形态——识别面收严将漏剥历史形态标记').toBe(true)
      const stripRe = new RegExp(`[ \\n]?${prefixDef![1]}[^>]*${suffixDef![1]}`, 'g')
      expect(`原文 <!--taiji:msg:${bareUuid}-->`.replace(stripRe, '')).toBe('原文')
      expect(`原文\n<!--taiji:msg:u-${bareUuid}-->`.replace(stripRe, '')).toBe('原文')
      expect('残缺 <!--taiji:msg:whatever-->'.replace(stripRe, '')).toBe('残缺')
    })
  },
)
});

// ======================================================================
// ← src/infra/pi/__tests__/pi-semantics-extension-command-error.test.ts
// ======================================================================

const PI_DIST_m2_m2_m2 = locatePiCodingAgentDist()

const SKIP_REASON_m2_m2_m2_m2_d1 = PI_DIST_m2_m2_m2
  ? ''
  : 'node_modules/@earendil-works/pi-coding-agent/dist 不可达（cwd 上溯 6 级未命中）'


const SESSION_SRC_m2_m2_m2_m2_d1 = PI_DIST_m2_m2_m2 ? readFileSync(join(PI_DIST_m2_m2_m2, 'core', 'agent-session.js'), 'utf-8') : ''


const count_m2_m2_m2_m2_d1 = (text: string, needle: string): number => text.split(needle).length - 1

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('pi-semantics-extension-command-error', () => {
if (!PI_DIST_m2_m2_m2) console.warn(`[pi-semantics] skip：${SKIP_REASON}`)
describe.skipIf(!PI_DIST_m2_m2_m2)(
  `PS-71 探针：命令 handler 抛错的 event 标记值 = "command"（D10③ 过滤判据值域锚定${SKIP_REASON ? `｜skip：${SKIP_REASON_m2_m2_m2_m2_d1}` : ''}）`,
  () => {
    it('catch 分支恒产 event:"command" + extensionPath "command:<名>" 模板，且 "command" 值全文件唯一（非命令来源不共用该值）', () => {
      const win = methodWindow(SESSION_SRC_m2_m2_m2_m2_d1, 'async _tryExecuteExtensionCommand(text) {')
      expect(
        win,
        'PS-71 漂移：_tryExecuteExtensionCommand 方法消失/改签名——复核 PS-71 锚 dist/core/agent-session.js _tryExecuteExtensionCommand',
      ).not.toBe('')

      // 标记值全文件恰出现 1 次（值域唯一性：其他错误来源共用该值 = 过滤判据把非命令
      // 错误也放进 toast；标记值改名 = 判据静默失效、命令失败零反馈——两个方向都红）
      expect(
        count_m2_m2_m2_m2_d1(SESSION_SRC_m2_m2_m2_m2_d1, 'event: "command"'),
        'PS-71 漂移：event:"command" 标记值数量变化——useChat.ts 的 errorEvent !== \'command\' 过滤判据失效（命令失败零 toast，D10③ 盲区回归）；处置流程与 pi-rejection 同族：复核 dist _tryExecuteExtensionCommand catch 分支 → 同步 useChat.ts 判据值 → 更新 docs/pi-semantics.json PS-71 verifiedWith',
      ).toBe(1)

      // 分支位置：该标记值位于方法窗口内 catch 分支的 emitError 载荷中（不在 catch 内 =
      // 错误来源改形，过滤语义须复审）
      const catchIdx = win.indexOf('catch (err) {')
      expect(
        catchIdx,
        'PS-71 漂移：handler 抛错不再走 catch 分支（错误吞掉或改走别的上报侧？）——复核 PS-71',
      ).toBeGreaterThanOrEqual(0)
      const eventIdx = win.indexOf('event: "command"')
      expect(
        eventIdx > catchIdx,
        'PS-71 漂移：event:"command" 不在 catch 分支内（emitError 位置/来源改形）——复核 PS-71',
      ).toBe(true)

      // extensionPath 前缀模板与 event 标记同载荷相邻（useChat.ts 按 "command:" 前缀剥出
      // 可读命令名；两者拆散 = 过滤命中但 toast 显示原始 extensionPath）
      const pathIdx = win.indexOf('extensionPath: `command:${commandName}`')
      expect(
        pathIdx,
        'PS-71 漂移：extensionPath 不再是 `command:${commandName}` 模板——useChat.ts 的 "command:" 前缀剥离失效（toast 显示原始路径）；同族处置：同步 useChat.ts 前缀逻辑与 PS-71 verifiedWith',
      ).toBeGreaterThanOrEqual(0)
      expect(
        Math.abs(eventIdx - pathIdx) < 200,
        'PS-71 漂移：event 标记与 extensionPath 模板不再同载荷相邻（载荷结构改形）——复核 PS-71',
      ).toBe(true)
    })
  },
)
});

// ======================================================================
// ← src/infra/pi/__tests__/pi-semantics-model-resolution.test.ts
// ======================================================================

const PI_DIST_m2_m2_m2_d1 = locatePiCodingAgentDist()

const SKIP_REASON_m2_m2 = PI_DIST_m2_m2_m2_d1
  ? ''
  : 'node_modules/@earendil-works/pi-coding-agent/dist 不可达（cwd 上溯 6 级未命中）'


const readDistFile = (rel: string): string => readFileSync(join(PI_DIST_m2_m2_m2_d1 as string, rel), 'utf-8')


/** 行为级断言用：动态 import dist/core/model-resolver.js（纯函数，依赖 chalk/pi-ai 均可解析）。 */
type ModelResolverModule = {
  findExactModelReferenceMatch?: (ref: string, models: Array<{ id: string; provider?: string }>) => unknown
}

const modelResolver: ModelResolverModule | null = await (async () => {
  if (!PI_DIST_m2_m2_m2_d1) return null
  try {
    return (await import(pathToFileURL(join(PI_DIST_m2_m2_m2_d1, 'core', 'model-resolver.js')).href)) as ModelResolverModule
  } catch {
    return null
  }
})()

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('pi-semantics-model-resolution', () => {
if (!PI_DIST_m2_m2_m2_d1) console.warn(`[pi-semantics] skip：${SKIP_REASON}`)
describe.skipIf(!PI_DIST_m2_m2_m2_d1)(
  `PS-01 探针：--model pattern 匹配语义（代码形态断言${SKIP_REASON ? `｜skip：${SKIP_REASON_m2_m2}` : ''}）`,
  () => {
    it('args.js 声明 --model 为 pattern（非精确 ID）', () => {
      const args = readDistFile(join('cli', 'args.js'))
      expect(
        args.includes('--model <pattern>'),
        'PS-01 漂移：args.js 不再以 <pattern> 语义声明 --model（改回精确 ID？）——复核 docs/pi-semantics.json PS-01 锚点 dist/cli/args.js',
      ).toBe(true)
    })

    it('exact 匹配 = id toLowerCase 全等（1.8.0 重构为 selectReference）', () => {
      const resolver = readDistFile(join('core', 'model-resolver.js'))
      expect(
        resolver.includes('function findExactModelReferenceMatch'),
        'PS-01 漂移：findExactModelReferenceMatch 函数消失/改名——复核 PS-01 锚点 dist/core/model-resolver.js',
      ).toBe(true)
      // 1.8.0：exact 匹配移入 selectReference，形态从 `normalizedReference` 变量
      // 改为对入参 text 直接 toLowerCase 后比较。
      expect(
        resolver.includes('model.id.toLowerCase() === lowerText'),
        'PS-01 漂移：exact 匹配不再是 toLowerCase 相等——大小写语义变化，复核 PS-01（事故 A 根因 F1）',
      ).toBe(true)
      // [1.8.0 语义变更] 旧版 canonical 双命中（同 provider 大小写孪生）返回 undefined；
      // 1.8.0 改为「同 provider 唯一候选直接 resolved」——孪生不再判歧义，静默选第一条。
      // taiji 侧不依赖该歧义判定：packages/subagent-core/src/shared/model-ref.ts 的
      // collectCaseVariants / ambiguousVariantError 自带孪生检查（更严格，拒绝放行）。
      // 故此处只锁「选一个」的现状形态，不再断言歧义作废。
      expect(
        resolver.includes('candidates.length === 0') && resolver.includes('return { status: "resolved", model: candidates[0] }'),
        'PS-01 漂移：exact 命中后的候选裁决形态消失——复核 selectReference 的 candidates 分支',
      ).toBe(true)
    })

    it('无 exact 命中时 contains 模糊 → isAlias 分桶 → localeCompare 降序取最大', () => {
      const resolver = readDistFile(join('core', 'model-resolver.js'))
      // 1.8.0：模糊匹配体收敛到 fuzzyMatches()，形参名 modelPattern → text/lowerText
      expect(
        resolver.includes('model.id.toLowerCase().includes(lowerText)'),
        'PS-01 漂移：contains 模糊匹配形态消失——匹配规则改形，复核 PS-01',
      ).toBe(true)
      // 1.8.0：两数组（aliases / datedVersions）各自的 sort 合并为 bestFuzzyMatch 内
      // 单条「alias 优先否则全集」再 sort 取首——取最大规则未变（事故 A 的 429 根因防线仍在）。
      // [1.12.0 语义不变] 形态改写：中间变量 matches → ranked，分桶与归并合并为三元表达式
      // `const aliases = ranked.filter(...)` + `[...(aliases.length > 0 ? aliases : ranked)]`。
      expect(
        resolver.includes('ranked.filter((model) => isAlias(model.id))') &&
          resolver.includes('(aliases.length > 0 ? aliases : ranked)') &&
          resolver.includes('.sort((a, b) => b.id.localeCompare(a.id))[0]'),
        'PS-01 漂移：isAlias 分桶 / localeCompare 取最大形态消失——「选哪个」规则改形（事故 A 的 429 根因），复核 PS-01',
      ).toBe(true)
    })
  },
)
describe.skipIf(!PI_DIST_m2_m2_m2_d1 || !modelResolver?.findExactModelReferenceMatch)(
  'PS-01 探针：findExactModelReferenceMatch 行为断言（动态 import dist/core/model-resolver.js）',
  () => {
    const fn = modelResolver!.findExactModelReferenceMatch!
    const mk = (id: string) => [{ id, provider: 'p', name: id }]

    it('大小写不敏感全等放行（请求小写命中大写 id）', () => {
      expect(fn('glm-5.3', mk('GLM-5.3'))).toMatchObject({ id: 'GLM-5.3' })
    })

    it('[1.8.0] canonical 双命中改为静默选第一条（旧版判歧义作废 → taiji 自备孪生检查）', () => {
      const twins = [...mk('GLM-5.3'), ...mk('glm-5.3')]
      // 1.8.0 selectReference：同 provider 时 `if (new Set(candidates.map(m => m.provider)).size === 1)
      // return { status: "resolved", model: candidates[0] }` —— 孪生不再 undefined。
      // 生产防线在 taiji 自己的 collectCaseVariants（subagent-core/model-ref.ts），
      // 本用例只锁 pi 侧现状，防反向漂移回 undefined 时无人察觉。
      expect(fn('glm-5.3', twins)).toMatchObject({ id: 'GLM-5.3' })
      expect(fn('GLM-5.3', twins)).toMatchObject({ id: 'GLM-5.3' })
    })

    it('无命中 → undefined（exact 段不模糊）', () => {
      expect(fn('no-such-model', mk('GLM-5.3'))).toBeUndefined()
    })
  },
)
});

// ======================================================================
// ← src/infra/pi/__tests__/pi-semantics-model-snapshot.test.ts
// ======================================================================

function locatePiDistLocal(): string | null {
  let dir = process.cwd()
  for (let i = 0; i < 6; i++) {
    const candidate = join(dir, 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist')
    if (existsSync(join(candidate, 'core', 'model-runtime.js'))) return candidate
    const parent = join(dir, '..')
    if (parent === dir) break
    dir = parent
  }
  return null
}


function locatePiAiDist(): string | null {
  let dir = process.cwd()
  for (let i = 0; i < 6; i++) {
    const candidate = join(dir, 'node_modules', '@earendil-works', 'pi-ai', 'dist')
    if (existsSync(join(candidate, 'models.js'))) return candidate
    const parent = join(dir, '..')
    if (parent === dir) break
    dir = parent
  }
  return null
}


const PI_DIST_m2 = locatePiDistLocal()

const PI_AI_DIST = locatePiAiDist()

const SKIP_REASON_m2_m2_d1 = PI_DIST_m2 && PI_AI_DIST
  ? ''
  : 'pi 实装 dist 不可达（cwd 上溯 6 级未命中 pi-coding-agent / pi-ai）'


/** 读 dist 文件正文（含路径定位 + 存在性断言，便于失败时一眼看出是文件被改名还是内容变了）。 */
function readDist(dist: string, relative: string): string {
  const path = join(dist, relative)
  expect(existsSync(path), `pi 实装文件缺失（路径可能被改名）：${relative}`).toBe(true)
  return readFileSync(path, 'utf-8')
}


/** 取以 `start` 开头到 `endExclusive` 的片段（两端按首次出现匹配；用于把断言限定在函数体内）。 */
function slice(source: string, start: string, endExclusive: string): string {
  const from = source.indexOf(start)
  expect(from, `锚点未命中：${start}`).toBeGreaterThanOrEqual(0)
  const to = source.indexOf(endExclusive, from)
  expect(to, `结束锚点未命中：${endExclusive}`).toBeGreaterThan(from)
  return source.slice(from, to)
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('pi-semantics-model-snapshot', () => {
if (!PI_DIST_m2 || !PI_AI_DIST) {
  console.warn(`[pi-semantics-model-snapshot] skip：${SKIP_REASON}`)
}
describe.skipIf(!PI_DIST_m2 || !PI_AI_DIST)('PS-41 · set_model 只查内存快照 + Model not found 文案', () => {
  it('set_model 从 getAvailableSnapshot() 解析，未命中回 `Model not found: <provider>/<id>`', () => {
    const src = readDist(PI_DIST_m2!, 'modes/rpc/rpc-mode.js')
    const body = slice(src, 'case "set_model"', 'case "cycle_model"')
    expect(body).toContain('modelRuntime.getAvailableSnapshot()')
    expect(body).toMatch(/models\.find\(\s*\(m\)\s*=>\s*m\.provider === command\.provider && m\.id === command\.modelId/)
    expect(body).toContain('Model not found: ${command.provider}/${command.modelId}')
    // 唯一的落点：快照找不到就报错，没有任何「重读磁盘 / 触发 refresh」的兜底
    expect(body).not.toContain('ModelConfig.load')
    expect(body).not.toContain('refresh(')
  })

  it('getAvailableSnapshot() 只回缓存（快照来自 create() 期 refresh，运行期不自动重建）', () => {
    const src = readDist(PI_DIST_m2!, 'core/model-runtime.js')
    const body = slice(src, 'getAvailableSnapshot()', 'getError()')
    expect(body).toContain('return this.snapshot.available')
    // 快照更新点只在 updateModelSnapshot（由 rebuildProviders / refresh 触发）
    const update = slice(src, 'updateModelSnapshot()', 'async runAvailabilityRefresh')
    expect(update).toContain('available: all.filter(')
  })

  it('getError() 合成 config error + per-provider composition error（坏配置的唯一判据面）', () => {
    const src = readDist(PI_DIST_m2!, 'core/model-runtime.js')
    const body = slice(src, 'getError()', 'getRegisteredProviderConfig')
    expect(body).toContain('this.config.getError()')
    expect(body).toContain('compositionErrors')
    expect(body).toContain('this.availabilityError')
  })
})
describe.skipIf(!PI_DIST_m2 || !PI_AI_DIST)('PS-42 · refresh 重读磁盘 + allowNetwork:false 零网络', () => {
  it('ModelRuntime.refresh 首行重读 models.json 配置并按新配置重组 providers', () => {
    const src = readDist(PI_DIST_m2!, 'core/model-runtime.js')
    const body = slice(src, 'async refresh(options = {})', 'registerNativeProvider')
    expect(body).toContain('this.config = await ModelConfig.load(this.modelsPath)')
    expect(body).toMatch(/rebuildProviders\(\)|recomposeProvider\(providerId\)/)
    expect(body).toContain('updateModelSnapshot()')
    // 1.12.0：入参从 options.signal 改为 withLifetime(options.signal) 派生的 signal（运行时
    // 生命周期绑定），排队可用性刷新的语义不变。
    expect(body).toContain('queueAvailabilityRefresh(signal)')
    expect(body).toContain('return { aborted:')
    // 返回体不含 getError（调用方必须另调 registry.getError()）
    expect(body).not.toContain('getError')
  })

  it('allowNetwork:false 在凭据解析 / 网络动作之前提前返回（pi-ai 本地恢复相位）', () => {
    const src = readDist(PI_AI_DIST!, 'models.js')
    const body = slice(src, 'async refresh(options = {})', 'async resolveRefreshCredential')
    // 关键 early-return：本地相位跑完就 return，resolvedCredential 之前
    expect(body).toMatch(/if \(!allowNetwork \|\| signal\.aborted\)\s*\n\s*return;/)
    expect(body).toContain('const allowNetwork = options.allowNetwork ?? true')
  })

  it('ModelRegistry.refresh 直通 runtime，getError 是独立方法（两个调用点）', () => {
    const src = readDist(PI_DIST_m2!, 'core/model-registry.js')
    const refresh = slice(src, 'refresh(options)', 'getError()')
    expect(refresh).toContain('return this.runtime.refresh(options)')
    const getError = slice(src, 'getError()', 'getAll()')
    expect(getError).toContain('return this.runtime.getError()')
  })
})
describe.skipIf(!PI_DIST_m2 || !PI_AI_DIST)('PS-43 · ModelConfig.load 的两种不可用形态', () => {
  it('ENOENT → 合法空 config 且无 error', () => {
    const src = readDist(PI_DIST_m2!, 'core/model-config.js')
    const body = slice(src, 'static async load(', 'getProvider(')
    expect(body).toMatch(/code === "ENOENT"/)
    expect(body).toContain('return new ModelConfig(new Map())')
  })

  it('解析 / schema 失败 → 空 config + error 全文（含两类文案）', () => {
    const src = readDist(PI_DIST_m2!, 'core/model-config.js')
    const body = slice(src, 'static async load(', 'getProvider(')
    expect(body).toMatch(/Failed to parse models\.json/)
    expect(body).toMatch(/Invalid models\.json schema/)
  })

  it('ModelIdentityFields.id 必填且 minLength 1（id 缺失会拒载整个文件）', () => {
    const src = readDist(PI_DIST_m2!, 'core/model-config.js')
    // 1.12.0：模型定义 schema 拆成按类型的三个 Type.Object（Chat/Image/Classifier），共享字段
    // 经 ModelIdentityFields（id/name）与 ModelDefinitionFields（baseUrl/input/...）展开进各类型，
    // ModelDefinitionSchema 是三者的 Type.Union。id 锚点随之挪到 ModelIdentityFields——三个
    // 类型共享同一份 id 定义，锁的语义不变（id 必填且非空串，缺/空即整文件拒载）。
    const body = slice(src, 'const ModelIdentityFields', 'const ModelOverrideSchema')
    expect(body).toMatch(/id:\s*Type\.String\(\{[^}]*minLength:\s*1[^}]*\}\)/)
    // id 不在 Optional 里（必填）
    expect(body).not.toMatch(/id:\s*Type\.Optional/)
    // 三个类型 schema 各自展开了 ModelIdentityFields（id 语义对全部类型生效）
    expect(body.match(/\.\.\.ModelIdentityFields,/g)?.length).toBe(3)
    const provider = slice(src, 'const ProviderConfigSchema', 'const ModelsConfigSchema')
    expect(provider).toMatch(/models:\s*Type\.Optional\(Type\.Array\(ModelDefinitionSchema\)\)/)
  })

  it('providers.models 无 string 分支（字符串模型项对 pi 非法）', () => {
    const src = readDist(PI_DIST_m2!, 'core/model-config.js')
    const provider = slice(src, 'const ProviderConfigSchema', 'const ModelsConfigSchema')
    // `models` 只接受对象数组——U6 取消「字符串归一」的依据
    expect(provider).not.toMatch(/Type\.Union\(\[Type\.String/)
  })
})
describe.skipIf(!PI_DIST_m2 || !PI_AI_DIST)('PS-41 附：setModel 的持久层面（model_change 落 session JSONL）', () => {
  it('agent-session.setModel → sessionManager.appendModelChange(provider, modelId)（切模型必落 entry）', () => {
    const src = readDist(PI_DIST_m2!, 'core/agent-session.js')
    const body = slice(src, 'async setModel(model, options = {})', 'async cycleModel')
    expect(body).toContain('this.sessionManager.appendModelChange(model.provider, model.id)')
  })

  it('model_change entry 形状 = {type, id, parentId, timestamp, provider, modelId}', () => {
    const src = readDist(PI_DIST_m2!, 'core/session-manager.js')
    const body = slice(src, 'appendModelChange(provider, modelId)', 'appendLabelChange')
    expect(body).toContain('type: "model_change"')
    expect(body).toContain('provider,')
    expect(body).toContain('modelId,')
  })
})
});

// ======================================================================
// ← src/infra/pi/__tests__/pi-semantics-prompt-rejection.test.ts
// ======================================================================

const PI_DIST_m2_d1 = locatePiCodingAgentDist()

const SKIP_REASON_m2 = PI_DIST_m2_d1
  ? ''
  : 'node_modules/@earendil-works/pi-coding-agent/dist 不可达（cwd 上溯 6 级未命中）'


const SESSION_SRC_m2 = PI_DIST_m2_d1 ? readFileSync(join(PI_DIST_m2_d1, 'core', 'agent-session.js'), 'utf-8') : ''


const count_m2 = (text: string, needle: string): number => text.split(needle).length - 1

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('pi-semantics-prompt-rejection', () => {
if (!PI_DIST_m2_d1) console.warn(`[pi-semantics] skip：${SKIP_REASON}`)
describe.skipIf(!PI_DIST_m2_d1)(
  `PS-22 探针：prompt() manual 压缩拒绝原文（_compactionAbortController 分支${SKIP_REASON ? `｜skip：${SKIP_REASON_m2}` : ''}）`,
  () => {
    it('原文存在且在 prompt() 内 _compactionAbortController 检查之后（转译 reason:"compacting" 的识别依据）', () => {
      const win = methodWindow(SESSION_SRC_m2, 'async prompt(text, options) {')
      expect(win, 'PS-22 漂移：prompt() 方法消失/改签名——复核 PS-22 锚点 dist/core/agent-session.js').not.toBe('')

      // 原文全文恰出现 1 次（文案漂移即红——runtime classifyPromptRejection 按 includes 识别；
      // 识别串 = PI_REJECTION_COMPACTING 常量单点，F1-18）
      expect(
        count_m2(SESSION_SRC_m2, PI_REJECTION_COMPACTING),
        'PS-22 漂移：manual 压缩拒绝文案消失/变更——runtime 转译失效退化为 message.error，同步 infra/pi/pi-rejection.ts PI_REJECTION_COMPACTING 后更新 verifiedWith',
      ).toBe(1)

      // 分支位置：原文紧跟 _compactionAbortController !== undefined 检查（仍在 prompt() 窗口内）
      // 1.8.0：拒绝条件从「仅 compaction」扩为「compaction 或 branchSummary」——
      // `if (this._compactionAbortController !== undefined || this._branchSummaryAbortController !== undefined)`。
      // 拒绝文案（本探针的锁对象）未变前缀，只是同分支多覆盖了一种 busy 来源。
      const checkIdx = win.indexOf('if (this._compactionAbortController !== undefined')
      expect(
        checkIdx,
        'PS-22 漂移：_compactionAbortController 前置检查移出 prompt()（manual 压缩改走别的拒绝路径？）——复核 PS-22',
      ).toBeGreaterThanOrEqual(0)
      const throwIdx = win.indexOf(`"${PI_REJECTION_COMPACTING}`)
      expect(
        throwIdx > checkIdx && throwIdx - checkIdx < 200,
        'PS-22 漂移：拒绝 throw 与 controller 检查不再相邻（检查顺序/分支改形）——复核 PS-22',
      ).toBe(true)
    })
  },
)
describe.skipIf(!PI_DIST_m2_d1)(
  `PS-23 探针：prompt() isStreaming 拒绝原文（auto 压缩 / post-run 窗口${SKIP_REASON ? `｜skip：${SKIP_REASON_m2}` : ''}）`,
  () => {
    it('原文存在且在 prompt() 内 isStreaming 无 streamingBehavior 分支（转译 reason:"processing" 的识别依据）', () => {
      const win = methodWindow(SESSION_SRC_m2, 'async prompt(text, options) {')
      expect(win, 'PS-23 漂移：prompt() 方法消失/改签名——复核 PS-23 锚点').not.toBe('')

      // 原文全文恰出现 1 次（文案漂移即红——runtime classifyPromptRejection 按 includes 识别；
      // 识别串 = PI_REJECTION_PROCESSING 常量单点，F1-18）
      expect(
        count_m2(SESSION_SRC_m2, PI_REJECTION_PROCESSING),
        'PS-23 漂移：isStreaming 拒绝文案消失/变更——runtime 转译失效退化为 message.error，同步 infra/pi/pi-rejection.ts PI_REJECTION_PROCESSING 后更新 verifiedWith',
      ).toBe(1)

      // 分支位置：原文位于 if (this.isStreaming) { if (!options?.streamingBehavior) throw 链内
      const streamingIdx = win.indexOf('if (this.isStreaming) {')
      expect(
        streamingIdx,
        'PS-23 漂移：isStreaming 分流分支移出 prompt()（busy 拒绝路径改形？）——复核 PS-23',
      ).toBeGreaterThanOrEqual(0)
      // 1.8.0：拒绝逻辑从 prompt() 内联搬到 _queuePrompt()——isStreaming 分支改为
      // `await this._queuePrompt(prepared.text, prepared.images, options)` 单点委派，
      // 由 _queuePrompt 首行做 `if (!options?.streamingBehavior) throw`。
      // 语义链不变：prompt() 流式 + 无 streamingBehavior → 抛同一原文。
      const queueCallIdx = win.indexOf('await this._queuePrompt(prepared.text, prepared.images, options)')
      expect(
        queueCallIdx > streamingIdx,
        'PS-23 漂移：isStreaming 分支不再委派 _queuePrompt（busy 拒绝路径改形？）——复核 PS-23',
      ).toBe(true)
      const throwIdx = SESSION_SRC_m2.indexOf(`"${PI_REJECTION_PROCESSING}`)
      expect(
        throwIdx >= 0,
        'PS-23 漂移：拒绝原文在 dist 内消失——复核 PS-23',
      ).toBe(true)
      expect(
        SESSION_SRC_m2.slice(throwIdx - 300, throwIdx).includes('!options?.streamingBehavior'),
        'PS-23 漂移：streamingBehavior 缺省检查消失（裸 prompt 语义变化，taiji 调用形态恒两参）——复核 PS-23',
      ).toBe(true)
    })
  },
)
});

// ======================================================================
// PS-102 探针段（pi-semantics.json PS-102 登记；provider-aggregation 域）
// —— pi 重试预算缺省值 + taiji 影子副本对拍
// ======================================================================

/** 定位仓库根（含 docs/pi-semantics.json 的目录，cwd 逐级上溯）。 */
function locateRepoRoot_ps102(): string | null {
  let dir = process.cwd()
  for (let i = 0; i < 6; i++) {
    if (existsSync(join(dir, 'docs', 'pi-semantics.json'))) return dir
    const parent = join(dir, '..')
    if (parent === dir) break
    dir = parent
  }
  return null
}


const PI_DIST_ps102 = locatePiCodingAgentDist()

const REPO_ROOT_ps102 = locateRepoRoot_ps102()

const SKIP_REASON_ps102 = PI_DIST_ps102 && REPO_ROOT_ps102
  ? ''
  : 'node_modules/@earendil-works/pi-coding-agent/dist 或仓库根不可达（cwd 上溯 6 级未命中）'


// dist 不可达时 skip（describe.skipIf 命中时 vitest 仍执行工厂体——读取必须在模块级
// 三元检查内完成，不能放 describe 体，否则收集期抛错而非 skip）
const SETTINGS_MANAGER_SRC_ps102 = PI_DIST_ps102 ? readFileSync(join(PI_DIST_ps102, 'core', 'settings-manager.js'), 'utf-8') : ''

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('pi-semantics-retry-budget', () => {
if (!PI_DIST_ps102 || !REPO_ROOT_ps102) console.warn(`[pi-semantics] skip：${SKIP_REASON_ps102}`)
describe.skipIf(!PI_DIST_ps102 || !REPO_ROOT_ps102)(
  `PS-102 探针：pi 重试预算缺省值 maxRetries=3 / enabled=true + taiji 影子副本对拍（${SKIP_REASON_ps102 ? `skip：${SKIP_REASON_ps102}` : 'settings-manager.js getRetrySettings/getRetryEnabled'}）`,
  () => {
    it('getRetryEnabled 缺省 true（`retry?.enabled ?? true`——重试默认开启）', () => {
      const win = methodWindow(SETTINGS_MANAGER_SRC_ps102, 'getRetryEnabled() {')
      expect(win, 'PS-102 漂移：getRetryEnabled 方法消失/改名——复核 PS-102 锚点 dist/core/settings-manager.js:648-650').not.toBe('')
      // 1.8.0：缺省值从方法内联字面量收敛到 SETTINGS_DEFAULTS（settings-defaults.js）——
      // `return this.settings.retry?.enabled ?? SETTINGS_DEFAULTS.retry.enabled;`。
      // 语义未变（缺省仍为 true），且这恰好就是探针第三条用例本来就要求的「单一源」形态。
      expect(
        win.includes('return this.settings.retry?.enabled ?? SETTINGS_DEFAULTS.retry.enabled;'),
        'PS-102 漂移：getRetryEnabled 缺省值读取形态变化（重试缺省停用？）——taiji readMaxRetries 的 enabled===false→0 语义基准变化（停用形态与缺省形态的边界移动），复核 PS-102',
      ).toBe(true)
      const defaultsSrc = readDist(PI_DIST_m2!, 'core/settings-defaults.js')
      expect(
        /retry:\s*\{[^}]*enabled:\s*true/.test(defaultsSrc),
        'PS-102 漂移：SETTINGS_DEFAULTS.retry.enabled 不再是 true（重试缺省停用？）——复核 PS-102',
      ).toBe(true)
    })

    it('getRetrySettings 的 maxRetries 缺省 3（`retry?.maxRetries ?? 3`）且 enabled 委派 getRetryEnabled', () => {
      const win = methodWindow(SETTINGS_MANAGER_SRC_ps102, 'getRetrySettings() {')
      expect(win, 'PS-102 漂移：getRetrySettings 方法消失/改名——复核 PS-102 锚点 dist/core/settings-manager.js:659-666').not.toBe('')
      expect(
        win.includes('maxRetries: this.settings.retry?.maxRetries ?? SETTINGS_DEFAULTS.retry.maxRetries,'),
        'PS-102 漂移：maxRetries 缺省值读取形态变化——taiji DEFAULT_MAX_RETRIES=3 影子副本与实际预算分裂（「链内失败计数 ≥ 预算 → burnt → failover」阈值偏移，用户侧 failover 时机静默变化），复核 PS-102 并同步 extensions/universal/provider/src/aggregation/index.ts',
      ).toBe(true)
      const defaultsSrc2 = readDist(PI_DIST_m2!, 'core/settings-defaults.js')
      expect(
        /retry:\s*\{[^}]*maxRetries:\s*3/.test(defaultsSrc2),
        'PS-102 漂移：SETTINGS_DEFAULTS.retry.maxRetries 不再是 3——taiji DEFAULT_MAX_RETRIES=3 影子副本分裂，复核 PS-102',
      ).toBe(true)
      // 两缺省值必须同源：enabled 经 getRetryEnabled 委派（不得在 getRetrySettings 内联第二处缺省定义）
      expect(
        win.includes('enabled: this.getRetryEnabled(),'),
        'PS-102 漂移：getRetrySettings 不再委派 getRetryEnabled（enabled 缺省值出现第二处内联定义？）——两缺省值分裂风险，复核 PS-102',
      ).toBe(true)
    })

    it('taiji 影子副本对拍：DEFAULT_MAX_RETRIES 与 dist 缺省值一致，readMaxRetries 的 enabled===false→0 在场', () => {
      const extSrc = readFileSync(join(REPO_ROOT_ps102 as string, 'extensions', 'universal', 'provider', 'src', 'aggregation', 'index.ts'), 'utf-8')
      // 1.8.0：缺省值实体在 settings-defaults.js，从那里取真值对拍 taiji 的影子常量
      const distDefault = /retry:\s*\{[^}]*maxRetries:\s*(\d+)/.exec(
        readDist(PI_DIST_m2!, 'core/settings-defaults.js'),
      )
      expect(distDefault, 'PS-102 漂移：dist getRetrySettings 的 maxRetries 缺省形态消失（`?? <n>` 不存在）——复核 PS-102 锚点').not.toBeNull()
      const shadow = /const DEFAULT_MAX_RETRIES = (\d+)/.exec(extSrc)
      expect(shadow, 'PS-102 漂移：provider-aggregation index.ts 的 DEFAULT_MAX_RETRIES 常量消失/改名——taiji 侧影子副本锚点丢失，复核 PS-102').not.toBeNull()
      expect(
        Number(shadow![1]),
        'PS-102 漂移：taiji DEFAULT_MAX_RETRIES 与 pi 缺省值分裂——「超过 pi 的重试次数即 failover」阈值偏移，复核 PS-102 并同步 extensions/universal/provider/src/aggregation/index.ts',
      ).toBe(Number(distDefault![1]))
      // 停用形态：enabled=false = 零次重试（预算读 0）——与 pi 缺省 true 互补的 taiji 侧判据
      expect(
        extSrc.includes('if (retry?.enabled === false) return 0'),
        'PS-102 漂移：readMaxRetries 的 enabled===false→0 分支消失——retry 停用形态下预算语义变化（首败即超 → burnt 的规则失效），复核 PS-102',
      ).toBe(true)
    })
  },
)
});
}

// ======================================================================
// 合并来源：pi-semantics-bundle-2.test.ts
// ======================================================================
{
// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。


// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。


// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。


// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。


// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。


// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。


// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。

// ======================================================================
// ← src/infra/pi/__tests__/pi-semantics-prompt-response.test.ts
// ======================================================================

const PI_DIST = locatePiCodingAgentDist()

const SKIP_REASON = PI_DIST
  ? ''
  : 'node_modules/@earendil-works/pi-coding-agent/dist 不可达（cwd 上溯 6 级未命中）'


const RPC_MODE_SRC = PI_DIST ? readFileSync(join(PI_DIST, 'modes', 'rpc', 'rpc-mode.js'), 'utf-8') : ''

const SESSION_SRC = PI_DIST ? readFileSync(join(PI_DIST, 'core', 'agent-session.js'), 'utf-8') : ''


/** 提取 rpc-mode.js 里某 case 分支的窗口文本（到下一个 case 声明或文件尾）。 */
function caseWindow(rpcModeText: string, caseLabel: string): string {
  const start = rpcModeText.indexOf(`case "${caseLabel}":`)
  if (start === -1) return ''
  const rest = rpcModeText.slice(start)
  const next = /\n\s+case "/.exec(rest.slice(10))
  return next ? rest.slice(0, 10 + next.index) : rest
}


const count = (text: string, needle: string): number => text.split(needle).length - 1

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('pi-semantics-prompt-response', () => {
if (!PI_DIST) console.warn(`[pi-semantics] skip：${SKIP_REASON}`)
describe.skipIf(!PI_DIST)(
  `PS-81 探针：prompt success 唯一发送点 = preflightResult 回调（静态断言${SKIP_REASON ? `｜skip：${SKIP_REASON}` : ''}）`,
  () => {
    it('success(id, "prompt", { disposition }) 恰一次且位于 preflightResult 回调内（先置 preflightSucceeded）', () => {
      const win = caseWindow(RPC_MODE_SRC, 'prompt')
      expect(win, 'PS-81 漂移：case "prompt" 分支消失——RPC 面改形，复核 PS-81 锚点').not.toBe('')

      // 唯一发送点：全文恰一次 success(id, "prompt"（受理面不存在第二条 success 通道）
      expect(
        count(win, 'success(id, "prompt"'),
        'PS-81 漂移：prompt success 不再唯一（出现第二条 success 通道？）——回执唯一性失效，复核 PS-81',
      ).toBe(1)

      // 归属：preflightResult 回调先声明，success 输出在其内（不是 catch / 主链路上的独立输出）
      const preflightIdx = win.indexOf('preflightResult: (disposition) => {')
      expect(
        preflightIdx,
        'PS-81 漂移：preflightResult 回调形态消失——success 发送点不再由 prompt 受理回调驱动，复核 PS-81',
      ).toBeGreaterThanOrEqual(0)
      const successIdx = win.indexOf('output(success(id, "prompt", { disposition }))')
      expect(
        successIdx,
        'PS-81 漂移：success 载荷不再携带 { disposition }——回执形状改形，复核 PS-81 与 prompt-ack extractDisposition',
      ).toBeGreaterThan(preflightIdx)
      expect(
        win.slice(preflightIdx, successIdx).includes('preflightSucceeded = true;'),
        'PS-81 漂移：preflightResult 回调不再先置 preflightSucceeded——catch 守卫将失去「已受理」记忆，复核 PS-81',
      ).toBe(true)
    })

    it('.catch 仅在 !preflightSucceeded 时 output error（受理后的异常不改写回执）', () => {
      const win = caseWindow(RPC_MODE_SRC, 'prompt')
      const catchIdx = win.indexOf('.catch((e) => {')
      expect(catchIdx, 'PS-81 漂移：prompt 链上的 .catch 分支消失——失败面改形，复核 PS-81').toBeGreaterThanOrEqual(0)
      const guardIdx = win.indexOf('if (!preflightSucceeded) {', catchIdx)
      expect(
        guardIdx,
        'PS-81 漂移：catch 不再以 !preflightSucceeded 守卫——已受理的 prompt 抛错会被改写成 error response，复核 PS-81',
      ).toBeGreaterThan(catchIdx)
      expect(
        win.indexOf('output(error(id, "prompt", e.message))', guardIdx),
        'PS-81 漂移：catch 的 error 输出形态变化（error(id, "prompt", …) 消失/移位），复核 PS-81',
      ).toBeGreaterThan(guardIdx)
    })
  },
)
describe.skipIf(!PI_DIST)(
  `PS-81 探针：prompt() disposition 值域 = handled / queued / started（静态断言${SKIP_REASON ? `｜skip：${SKIP_REASON}` : ''}）`,
  () => {
    it('preflightResult 调用点全集 = handled×2 / queued×1 / started×1（1.8.0 拆分后跨 prompt/_preparePrompt/_queuePrompt）', () => {
      const win = methodWindow(SESSION_SRC, 'async prompt(text, options) {')
      expect(win, 'PS-81 漂移：prompt() 方法消失/改签名——复核 PS-81 锚点 dist/core/agent-session.js').not.toBe('')

      // 1.8.0：preflight() 拆分，prompt() 窗口内只剩 handled×1（扩展命令接管）/ started×1；
      // 另两处随 input hook 短路进 `_preparePrompt`（handled）、流式排队进 `_queuePrompt`（queued）——
      // 三态语义不变，窗口内 `preflightResult?.("…")` 形态剩 2 处。窗口外那两处由下一条用例补全。
      const literals = [...win.matchAll(/preflightResult\?\.\("([a-z]+)"\)/g)].map((m) => m[1])
      expect(
        literals.sort(),
        'PS-81 漂移：disposition 值域变化（新增/删除/改名受理态）——prompt-ack 的 disposition 收窄与「三态皆受理」' +
          '语义需重新复核，改锚点后同步 prompt-ack.ts 头注与 docs/pi-semantics.json PS-81',
      ).toEqual(['handled', 'started'])

      // 1.8.0 形态补全：input hook 短路（handled）在 _preparePrompt 内，流式排队（queued）在
      // _queuePrompt 内；两者仍由 prompt() 主路径调用，仍构成 prompt() 的受理态全集。
      expect(
        methodWindow(SESSION_SRC, 'async _preparePrompt(text, options) {'),
        'PS-81 漂移：_preparePrompt 抽离形态消失——handled（input hook 短路）调用点定位失败，复核 PS-81',
      ).toContain('preflightResult?.("handled")')
      expect(
        methodWindow(SESSION_SRC, 'async _queuePrompt(text, images, options) {'),
        'PS-81 漂移：_queuePrompt 抽离形态消失——queued（流式排队）调用点定位失败，复核 PS-81',
      ).toContain('options.preflightResult?.("queued")')

      // disposition 值域不越出三态（全文口径；1.8.0 里 onStarted 回调也走 `preflightResult?.()` 形态）
      const allLiterals = [...SESSION_SRC.matchAll(/preflightResult\?\.\("([a-z]+)"\)/g)].map((m) => m[1])
      expect(
        allLiterals.sort(),
        'PS-81 漂移：全文 preflightResult 字面量值域变化（新增/删除/改名受理态）——prompt-ack 的 disposition 收窄与「三态皆受理」语义需重新复核，改锚点后同步 prompt-ack.ts 头注与 docs/pi-semantics.json PS-81',
      ).toEqual(['handled', 'handled', 'queued', 'started'])
    })

    it('started 在 _startRun 起轮之前发出（受理 = 起轮前，非完成后回执）', () => {
      const win = methodWindow(SESSION_SRC, 'async prompt(text, options) {')
      const startedIdx = win.indexOf('preflightResult?.("started")')
      expect(
        startedIdx,
        'PS-81 漂移：started disposition 调用点消失——起轮受理回执形态改形，复核 PS-81',
      ).toBeGreaterThanOrEqual(0)

      // 1.8.0：_runAgentPrompt 改名为 _startRun，且 started 不再直接调用——经其第二参数
      // onStarted 回调，在「消息已备好、首次请求之前」执行（同 :1509 _startRun 体内
      // onStarted?.() 先于 this.agent.prompt(messages)）。语义仍是「起轮前受理回执」。
      const runIdx = win.indexOf('await this._startRun(')
      expect(
        runIdx,
        'PS-81 漂移：_startRun 调用消失/改名（1.8.0 起 _runAgentPrompt 已改名）——复核 PS-81 锚点',
      ).toBeGreaterThanOrEqual(0)
      expect(
        startedIdx,
        'PS-81 漂移：started 不再位于 _startRun 调用点内——started 不再是起轮回执，复核 PS-81',
      ).toBeGreaterThan(runIdx)
      expect(
        win.slice(runIdx),
        'PS-81 漂移：started 不再作为 _startRun 的 onStarted 回传入参——起轮前受理语义可能改形，复核 PS-81',
      ).toContain('() => preflightResult?.("started")')
      expect(
        win.slice(runIdx, startedIdx).includes('() => '),
        'PS-81 漂移：started 调用点不再处于 _startRun 的回调入参位置（而是独立前置调用？）——复核 PS-81',
      ).toBe(true)

      // 回调执行点仍在起轮首个请求之前（onStarted?.() 先于 this.agent.prompt(messages)）
      const startRunWin = methodWindow(SESSION_SRC, 'async _startRun(trigger, onStarted) {')
      expect(
        startRunWin,
        'PS-81 漂移：_startRun 方法消失——复核 PS-81 锚点 dist/core/agent-session.js',
      ).not.toBe('')
      const onStartedIdx = startRunWin.indexOf('onStarted?.()')
      expect(
        onStartedIdx,
        'PS-81 漂移：_startRun 不再调用 onStarted——started 回执执行点消失，复核 PS-81',
      ).toBeGreaterThanOrEqual(0)
      expect(
        startRunWin.indexOf('await this.agent.prompt(messages)'),
        'PS-81 漂移：onStarted 不再先于首个请求发出——started 变成完成后回执，preflight 语义失效，复核 PS-81',
      ).toBeGreaterThan(onStartedIdx)
    })
  },
)
});

// ======================================================================
// ← src/infra/pi/__tests__/pi-semantics-reclaim-primitives.test.ts
// ======================================================================

const PI_DIST_m2 = locatePiCodingAgentDist()

const SKIP_REASON_m2 = PI_DIST_m2
  ? ''
  : 'node_modules/@earendil-works/pi-coding-agent/dist 不可达（cwd 上溯 6 级未命中）'


const SESSION_SRC_m2 = PI_DIST_m2 ? readFileSync(join(PI_DIST_m2, 'core', 'agent-session.js'), 'utf-8') : ''

const RPC_SRC = PI_DIST_m2 ? readFileSync(join(PI_DIST_m2, 'modes', 'rpc', 'rpc-mode.js'), 'utf-8') : ''


const count_m2 = (text: string, needle: string): number => text.split(needle).length - 1

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('pi-semantics-reclaim-primitives', () => {
if (SKIP_REASON_m2) console.warn(`[pi-semantics] skip：${SKIP_REASON}`)
describe.skipIf(!PI_DIST_m2)(
  `PS-64 探针：pi 队列条目无身份、无条目级收回原语${SKIP_REASON ? `｜skip：${SKIP_REASON_m2}` : ''}`,
  () => {
    it('出队判定 = message_start(user) 时全文 indexOf 文本匹配（无 id 参与）', () => {
      const win = methodWindow(SESSION_SRC_m2, '_handleAgentEvent = async (event) => {')
      expect(win, 'PS-64 漂移：_handleAgentEvent 消失/改名——复核 PS-64 锚 dist/core/agent-session.js:190').not.toBe('')

      expect(
        win.includes('event.type === "message_start" && event.message.role === "user"'),
        'PS-64 漂移：出队判定的 message_start(user) 门控改形——出队时机/通道变化，复审 PS-64',
      ).toBe(true)
      const steerIdx = win.indexOf('this._steeringMessages.indexOf(messageText)')
      const followIdx = win.indexOf('this._followUpMessages.indexOf(messageText)')
      expect(
        steerIdx,
        'PS-64 漂移：steering 队列不再按全文 indexOf 文本匹配出队（引入 id 寻址？）——「队列条目无身份」前提变化，对账器「全收→标记识别」机制可换窄接口，复审 PS-64',
      ).toBeGreaterThanOrEqual(0)
      expect(
        followIdx,
        'PS-64 漂移：followUp 队列不再按全文 indexOf 文本匹配出队——同上，复审 PS-64',
      ).toBeGreaterThanOrEqual(0)
      expect(steerIdx < followIdx, 'PS-64 漂移：两队列出队块相对序变化——复核 PS-64').toBe(true)
    })

    it('队列数组的条目级移除点全文件恰各一处（均在文本匹配出队块内），无按 id 撤单条方法', () => {
      expect(
        count_m2(SESSION_SRC_m2, '_steeringMessages.splice'),
        'PS-64 漂移：_steeringMessages.splice 运营点数量变化（预期 1）——出现第二条目级移除点（可能是条目级收回原语），复审 PS-64',
      ).toBe(1)
      expect(
        count_m2(SESSION_SRC_m2, '_followUpMessages.splice'),
        'PS-64 漂移：_followUpMessages.splice 运营点数量变化（预期 1）——同上，复审 PS-64',
      ).toBe(1)
    })

    it('clearQueue() 是唯一批量收回原语且队列级全清（返回拷贝 + 置空 + agent.clearAllQueues）', () => {
      const win = methodWindow(SESSION_SRC_m2, 'clearQueue() {')
      expect(win, 'PS-64 漂移：clearQueue() 方法消失/改名——复核 PS-64 锚 dist/core/agent-session.js:1846').not.toBe('')

      expect(
        win.includes('const steering = [...this._steeringMessages];'),
        'PS-64 漂移：clearQueue 不再返回队列拷贝——rpc-client.clearQueue 的 PiQueueSnapshot 回读语义定位失败，复审 PS-64',
      ).toBe(true)
      expect(
        win.includes('this._steeringMessages = [];') && win.includes('this._followUpMessages = [];'),
        'PS-64 漂移：clearQueue 不再整体置空两队列（改为选择性移除？）——「队列级全清」语义变化，对账器全收假设失效，复审 PS-64',
      ).toBe(true)
      expect(
        win.includes('this.agent.clearAllQueues();'),
        'PS-64 漂移：clearQueue 不再同步清空 agent 层队列——队列级全清不彻底，复审 PS-64',
      ).toBe(true)
      expect(
        count_m2(SESSION_SRC_m2, 'clearQueue() {'),
        'PS-64 漂移：clearQueue 方法定义数量变化（预期 1）——复核 PS-64',
      ).toBe(1)
    })
  },
)
describe.skipIf(!PI_DIST_m2)(
  `PS-65 探针：RPC 投递原语族恒五条且全部队列级${SKIP_REASON ? `｜skip：${SKIP_REASON_m2}` : ''}`,
  () => {
    it('投递原语族五 case 各恰一处，无条目级寻址/按 id 撤回命令', () => {
      for (const cmd of ['case "prompt"', 'case "steer"', 'case "follow_up"', 'case "abort"', 'case "clear_queue"']) {
        expect(
          count_m2(RPC_SRC, cmd),
          `PS-65 漂移：投递原语 ${cmd} 数量变化（预期 1）——RPC 投递原语族构成变化，复审 PS-65`,
        ).toBe(1)
      }
      expect(
        RPC_SRC.includes('case "remove') || RPC_SRC.includes('reclaim'),
        'PS-65 漂移：RPC 命令范围出现 remove/reclaim 类形态（疑似条目级收回原语）——pi 收回粒度上界不再队列级，对账器「全收+标记识别+三分处置」可被窄接口替代，复审 PS-64/PS-65',
      ).toBe(false)
    })

    it('clear_queue 的实装 = session.clearQueue() 队列级全清（无条目参数）', () => {
      const caseIdx = RPC_SRC.indexOf('case "clear_queue": {')
      expect(caseIdx, 'PS-65 漂移：clear_queue case 消失——pi 失去唯一批量收回原语，复审 PS-65').toBeGreaterThanOrEqual(0)
      const win = RPC_SRC.slice(caseIdx, RPC_SRC.indexOf('};', caseIdx))
      expect(
        win.includes('session.clearQueue()'),
        'PS-65 漂移：clear_queue 不再透传 session.clearQueue()（实装改形）——收回原语协议范围变化，rpc-client.clearQueue 契约定位失败，复审 PS-65',
      ).toBe(true)
      expect(
        count_m2(RPC_SRC, 'session.clearQueue()'),
        'PS-65 漂移：session.clearQueue() 调用点数量变化（预期 1）——复核 PS-65',
      ).toBe(1)
    })
  },
)
describe.skipIf(!PI_DIST_m2)(
  `PS-66 探针：非流式时 pi 忽略 streamingBehavior 参数${SKIP_REASON ? `｜skip：${SKIP_REASON_m2}` : ''}`,
  () => {
    it('prompt() 对 streamingBehavior 的消费全部在流式前提下，非流式路径零读取', () => {
      const win = methodWindow(SESSION_SRC_m2, 'async prompt(text, options) {')
      expect(win, 'PS-66 漂移：prompt() 方法消失/改名——复核 PS-66 锚 dist/core/agent-session.js:1481').not.toBe('')

      const prepareWin = methodWindow(SESSION_SRC_m2, 'async _preparePrompt(text, options) {')
      expect(
        prepareWin,
        'PS-66 漂移：_preparePrompt 抽离形态消失——input hook 三元门控定位失败，复审 PS-66',
      ).not.toBe('')
      expect(
        prepareWin.includes('this.isStreaming ? options?.streamingBehavior : undefined'),
        'PS-66 漂移：input hook 的 streamingBehavior 传参不再按 isStreaming 三元调制（非流式可能传入真值）——复审 PS-66',
      ).toBe(true)
      // 1.8.0：窗口内 streamingBehavior 仅此一处读取（没有旁路消费）
      expect(
        prepareWin.split('streamingBehavior').length - 1,
        'PS-66 漂移：_preparePrompt 出现额外 streamingBehavior 读取点（旁路消费？）——复审 PS-66',
      ).toBe(1)

      const streamingBlockIdx = win.indexOf('if (this.isStreaming) {')
      expect(
        streamingBlockIdx,
        'PS-66 漂移：prompt() 的 isStreaming 分流块消失——throw/steer/followUp 通道整体改形，复审 PS-66',
      ).toBeGreaterThanOrEqual(0)

      // 1.8.0：`_preparePrompt` / `_queuePrompt` 从 prompt() 体内抽成方法（非流式落点从
      // 「flush pending」变成「_startRun 起轮」）——逐段按新落点验证同样的门控语义：
      // ① 缺参 throw + followUp/steer 分流在 _queuePrompt，且只在 prompt() 的
      //    `if (this.isStreaming)` 分支内调用（非流式不可能到该函数）；
      // ② input hook 三元传参在 _preparePrompt（上一条断言）。
      const queuePromptWin = methodWindow(SESSION_SRC_m2, 'async _queuePrompt(text, images, options) {')
      expect(
        queuePromptWin,
        'PS-66 漂移：_queuePrompt 抽离形态消失——流式排队门控定位失败，复审 PS-66',
      ).not.toBe('')
      expect(
        queuePromptWin.includes('if (!options?.streamingBehavior) {'),
        'PS-66 漂移：流式缺参 throw 分支改形（PS-23 同锚）——复审 PS-66',
      ).toBe(true)
      expect(
        queuePromptWin.includes('options.streamingBehavior === "followUp"'),
        'PS-66 漂移：followUp/steer 分流判定改形——复审 PS-66',
      ).toBe(true)
      expect(
        win.slice(streamingBlockIdx).includes('await this._queuePrompt('),
        'PS-66 漂移：_queuePrompt 不再由 prompt() 的 isStreaming 分支调用——流式门控失效，复审 PS-66',
      ).toBe(true)

      // 1.8.0 结构性变化：preflight 拆成 _preparePrompt / _queuePrompt 后，prompt() 体本身已无
      // streamingBehavior 字面量，两处消费点全在 helper 内（上两条已锁）：input hook 三元在
      // _preparePrompt（非流式恒传 undefined），推队消费在 _queuePrompt（只由 isStreaming 分支调用）。
      // 「非流式零读取」仍成立，转锁两个新形态：
      // ① prompt() 主路径零 streamingBehavior 字面量（消费不能再回到非流式主路径上）；
      // ② 非流式终点（_startRun 起轮）存在且位于 streaming 门控块之后。
      expect(
        win.includes('streamingBehavior'),
        'PS-66 漂移：prompt() 主路径重新直接读取 streamingBehavior（非流式路径上的新消费点？）——direct lane 恒带该参数提交将改变行为，session-delivery-registry lane 判定前提失效，复审 PS-66',
      ).toBe(false)
      expect(
        win.indexOf('await this._startRun('),
        'PS-66 漂移：非流式路径终点（起轮调用）定位失败——非流式路径范围不可判定，复核 PS-66',
      ).toBeGreaterThan(streamingBlockIdx)
    })

    it('sendUserMessage 直透 deliverAs → streamingBehavior（extension 通道同语义）', () => {
      const win = methodWindow(SESSION_SRC_m2, 'async sendUserMessage(content, options) {')
      expect(win, 'PS-66 漂移：sendUserMessage 消失/改名——复核 PS-66 锚 dist/core/agent-session.js:1812').not.toBe('')
      expect(
        win.includes('streamingBehavior: options?.deliverAs,'),
        'PS-66 漂移：deliverAs 不再直透 streamingBehavior（改名/加变换？）——extension 通道投递语义变化，复审 PS-66',
      ).toBe(true)
      expect(
        win.includes('await this.prompt('),
        'PS-66 漂移：sendUserMessage 不再经 prompt()（另起投递通路？）——非流式忽略语义的覆盖范围变化，复审 PS-66',
      ).toBe(true)
    })
  },
)
});

// ======================================================================
// ← src/infra/pi/__tests__/pi-semantics-rpc-surface.test.ts
// ======================================================================

const CODING_AGENT_DIST = locatePiDist('pi-coding-agent', 'config.js')

const PI_AI_DIST = locatePiDist('pi-ai', 'models.js')

const SKIP_REASON_m2_d1 = CODING_AGENT_DIST
  ? ''
  : 'node_modules/@earendil-works/pi-coding-agent/dist 不可达（cwd 上溯 6 级未命中）'


/** 提取 rpc-mode.js 里某 case 分支的窗口文本（到下一个 case 声明或文件尾）。 */
function caseWindow_m2(rpcModeText: string, caseLabel: string): string {
  const start = rpcModeText.indexOf(`case "${caseLabel}":`)
  if (start === -1) return ''
  const rest = rpcModeText.slice(start)
  const next = /\n\s+case "/.exec(rest.slice(10))
  return next ? rest.slice(0, 10 + next.index) : rest
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('pi-semantics-rpc-surface', () => {
if (!CODING_AGENT_DIST) console.warn(`[pi-semantics] skip：${SKIP_REASON}`)
describe.skipIf(!CODING_AGENT_DIST)(
  `PS-03 探针：set_thinking_level 响应无 data（静态断言响应构造${SKIP_REASON ? `｜skip：${SKIP_REASON}` : ''}）`,
  () => {
    const rpcMode = readFileSync(join(CODING_AGENT_DIST as string, 'modes', 'rpc', 'rpc-mode.js'), 'utf-8')

    it('case 分支存在且调用 session.setThinkingLevel(command.level)', () => {
      const win = caseWindow(rpcMode, 'set_thinking_level')
      expect(win, 'PS-03 漂移：set_thinking_level case 分支消失——RPC 面改形，复核 PS-03 锚点').not.toBe('')
      expect(
        win.includes('session.setThinkingLevel(command.level)'),
        'PS-03 漂移：set_thinking_level 不再透传 command.level 给 session——复核 PS-03',
      ).toBe(true)
    })

    it('响应构造 = success(id, "set_thinking_level") 无第三参（无 data）', () => {
      const win = caseWindow(rpcMode, 'set_thinking_level')
      expect(
        /return success\(id,\s*"set_thinking_level"\);/.test(win),
        'PS-03 漂移：set_thinking_level 响应不再是无 data 形态（上游补了生效值？）——若 pi 已回传生效值，' +
          'runtime 的 set→get_state 补读链可简化，先复核 PS-03 锚点再动 session-service.ts',
      ).toBe(true)
      expect(
        !/success\(id,\s*"set_thinking_level",/.test(win),
        'PS-03 漂移：set_thinking_level 响应出现了 data 参数——语义侧变化，复核 PS-03 与 runtime 回执链',
      ).toBe(true)
    })
  },
)
describe.skipIf(!CODING_AGENT_DIST)(
  `PS-10 探针：get_available_models 全属性 / get_state 无 models 清单（静态断言${SKIP_REASON ? `｜skip：${SKIP_REASON}` : ''}）`,
  () => {
    const rpcMode = readFileSync(join(CODING_AGENT_DIST as string, 'modes', 'rpc', 'rpc-mode.js'), 'utf-8')

    it('get_available_models 返回 { models }（getAvailableSnapshot 全量）', () => {
      const win = caseWindow(rpcMode, 'get_available_models')
      expect(
        win.includes('getAvailableSnapshot()') && /return success\(id,\s*"get_available_models",\s*\{ models \}\);/.test(win),
        'PS-10 漂移：get_available_models 不再返回 { models } 全量快照——U5 对账入口改形，复核 PS-10 锚点',
      ).toBe(true)
    })

    it('get_state 快照不含 models 清单（model 字段仅当前模型）', () => {
      const win = caseWindow_m2(rpcMode, 'get_state')
      expect(win, 'PS-10 漂移：get_state case 分支消失——复核 PS-10 锚点').not.toBe('')
      expect(
        !/\bmodels\b/.test(win),
        'PS-10 漂移：get_state 快照出现了 models 集合——状态侧与清单侧合并？复核 PS-10 与标量状态拉取链',
      ).toBe(true)
    })
  },
)
describe.skipIf(!PI_AI_DIST)(
  `PS-10 探针：pi-ai Model 类型声明含 reasoning/thinkingLevelMap（静态断言${!PI_AI_DIST ? '｜skip：node_modules/@earendil-works/pi-ai/dist 不可达' : ''}）`,
  () => {
    it('types.d.ts 的 Model 接口声明 reasoning: boolean 与 thinkingLevelMap?: ThinkingLevelMap', () => {
      const types = readFileSync(join(PI_AI_DIST as string, 'types.d.ts'), 'utf-8')
      expect(
        /reasoning:\s*boolean;/.test(types),
        'PS-10 漂移：pi-ai Model 不再声明 reasoning: boolean——能力字段改形，复核 PS-10 锚点 dist/types.d.ts',
      ).toBe(true)
      expect(
        /thinkingLevelMap\?:\s*ThinkingLevelMap;/.test(types),
        'PS-10 漂移：pi-ai Model 不再声明 thinkingLevelMap——档位映射字段改形，复核 PS-10',
      ).toBe(true)
    })
  },
)
});

// ======================================================================
// ← src/infra/pi/__tests__/pi-semantics-select-long-pending.test.ts
// ======================================================================

const RPC_DIST = locatePiDist('pi-coding-agent', 'config.js')

const SKIP_REASON_m2_d2 = RPC_DIST
  ? ''
  : 'node_modules/@earendil-works/pi-coding-agent/dist 不可达（cwd 上溯 6 级未命中）'

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('pi-semantics-select-long-pending', () => {
if (!RPC_DIST) console.warn(`[pi-semantics] skip：${SKIP_REASON}`)
describe.skipIf(!RPC_DIST)(
  `PS-59 探针：select 无 timeout 恒长挂（${SKIP_REASON ? `skip：${SKIP_REASON_m2_d2}` : ''}）`,
  () => {
    const rpcModeRaw = readFileSync(join(RPC_DIST as string, 'modes', 'rpc', 'rpc-mode.js'), 'utf-8')
    const rpcMode = stripToCode(rpcModeRaw)
    const dialogFn = extractFunctionBody(rpcMode, 'function createDialogPromise(')

    it('装置：createDialogPromise 函数体提取成功（0 = 形态漂移，禁静默放行）', () => {
      expect(
        dialogFn,
        'PS-59 装置漂移：rpc-mode.js 未提取到 createDialogPromise 函数体——函数改名/改形，' +
          '恢复动作：复核 rpc-mode.js dialog 助手形态后更新本探针定位器',
      ).not.toBeNull()
    })

    it('语义①：体内 setTimeout 仅出现在 opts?.timeout 门内（timeout 缺省恒不设超时）', () => {
      const fn = dialogFn as string
      const setTimeoutCount = fn.split('setTimeout(').length - 1
      expect(
        setTimeoutCount,
        'PS-59 漂移：createDialogPromise 体内 setTimeout 出现次数 ≠ 1——超时机制改形（多处定时器/' +
          '移出条件门），「无 timeout 恒长挂」须重审。恢复动作：复核体内超时逻辑后更新本探针',
      ).toBe(1)
      const gateIdx = fn.indexOf('if (opts?.timeout)')
      const timerIdx = fn.indexOf('setTimeout(')
      expect(
        gateIdx !== -1 && timerIdx > gateIdx,
        'PS-59 漂移：setTimeout 不再位于 if (opts?.timeout) 条件门内（缺省值/无条件超时），' +
          'watch 长挂 select 会被 pi 侧定时打断——ADR-0087 晚 respond 语义须重审。' +
          '恢复动作：复核门结构后更新本探针与 PS-59',
      ).toBe(true)
    })

    it('语义②：select 定义直传 opts?.timeout，无注入默认超时值', () => {
      const selectDef = rpcModeRaw
        .split('\n')
        .find((l) => l.includes('method: "select"'))
      expect(
        selectDef,
        'PS-59 装置漂移：rpc-mode.js 未找到 select 方法定义行（method: "select"）——' +
          'dialog 方法表改形，复核后更新本探针定位器',
      ).toBeDefined()
      expect(
        selectDef?.includes('timeout: opts?.timeout'),
        'PS-59 漂移：select 定义的 timeout 不再直传 opts?.timeout（注入了默认超时/忽略调用方值），' +
          'watch 长挂前提定位失败。恢复动作：复核 select 定义行后更新本探针',
      ).toBe(true)
    })

    it('语义③：promise 完成入口 = 应答到达路径（pendingExtensionRequests 按 id resolve）', () => {
      expect(
        rpcMode.includes('pendingExtensionRequests.get(response.id)'),
        'PS-59 漂移：extension_ui_response 应答路径的 pendingExtensionRequests.get(response.id) ' +
          '形态消失——长挂 promise 的完成机制改形，晚 respond 兑现语义须重审（应答路径效应面由 ' +
          'PS-45 探针详断，本条只锚完成入口存在性）。恢复动作：复核应答分派段后更新本探针',
      ).toBe(true)
    })
  },
)
});

// ======================================================================
// ← src/infra/pi/__tests__/pi-semantics-select-no-turn.test.ts
// ======================================================================

const RPC_DIST_m2 = locatePiDist('pi-coding-agent', 'config.js')

const SKIP_REASON_m2_d3 = RPC_DIST_m2
  ? ''
  : 'node_modules/@earendil-works/pi-coding-agent/dist 不可达（cwd 上溯 6 级未命中）'


/** 回灌对话 / 开 turn 效应词表——应答路径可达效应集上必须全部缺席（语义缺席断言）。 */
const FORBIDDEN_EFFECTS: Array<{ pattern: RegExp; what: string }> = [
  {
    pattern:
      /\b(?:prompt|sendMessage|sendUserMessage|steer|followUp|appendMessage|appendEntry|appendCustomEntry|appendCompaction)\s*\(/,
    what: '对话写入/续轮 API（回灌）',
  },
  {
    pattern: /\b(?:runAgentPrompt|triggerTurn|streamAssistantResponse|startAgentLoop|runAgentLoopContinue)\s*\(/,
    what: 'agent 轮次启动（开 turn）',
  },
  { pattern: /\bhandleCommand\s*\(/, what: '命令分派 handleCommand（应答路径不得进入）' },
  {
    pattern: /["'`](?:message_start|message_end|turn_start|turn_end|agent_start|agent_end|entry_appended)["'`]/,
    what: 'message/turn 事件串构造',
  },
  { pattern: /\boutput\s*\(/, what: 'stdout 帧输出 output()' },
]


/** 跳过从 start 开始的字符串字面量，返回闭引号后下标。 */
function skipString(src: string, start: number): number {
  const q = src[start]
  let i = start + 1
  while (i < src.length) {
    if (src[i] === '\\') {
      i += 2
      continue
    }
    if (src[i] === q) return i + 1
    i++
  }
  return i
}


/** 前进一个代码字符：src[i] 是字符串字面量开引号则跳过整个字面量，否则走 1 字符。 */
function advancePastStrings(src: string, i: number): number {
  const c = src[i]
  return c === "'" || c === '"' || c === '`' ? skipString(src, i) : i + 1
}


/** 从 start（指向 '{'）做括号配对，返回块文本（含首尾花括号）与封口后下标。 */
function matchBrace(src: string, start: number): { text: string; end: number } | null {
  let depth = 0
  let i = start
  const n = src.length
  while (i < n) {
    const c = src[i]
    if (c === '{') depth++
    else if (c === '}') {
      depth--
      if (depth === 0) return { text: src.slice(start, i + 1), end: i + 1 }
    }
    i = advancePastStrings(src, i)
  }
  return null
}


/**
 * 从 from 起定位块开括号并配对提取。开括号前遇到 ';' 或 '}' = 该匹配位于谓词/表达式上下文
 * （如抽成 `return t.type === "…"` 的辅助判定函数），非分派块——返回 null 交上层换候选或按漂移报错，
 * 绝不误提后续无关函数体。
 */
function extractBlock(src: string, from: number): { text: string; end: number } | null {
  let i = from
  const n = src.length
  while (i < n) {
    const c = src[i]
    if (c === ';' || c === '}') return null
    if (c === '{') return matchBrace(src, i)
    i = advancePastStrings(src, i)
  }
  return null
}


/** 定位 extension_ui_response 应答分派：if 比较位（块提取）或 case 位（窗口提取）。 */
function locateDispatch(
  src: string,
): { body: string; end: number; form: 'if' | 'case' } | null {
  const eqRe = /(?:"extension_ui_response"\s*===)|(?:===\s*"extension_ui_response")/g
  for (const m of src.matchAll(eqRe)) {
    const got = extractBlock(src, (m.index ?? 0) + m[0].length)
    if (got) return { body: got.text, end: got.end, form: 'if' }
  }
  const caseHit = /case\s+"extension_ui_response"\s*:/.exec(src)
  if (caseHit) {
    const bodyStart = caseHit.index + caseHit[0].length
    const rest = src.slice(bodyStart)
    const stop = /\n\s*(?:case\s|default\s*:)/.exec(rest)
    const body = stop ? rest.slice(0, stop.index) : rest.slice(0, 2000)
    return { body, end: bodyStart + body.length, form: 'case' }
  }
  return null
}


/** 提取全部应答回调体：{ resolve: (r) => {…} } 箭头形态 + { resolve(r) {…} } 方法简写形态。 */
function extractResolveBodies(src: string): string[] {
  const bodies: string[] = []
  const patterns = [
    /resolve\s*:\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=>\s*\{/g,
    /\bresolve\s*\([^)]*\)\s*\{/g,
  ]
  for (const re of patterns) {
    for (const m of src.matchAll(re)) {
      const braceIdx = (m.index ?? 0) + m[0].length - 1
      if (src[braceIdx] !== '{') continue
      const got = matchBrace(src, braceIdx)
      if (got) bodies.push(got.text)
    }
  }
  return bodies
}


/** 索引模块内（含嵌套）具名函数/箭头定义：name → 函数体，供调用展开用。 */
function indexLocalDefs(src: string): Map<string, string> {
  const defs = new Map<string, string>()
  const patterns: RegExp[] = [
    /(?:^|\n)[^\S\n]*(?:async[^\S\n]+)?function[^\S\n]+([A-Za-z_$][\w$]*)[^\S\n]*\([^)]*\)[^\S\n]*\{/g,
    /(?:^|\n)[^\S\n]*(?:const|let)[^\S\n]+([A-Za-z_$][\w$]*)[^\S\n]*=[^\S\n]*(?:async[^\S\n]+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)[^\S\n]*(?::[^=\n]+)?=>[^\S\n]*\{/g,
    /(?:^|\n)[^\S\n]*(?:const|let)[^\S\n]+([A-Za-z_$][\w$]*)[^\S\n]*=[^\S\n]*(?:async[^\S\n]+)?function\b[\w$]*[^\S\n]*\([^)]*\)[^\S\n]*\{/g,
  ]
  for (const re of patterns) {
    for (const m of src.matchAll(re)) {
      const name = m[1]
      if (defs.has(name)) continue
      const braceIdx = (m.index ?? 0) + m[0].length - 1
      if (src[braceIdx] !== '{') continue
      const got = matchBrace(src, braceIdx)
      if (got) defs.set(name, got.text)
    }
  }
  return defs
}


/** 裸调用名（排除属性调用 .foo(）——只展开命中的模块内定义，标识符改名时调用与定义同步改，不受影响。 */
const CALL_RE = /(^|[^\w$.])([A-Za-z_$][\w$]*)[^\S\n]*\(/g


/** 从种子文本出发 fixpoint 展开模块内被调函数体（≤6 轮，used 集防环）。 */
function expandScope(seed: string[], defs: Map<string, string>): string[] {
  const scope = [...seed]
  const used = new Set<string>()
  for (let round = 0; round < 6; round++) {
    let grew = false
    for (const text of [...scope]) {
      for (const m of text.matchAll(CALL_RE)) {
        const body = defs.get(m[2])
        if (body !== undefined && !used.has(m[2])) {
          used.add(m[2])
          scope.push(body)
          grew = true
        }
      }
    }
    if (!grew) break
  }
  return scope
}


/** 控制流语义：文本（if 形态为剥壳后的块内语句 / case 形态为 case 体）以终止语句收尾。 */
function endsWithExit(text: string): boolean {
  return /(?:^|[;}\n])[^\S\n]*(?:return|throw|continue|break)\b[^;]*;[^\S\n]*$/.test(text.trim())
}


interface Analysis {  // oe-exempt:20261027:test:
  found: boolean
  scope: string[]
  joined: string
  exitOk: boolean
  callbacks: string[]
  violations: string[]
}


function analyze(srcRaw: string): Analysis {
  const src = stripComments(srcRaw)
  const dispatch = locateDispatch(src)
  if (!dispatch) {
    return { found: false, scope: [], joined: '', exitOk: false, callbacks: [], violations: [] }
  }
  const callbacks = extractResolveBodies(src)
  const defs = indexLocalDefs(src)
  const scope = expandScope([dispatch.body, ...callbacks], defs)
  const joined = scope.join('\n')
  const inner = dispatch.form === 'if' ? dispatch.body.slice(1, -1) : dispatch.body
  const elseAfter =
    dispatch.form === 'if' && /^\s*else\b/.test(src.slice(dispatch.end).slice(0, 64))
  const exitOk = endsWithExit(inner) || elseAfter
  const violations: string[] = []
  for (const { pattern, what } of FORBIDDEN_EFFECTS) {
    for (const text of scope) {
      const hit = pattern.exec(text)
      if (hit) violations.push(`${what} ←「${hit[0]}」`)
    }
  }
  return { found: true, scope, joined, exitOk, callbacks, violations }
}


const FOUND_HINT = '分派块未定位——先按「定位装置」用例的恢复动作处理'

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('pi-semantics-select-no-turn', () => {
if (!RPC_DIST) console.warn(`[pi-semantics] skip：${SKIP_REASON_m2}`)
describe.skipIf(!RPC_DIST)(
  `PS-45 探针：extension_ui_response 只 resolve 不回灌/不开 turn（应答可达效应集缺席断言${SKIP_REASON_m2 ? `｜skip：${SKIP_REASON}` : ''}）`,
  () => {
    const rpcMode = readFileSync(join(RPC_DIST as string, 'modes', 'rpc', 'rpc-mode.js'), 'utf-8')
    const analysis = analyze(rpcMode)

    it('定位装置：extension_ui_response 应答分派块提取成功（比较位或 case 位）', () => {
      expect(
        analysis.found,
        'PS-45 漂移：rpc-mode.js 未能定位 extension_ui_response 分派块——协议串改名 / 抽成谓词函数 / 移入常量比较等形态演化。' +
          '恢复动作：先核对 taiji packages/runtime/src/infra/pi/rpc-client.ts 发送的 type 串与实装是否仍一致' +
          '（不一致 = wire 契约漂移，runtime 同步改并重审本条 claim）；语义未变则按新形态更新本探针定位器',
      ).toBe(true)
    })

    it('语义①：应答路径可达面对扩展持有 Promise 执行 resolve（唯一入口效应）', () => {
      expect(analysis.found, FOUND_HINT).toBe(true)
      expect(
        /\.resolve\s*\(/.test(analysis.joined),
        'PS-45 漂移：应答路径可达效应集内无 .resolve( 调用——resolve 被移出可达面（超出调用展开深度/改走别的完成机制）' +
          '或应答机制改形。恢复动作：复核 rpc-mode.js 应答段与本探针 expandScope 展开装置',
      ).toBe(true)
    })

    it('语义②：应答路径在命令分派前终止（块尾 return/throw/continue/break 或紧邻 else）', () => {
      expect(analysis.found, FOUND_HINT).toBe(true)
      expect(
        analysis.exitOk,
        'PS-45 漂移：应答分派块既无终止语句也不邻接 else——应答路径可能落入后续命令分派/消息路径（真漂移），' +
          '或控制形态出现第三种演化（形态演化）。恢复动作：复核 rpc-mode.js 应答段语义，确认语义后更新本探针',
      ).toBe(true)
    })

    it('语义③：可达效应集零回灌/开 turn（对话写入·轮次启动·命令分派·事件串·output 全缺席）', () => {
      expect(analysis.found, FOUND_HINT).toBe(true)
      expect(
        analysis.violations,
        `PS-45 漂移：应答路径可达面出现对话效应——pi select 应答不再「只 resolve」，前提 1 失效，` +
          `ADR-0072 分型与 expectTurn 全链须重审。命中：${analysis.violations.join('；')}`,
      ).toEqual([])
    })

    it('装置：resolve 应答回调体提取非空（0 = 提取形态漂移，禁静默放行）', () => {
      expect(
        analysis.callbacks.length,
        'rpc-mode.js 内未提取到任何 resolve 应答回调体——提取器与实装形态失配（回调改形），' +
          '语义③ 的回调体此刻空转。恢复动作：复核并更新 extractResolveBodies 的两个提取正则',
      ).toBeGreaterThanOrEqual(1)
    })
  },
)
});

// ======================================================================
// ← src/infra/pi/__tests__/pi-semantics-session-entries.test.ts
// ======================================================================

const PI_DIST_m2_m2 = locatePiCodingAgentDist()

const SKIP_REASON_m2_m5 = PI_DIST_m2_m2
  ? ''
  : 'node_modules/@earendil-works/pi-coding-agent/dist 不可达（cwd 上溯 6 级未命中）'


/** 行为级断言用：动态 import session-manager.js（纯映射函数 + SessionManager 类，依赖 fs/crypto/pi-ai 均可解析）。 */
type SessionManagerModule = {
  sessionEntryToContextMessages?: (entry: Record<string, unknown>) => unknown[]
  SessionManager?: { prototype: object }
}

const sessionManager: SessionManagerModule | null = await (async () => {
  if (!PI_DIST_m2_m2) return null
  try {
    return (await import(pathToFileURL(join(PI_DIST_m2_m2, 'core', 'session-manager.js')).href)) as SessionManagerModule
  } catch {
    return null
  }
})()


/** 提取函数窗口（到下一个 export function / 函数声明 / 文件尾）。 */
function functionWindow(text: string, header: string): string {
  const start = text.indexOf(header)
  if (start === -1) return ''
  const rest = text.slice(start + header.length)
  const next = /\n(?:export )?function /.exec(rest)
  return next ? rest.slice(0, next.index) : rest.slice(0, 3000)
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('pi-semantics-session-entries', () => {
if (!PI_DIST_m2_m2) console.warn(`[pi-semantics] skip：${SKIP_REASON}`)
describe.skipIf(!PI_DIST_m2_m2)(
  `PS-09 探针：sessionEntryToContextMessages 派生视图白名单（代码形态断言${SKIP_REASON ? `｜skip：${SKIP_REASON_m2_m5}` : ''}）`,
  () => {
    const src = readFileSync(join(PI_DIST_m2_m2 as string, 'core', 'session-manager.js'), 'utf-8')

    it('白名单分支：message / custom_message / branch_summary / compaction，兜底 return []', () => {
      const win = functionWindow(src, 'export function sessionEntryToContextMessages(entry)')
      expect(win, 'PS-09 漂移：sessionEntryToContextMessages 函数消失/改名——entry→上下文映射改形，复核 PS-09 锚点').not.toBe('')
      for (const t of ['message', 'custom_message', 'branch_summary', 'compaction']) {
        expect(
          win.includes(`entry.type === "${t}"`),
          `PS-09 漂移：白名单分支 "${t}" 消失——派生视图变化，复核 PS-09（live ≡ reload 等价性依据）`,
        ).toBe(true)
      }
      expect(win.includes('return []'), 'PS-09 漂移：兜底 return [] 消失——未知类型将进上下文？复核 PS-09').toBe(true)
    })

    it('无 plain custom 分支（type=custom 不被特判）', () => {
      const win = functionWindow(src, 'export function sessionEntryToContextMessages(entry)')
      expect(
        !/entry\.type === "custom"(?!_message)/.test(win),
        'PS-09 漂移：出现了 plain custom 特判分支——custom entry 开始进上下文，复核 PS-09 与 event-adapter 的 entry 映射',
      ).toBe(true)
    })
  },
)
describe.skipIf(!sessionManager?.sessionEntryToContextMessages)(
  'PS-09 探针：sessionEntryToContextMessages 行为断言（动态 import dist/core/session-manager.js）',
  () => {
    const fn = sessionManager!.sessionEntryToContextMessages!

    it('plain appendEntry 的 type=custom → []（不进 LLM 上下文）', () => {
      expect(fn({ type: 'custom', data: { foo: 1 }, timestamp: 1 })).toEqual([])
    })

    it('type=custom_message → 恰一条 role=custom 消息（customType 透传）', () => {
      const got = fn({ type: 'custom_message', customType: 'probe-type', content: [], display: 'hidden', timestamp: 1 })
      expect(got).toHaveLength(1)
      expect(got[0]).toMatchObject({ role: 'custom', customType: 'probe-type' })
    })
  },
)
describe.skipIf(!PI_DIST_m2_m2)(
  `PS-29 探针：appendCustomEntry 落盘形态静态断言（代码形态${SKIP_REASON ? `｜skip：${SKIP_REASON_m2_m5}` : ''}）`,
  () => {
    const sessionManagerSrc = readFileSync(join(PI_DIST_m2_m2 as string, 'core', 'session-manager.js'), 'utf-8')
    const agentSessionSrc = readFileSync(join(PI_DIST_m2_m2 as string, 'core', 'agent-session.js'), 'utf-8')

    it('appendCustomEntry：entry 字面量固定六字段（customType/data 逐字引用，含 timestamp）', () => {
      const win = methodWindowUntil(sessionManagerSrc, 'appendCustomEntry(customType, data) {', 'appendSessionInfo(')
      expect(
        win,
        'PS-29 漂移：appendCustomEntry 方法消失/改名——custom entry 落盘入口改形，复核 PS-29 锚点',
      ).not.toBe('')
      expect(
        win,
        'PS-29 漂移：entry 字面量不再固定 {type:"custom", customType, data, id, parentId, timestamp}——scanner ④ 分类静默失效，复核 session-manager.js appendCustomEntry 与 PS-29',
      ).toMatch(
        /\{\s*type: "custom",\s*customType,\s*data,\s*id: generateId\(this\.byId\),\s*parentId: this\.leafId,\s*timestamp: new Date\(\)\.toISOString\(\),/,
      )
      expect(
        win.includes('this._appendEntry(entry);'),
        'PS-29 漂移：appendCustomEntry 不再经 _appendEntry 落盘——落盘管线改形，复核 PS-29',
      ).toBe(true)
    })

    it('agent-session：core 绑定 appendEntry(customType, data) 直呼 appendCustomEntry（同参数序零变换）', () => {
      const win = methodWindowUntil(agentSessionSrc, 'appendEntry: (customType, data) => {', 'setSessionName:')
      expect(
        win,
        'PS-29 漂移：core 绑定 appendEntry 消失/改名——extension 落盘入口改形，复核 PS-29 锚点',
      ).not.toBe('')
      expect(
        win.includes('this.sessionManager.appendCustomEntry(customType, data)'),
        'PS-29 漂移：appendEntry 不再直呼 appendCustomEntry(customType, data)（参数序/中间变换改形）——custom entry 形态漂移，复核 agent-session.js _bindExtensionCore',
      ).toBe(true)
    })
  },
)
describe.skipIf(!sessionManager?.SessionManager)(
  'PS-29 探针：appendCustomEntry 行为断言（动态 import 实装 dist，原型桩零 fs 写）',
  () => {
    /** 原型桩宿主形状（只暴露 appendCustomEntry 依赖的成员；_appendEntry 被覆写为捕获器）。 */
    type AppendCustomEntryHost = {
      byId: Set<string>
      leafId: string
      _appendEntry: (entry: Record<string, unknown>) => void
      appendCustomEntry: (customType: string, data: unknown) => string
    }

    const Cls = sessionManager!.SessionManager!

    function makeHost(): { host: AppendCustomEntryHost; captured: Array<Record<string, unknown>> } {
      const host = Object.create(Cls.prototype) as AppendCustomEntryHost
      host.byId = new Set()
      host.leafId = 'leaf-0'
      const captured: Array<Record<string, unknown>> = []
      // 覆写落盘钩子：捕获 entry 即返回，不触 fileEntries/_persist（零 fs 写）
      host._appendEntry = (entry) => {
        captured.push(entry)
      }
      return { host, captured }
    }

    it('rename-session custom entry 落盘形态：六字段齐全、data 同引用、timestamp 为可解析 ISO 串', () => {
      const { host, captured } = makeHost()
      const data = { model: 'xiaomi-token-plan-cn/mimo-v2.6-flash', usage: { input: 10, output: 5 } }
      host.appendCustomEntry('rename-session', data)

      expect(captured).toHaveLength(1)
      const entry = captured[0]
      expect(entry.type).toBe('custom')
      expect(entry.customType).toBe('rename-session')
      // 同一引用 = 逐字透传（克隆/重建对象会 here 红）
      expect(entry.data).toBe(data)
      expect((entry.data as Record<string, unknown>).model).toBe('xiaomi-token-plan-cn/mimo-v2.6-flash')
      expect((entry.data as Record<string, unknown>).usage).toEqual({ input: 10, output: 5 })
      expect(typeof entry.id).toBe('string')
      expect((entry.id as string).length).toBeGreaterThan(0)
      expect(entry.parentId).toBe('leaf-0')
      expect(typeof entry.timestamp).toBe('string')
      // timestamp 可被 Date 解析（scanner ④ toLocalDate 依赖此性质）
      expect(Number.isNaN(new Date(entry.timestamp as string).getTime())).toBe(false)
    })
  },
)
});

// ======================================================================
// ← src/infra/pi/__tests__/pi-semantics-session-replay.test.ts
// ======================================================================

const PI_DIST_m2_m2_d1 = locatePiCodingAgentDist()

const SKIP_REASON_m2_m5_d1 = PI_DIST_m2_m2_d1
  ? ''
  : 'node_modules/@earendil-works/pi-coding-agent/dist 不可达（cwd 上溯 6 级未命中）'


const SM_SRC = PI_DIST_m2_m2_d1 ? readFileSync(join(PI_DIST_m2_m2_d1, 'core', 'session-manager.js'), 'utf-8') : ''

const SESSION_SRC_m2_m2 = PI_DIST_m2_m2_d1 ? readFileSync(join(PI_DIST_m2_m2_d1, 'core', 'agent-session.js'), 'utf-8') : ''


/** 模块级函数窗口：header 起到下一个列 0 闭括（`\n}`）止；找不到下界截 3000 字符兜底。 */
function moduleFnWindow(text: string, header: string): string {
  const start = text.indexOf(header)
  if (start === -1) return ''
  const end = text.indexOf('\n}', start + header.length)
  return end === -1 ? text.slice(start, start + 3000) : text.slice(start, end)
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('pi-semantics-session-replay', () => {
if (!PI_DIST_m2_m2_d1) console.warn(`[pi-semantics] skip：${SKIP_REASON}`)
describe.skipIf(!PI_DIST_m2_m2_d1)(
  `PS-60 探针：树重放规则——加载后 leafId = 文件尾非 header entry（${SKIP_REASON ? `skip：${SKIP_REASON_m2_m5_d1}` : ''}）`,
  () => {
    it('_buildIndex：文件序循环遍历 this.fileEntries，跳过 session header 后逐条赋 leafId（终值 = 最后一条非 header entry）', () => {
      const win = methodWindow(SM_SRC, '_buildIndex() {')
      expect(win, 'PS-60 漂移：_buildIndex 方法消失/改名——重放建索引改形，复核 PS-60').not.toBe('')
      const loopIdx = win.indexOf('for (const entry of this.fileEntries)')
      expect(
        loopIdx,
        'PS-60 漂移：_buildIndex 不再按文件序遍历 fileEntries——重放准则变化（按持久化指针？），复核 PS-60（撤回复活风险）',
      ).toBeGreaterThanOrEqual(0)
      const headerSkipIdx = win.indexOf('if (entry.type === "session")')
      expect(
        headerSkipIdx,
        'PS-60 漂移：header 跳过判定消失——header 会被当作叶子/树节点，复核 PS-60',
      ).toBeGreaterThan(loopIdx)
      const assignIdx = win.indexOf('this.leafId = entry.id')
      expect(
        assignIdx,
        'PS-60 漂移：循环内 leafId 赋值形态消失——叶子不再是「文件序最后一条」，复核 PS-60',
      ).toBeGreaterThan(headerSkipIdx)
    })

    it('_setSessionFile（resume/branching 加载路径）：loadEntriesFromFile 装载文件后经共享 _loadEntries 调 _buildIndex', () => {
      const win = methodWindow(SM_SRC, '_setSessionFile(sessionFile, preloadedFileEntries) {')
      expect(win, 'PS-60 漂移：_setSessionFile 方法消失/改签名——加载路径改形，复核 PS-60').not.toBe('')
      const loadIdx = win.indexOf('loadEntriesFromFile(this.sessionFile)')
      expect(
        loadIdx,
        'PS-60 漂移：加载路径不再经 loadEntriesFromFile 读全文件——复核 PS-60（文件路径裁剪喂数前提）',
      ).toBeGreaterThanOrEqual(0)
      // pi 1.0.0 起「装载 + 建索引」抽成共享 _loadEntries（构造器 preloaded 分支与本路径共用），
      // _buildIndex 移入其中尾部——链式两跳断言：_setSessionFile → _loadEntries → _buildIndex
      const loadEntriesIdx = win.indexOf('this._loadEntries(entries)')
      expect(
        loadEntriesIdx,
        'PS-60 漂移：加载路径不再经共享 _loadEntries 装载——装载链改形，复核 PS-60',
      ).toBeGreaterThan(loadIdx)
      const loadWin = methodWindow(SM_SRC, '_loadEntries(entries, options) {')
      expect(
        loadWin.includes('this._buildIndex()'),
        'PS-60 漂移：_loadEntries 末尾不再调 _buildIndex——重放不发生或换了准则，复核 PS-60',
      ).toBe(true)
    })

    it('buildSessionPath：从叶子沿 parentId 回溯到根；leaf 缺失兜底 = entries 末条', () => {
      const win = moduleFnWindow(SM_SRC, 'function buildSessionPath(entries, leafId, byId)')
      expect(win, 'PS-60 漂移：buildSessionPath 函数消失/改签名——活跃路径构造改形，复核 PS-60').not.toBe('')
      expect(
        win.includes('leaf ??= entries[entries.length - 1]'),
        'PS-60 漂移：leaf 缺失兜底不再是数组末条——兜底语义变化，复核 PS-60',
      ).toBe(true)
      expect(
        win.includes('current.parentId ? index.get(current.parentId) : undefined'),
        'PS-60 漂移：parentId 回溯形态消失——路径构造不再沿父链，复核 PS-60',
      ).toBe(true)
    })
  },
)
describe.skipIf(!PI_DIST_m2_m2_d1)(
  `PS-60 探针：撤回持久化链——追加恒推进叶子 + navigateTree 两步形态（${SKIP_REASON ? `skip：${SKIP_REASON_m2_m5_d1}` : ''}）`,
  () => {
    it('_appendEntry：追加即置 leafId = entry.id（运行时不变量：叶子恒 = 文件尾）', () => {
      const win = methodWindow(SM_SRC, '_appendEntry(entry) {')
      expect(win, 'PS-60 漂移：_appendEntry 方法消失/改名——复核 PS-60').not.toBe('')
      expect(
        win.includes('this.fileEntries.push(entry)'),
        'PS-60 漂移：追加不再 push 进 fileEntries（文件尾）——复核 PS-60',
      ).toBe(true)
      expect(
        win.includes('this.leafId = entry.id'),
        'PS-60 漂移：追加不再推进 leafId——叶子≠文件尾，taiji 文件路径裁剪取尾将错叶，复核 PS-60',
      ).toBe(true)
    })

    it('appendLabelChange：LabelEntry 以 parentId = 当前 leaf 落文件尾（撤回锚落尾的前提）', () => {
      const win = methodWindow(SM_SRC, 'appendLabelChange(targetId, label) {')
      expect(win, 'PS-60 漂移：appendLabelChange 方法消失/改签名——复核 PS-60').not.toBe('')
      expect(
        win.includes('parentId: this.leafId'),
        'PS-60 漂移：LabelEntry 不再挂当前 leaf 下——撤回锚不再落活跃路径尾部，重启后回退可能复活，复核 PS-60（ADR-0076）',
      ).toBe(true)
    })

    it('branch：仅移内存指针（this.leafId = branchFromId），窗口内不重写文件', () => {
      const win = methodWindow(SM_SRC, 'branch(branchFromId) {')
      expect(win, 'PS-60 漂移：branch 方法消失/改签名——树内回退形态变化，复核 PS-60').not.toBe('')
      expect(
        win.includes('this.leafId = branchFromId'),
        'PS-60 漂移：branch 不再移动 leafId 指针——回退机制改形，复核 PS-60（ADR-0076）',
      ).toBe(true)
      expect(
        win.includes('_rewriteFile'),
        'PS-60 漂移：branch 开始重写文件——append-only 前提被破坏（被撤内容物理删除？），复核 PS-60 与 ADR-0076 审计保留前提',
      ).toBe(false)
    })

    it('navigateTree（agent-session.js）：无摘要时 branch(newLeafId) 移指针 + label && !summaryText 时 appendLabelChange 落锚', () => {
      const win = methodWindow(SESSION_SRC_m2_m2, 'async navigateTree(targetId, options = {}) {')
      expect(win, 'PS-60 漂移：navigateTree 方法消失/改签名——ADR-0076 撤回机制整体重审（降级路径 P1）').not.toBe('')
      expect(
        win.includes('this.sessionManager.branch(newLeafId)'),
        'PS-60 漂移：navigateTree 不再经 branch 移指针——回退实现改形，复核 PS-60 与 ADR-0076',
      ).toBe(true)
      const guardIdx = win.indexOf('if (label && !summaryText)')
      expect(
        guardIdx,
        'PS-60 漂移：label 落锚的检查形态（label && !summaryText）消失——复核 PS-60',
      ).toBeGreaterThanOrEqual(0)
      expect(
        win.indexOf('this.sessionManager.appendLabelChange(targetId, label)'),
        'PS-60 漂移：navigateTree 不再 appendLabelChange 落锚（或换锚形态）——撤回锚落文件尾前提失效，复核 PS-60（ADR-0076）',
      ).toBeGreaterThan(guardIdx)
    })

    it('sessionEntryToContextMessages：label 类型不在映射分支内（落文件尾的撤回锚不进 LLM 上下文）', () => {
      const win = moduleFnWindow(SM_SRC, 'export function sessionEntryToContextMessages(entry)')
      expect(win, 'PS-60 漂移：sessionEntryToContextMessages 函数消失/改签名——复核 PS-60').not.toBe('')
      for (const t of ['message', 'custom_message', 'branch_summary', 'compaction']) {
        expect(
          win.includes(`entry.type === "${t}"`),
          `PS-60 漂移：映射分支 ${t} 消失——entry 映射词表变化，复核 PS-60`,
        ).toBe(true)
      }
      expect(
        win.includes('entry.type === "label"'),
        'PS-60 漂移：label 类型开始映射为 LLM 消息——撤回锚将进入模型上下文，复核 PS-60 与 ADR-0076',
      ).toBe(false)
      expect(
        win.includes('return [];'),
        'PS-60 漂移：非派生视图类型的 return [] 兜底消失——映射词表改形，复核 PS-60',
      ).toBe(true)
    })
  },
)
});

// ======================================================================
// ← src/infra/pi/__tests__/pi-semantics-signal-exit-codes.test.ts
// ======================================================================

const CODING_AGENT_DIST_m2 = locatePiDist('pi-coding-agent', 'modes/rpc/rpc-mode.js')

const SKIP_REASON_m2_d4 = CODING_AGENT_DIST_m2
  ? ''
  : 'node_modules/@earendil-works/pi-coding-agent/dist 不可达（cwd 上溯 6 级未命中）'

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('pi-semantics-signal-exit-codes', () => {
if (!CODING_AGENT_DIST_m2) console.warn(`[pi-semantics] skip：${SKIP_REASON}`)
describe.skipIf(!CODING_AGENT_DIST_m2)(
  `PS-80 探针：信号→退出码映射（静态断言 shutdown 锚${SKIP_REASON ? `｜skip：${SKIP_REASON_m2_d4}` : ''}）`,
  () => {
    const rpcMode = readFileSync(join(CODING_AGENT_DIST_m2 as string, 'modes', 'rpc', 'rpc-mode.js'), 'utf-8')
    const printMode = readFileSync(join(CODING_AGENT_DIST_m2 as string, 'modes', 'print-mode.js'), 'utf-8')

    it('信号处理器按 SIGHUP=129 / 其余=143 调 shutdown（exit 143 = 外部 SIGTERM 的归因依据）', () => {
      // 1.8.0：映射表达式从 handler 内联调用点提为 per-signal 的 `exitCode` 变量（两处模式文件同形），
      // 退出仍经 shutdown(exitCode, signal) 优雅路径——归因前提（143 = SIGTERM）不变。
      const signalWin = methodWindow(rpcMode, 'const registerSignalHandlers = () => {')
      expect(
        signalWin,
        'PS-80 漂移：rpc-mode 的 registerSignalHandlers 消失/改形——信号→退出码判定面失效，复核 PS-80 锚 dist/modes/rpc/rpc-mode.js',
      ).not.toBe('')
      expect(
        signalWin.includes('const signals = ["SIGTERM", "SIGHUP"]'),
        'PS-80 漂移：rpc-mode 监听的信号集变化（不再是 SIGTERM + SIGHUP）——exit 143 的「外部 SIGTERM」归因前提失效，复核 PS-80',
      ).toBe(true)
      expect(
        signalWin.includes('const exitCode = signal === "SIGHUP" ? 129 : 143'),
        'PS-80 漂移：信号→退出码映射改形（SIGHUP 不再映射 129 / 其余不再映射 143）——signal-forensics 归因失效，复核 PS-80',
      ).toBe(true)
      expect(
        signalWin.includes('void shutdown(exitCode, signal)'),
        'PS-80 漂移：信号处理器不再经 shutdown(exitCode, signal) 优雅退出——退出路径改形，复核 PS-80',
      ).toBe(true)
    })

    it('print-mode 同一映射表（1.8.0 起该映射在主退出路径的实装点）', () => {
      // 1.8.0：print-mode 自带 signal handlers（signals 表 + exitCode 三元 + disposeRuntime 后
      // process.exit(exitCode)），与 rpc-mode 同值同序——SIGHUP=129 / 其余=143 在两个模式文件一致。
      expect(
        printMode.includes('const signals = ["SIGTERM", "SIGHUP"]'),
        'PS-80 漂移：print-mode 信号集变化（不再是 SIGTERM + SIGHUP）——复核 PS-80',
      ).toBe(true)
      expect(
        printMode.includes('const exitCode = signal === "SIGHUP" ? 129 : 143'),
        'PS-80 漂移：print-mode 信号→退出码映射改形——Mode 间退出码不再一致，复核 PS-80',
      ).toBe(true)
      expect(
        printMode.includes('process.exit(exitCode)'),
        'PS-80 漂移：print-mode 不再以映射出的 exitCode 退出——复核 PS-80',
      ).toBe(true)
    })
  },
)
});
}

// ======================================================================
// 合并来源：pi-semantics-bundle-3.test.ts
// ======================================================================
{
// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。


// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。


// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。


// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。


// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。


// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。


// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。

// ======================================================================
// ← src/infra/pi/__tests__/pi-semantics-skill-expansion-static.test.ts
// ======================================================================

/** 定位仓库内相对路径文件（cwd 逐级上溯找 taiji 侧镜像源码）。 */
function locateWorkspaceFile(rel: string): string | null {
  let dir = process.cwd()
  for (let i = 0; i < 6; i++) {
    const candidate = join(dir, rel)
    if (existsSync(candidate)) return candidate
    const parent = join(dir, '..')
    if (parent === dir) break
    dir = parent
  }
  return null
}


const PI_DIST = locatePiCodingAgentDist()

const SKIP_REASON = PI_DIST
  ? ''
  : 'node_modules/@earendil-works/pi-coding-agent/dist 不可达（cwd 上溯 6 级未命中）'


const SESSION_SRC = PI_DIST ? readFileSync(join(PI_DIST, 'core', 'agent-session.js'), 'utf-8') : ''

const FRONTMATTER_SRC = PI_DIST ? readFileSync(join(PI_DIST, 'utils', 'frontmatter.js'), 'utf-8') : ''


const INJECTOR_PATH = locateWorkspaceFile('packages/runtime/src/services/session/skill-injector.ts')

const INJECTOR_SRC = INJECTOR_PATH ? readFileSync(INJECTOR_PATH, 'utf-8') : ''

const FRONTMATTER_MIRROR_PATH = locateWorkspaceFile('packages/runtime/src/utils/pi-frontmatter.ts')

const FRONTMATTER_MIRROR_SRC = FRONTMATTER_MIRROR_PATH ? readFileSync(FRONTMATTER_MIRROR_PATH, 'utf-8') : ''


const count = (text: string, needle: string): number => text.split(needle).length - 1

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('pi-semantics-skill-expansion-static', () => {
if (!PI_DIST) console.warn(`[pi-semantics] skip：${SKIP_REASON}`)
describe.skipIf(!PI_DIST)(
  `PS-27 探针：_expandSkillCommand 展开模板逐字锚（0.84.4 :983-1008${SKIP_REASON ? `｜skip：${SKIP_REASON}` : ''}）`,
  () => {
    it('方法存在 + /skill: 前缀判定 + name/args 解析形态', () => {
      const win = methodWindow(SESSION_SRC, '_expandSkillCommand(text) {')
      expect(win, 'PS-27 漂移：_expandSkillCommand 方法消失/改签名——复核 PS-27 锚点 dist/core/agent-session.js').not.toBe('')
      expect(
        win.includes('if (!text.startsWith("/skill:"))'),
        'PS-27 漂移：/skill: 前缀判定形态消失——命令识别改形，复核 PS-27',
      ).toBe(true)
      expect(
        win.includes('const skillName = spaceIndex === -1 ? text.slice(7) : text.slice(7, spaceIndex);'),
        'PS-27 漂移：skill 名解析形态变化（首空格切分）——复核 PS-27',
      ).toBe(true)
      expect(
        win.includes('const args = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1).trim();'),
        'PS-27 漂移：args 解析形态变化（trim 语义）——复核 PS-27',
      ).toBe(true)
    })

    it('核心锚：skill block 模板字符串逐字（tag 结构 / References 行 / 空行分隔 / 结束标签）', () => {
      const win = methodWindow(SESSION_SRC, '_expandSkillCommand(text) {')
      // dist 源码中模板字符串的换行是字面 `\n` 转义（单行模板），断言用源码文本形态。
      // taiji 注入器 skill-injector.ts 的镜像模板必须与此逐字同构（仅变量名不同）。
      expect(
        win.includes(
          'const skillBlock = `<skill name="${skill.name}" location="${skill.filePath}">\\nReferences are relative to ${skill.baseDir}.\\n\\n${body}\\n</skill>`;',
        ),
        'PS-27 漂移：skill block 模板字符串变化（tag 属性 / References 行 / 分隔空行 / 结束标签任一改形）——taiji 镜像 skill-injector 的展开将与 pi 原生不一致，复核 PS-24/PS-27 与 skill-injector.ts 的镜像模板',
      ).toBe(true)
      expect(
        win.includes('return args ? `${skillBlock}\\n\\n${args}` : skillBlock;'),
        'PS-27 漂移：args 拼接形态变化（block 与 args 间 \\n\\n 分隔）——复核 PS-27',
      ).toBe(true)
    })

    it('body 剥离 + 读取形态：readFileSync utf-8 + stripFrontmatter 双 trim', () => {
      const win = methodWindow(SESSION_SRC, '_expandSkillCommand(text) {')
      expect(
        win.includes('const content = readFileSync(skill.filePath, "utf-8");'),
        'PS-27 漂移：SKILL.md 读取形态变化——复核 PS-27',
      ).toBe(true)
      expect(
        win.includes('const body = stripFrontmatter(content).trim();'),
        'PS-27 漂移：body = stripFrontmatter(content).trim() 双 trim 形态消失——taiji 镜像 stripFrontmatterPi 依赖该语义，复核 PS-27',
      ).toBe(true)
      expect(
        SESSION_SRC.includes('import { stripFrontmatter } from "../utils/frontmatter.js";'),
        'PS-27 漂移：stripFrontmatter 导入源变化（不再从 utils/frontmatter.js 引入？）——复核 PS-27 的 frontmatter 锚点路径',
      ).toBe(true)
    })

    it('skill 查找 + 未命中透传：getSkills 映射按裸名精确匹配', () => {
      const win = methodWindow(SESSION_SRC, '_expandSkillCommand(text) {')
      expect(
        win.includes('this.resourceLoader.getSkills().skills.find((s) => s.name === skillName)'),
        'PS-27 漂移：skill 映射查找形态变化（source/resolver 改形）——复核 PS-27 与 taiji get_commands 映射（PS-24 前缀断言）',
      ).toBe(true)
      expect(
        count(win, 'if (!skill)') === 1 && win.includes('return text;'),
        'PS-27 漂移：未命中 skill 的原样透传分支消失/变多——taiji 失效透传（D8）对齐 pi 该行为，复核 PS-27',
      ).toBe(true)
    })
  },
)
describe.skipIf(!PI_DIST)(
  `PS-27 探针：frontmatter 剥离行为逐字锚（utils/frontmatter.js${SKIP_REASON ? `｜skip：${SKIP_REASON}` : ''}）`,
  () => {
    it('extractFrontmatter 关键行逐字：BOM/换行归一 → 开界 → 闭界搜索 → 切片 trim', () => {
      // taiji 镜像 stripFrontmatterPi（skill-injector.ts）逐字依赖以下行为——任一行改形
      // 都意味着剥离语义漂移，golden diff（PS-24）与 taiji 镜像须同批复核。
      expect(
        FRONTMATTER_SRC.includes(
          'const normalizeNewlines = (value) => value.replace(/\\r\\n/g, "\\n").replace(/\\r/g, "\\n");',
        ),
        'PS-27 漂移：换行归一形态变化（CRLF/CR → LF）——复核 stripFrontmatterPi 镜像',
      ).toBe(true)
      expect(
        FRONTMATTER_SRC.includes('const normalized = normalizeNewlines(stripBom(content));'),
        'PS-27 漂移：BOM 剥除 + 归一的组合顺序变化——复核 stripFrontmatterPi 镜像（stripBomPi）',
      ).toBe(true)
      expect(
        FRONTMATTER_SRC.includes('if (!normalized.startsWith("---")) {'),
        'PS-27 漂移：frontmatter 开界判定形态变化——复核 PS-27',
      ).toBe(true)
      expect(
        FRONTMATTER_SRC.includes('const endIndex = normalized.indexOf("\\n---", 3);'),
        'PS-27 漂移：闭界搜索形态变化（\\n--- 从偏移 3 起 indexOf）——复核 PS-27 与镜像的 FRONTMATTER_DELIM_LEN',
      ).toBe(true)
      expect(
        FRONTMATTER_SRC.includes('if (endIndex === -1) {'),
        'PS-27 漂移：闭界缺失分支（原文返回）消失——复核 PS-27',
      ).toBe(true)
      expect(
        FRONTMATTER_SRC.includes('yamlString: normalized.slice(4, endIndex),'),
        'PS-27 漂移：yaml 提取切片偏移变化（slice(4, endIndex)）——复核 PS-27',
      ).toBe(true)
      expect(
        FRONTMATTER_SRC.includes('body: normalized.slice(endIndex + 4).trim(),'),
        'PS-27 漂移：body 提取切片偏移或 trim 变化（slice(endIndex + 4).trim()）——taiji 镜像 FRONTMATTER_CLOSED_DELIM_LEN = 4 直接承重，复核 PS-27',
      ).toBe(true)
    })

    it('stripFrontmatter 导出形态：parseFrontmatter(content).body（body 直通，无额外变换）', () => {
      expect(
        FRONTMATTER_SRC.includes(
          'export const stripFrontmatter = (content) => parseFrontmatter(content).body;',
        ),
        'PS-27 漂移：stripFrontmatter 不再是 parseFrontmatter().body 直通——展开阶段的剥离语义改形，复核 PS-27 与 taiji 镜像',
      ).toBe(true)
    })
  },
)
describe.skipIf(!PI_DIST || !INJECTOR_SRC)(
  `PS-27 交叉锚：taiji skill-injector 镜像模板与 pi dist 同骨架${!PI_DIST && !INJECTOR_SRC ? '｜skip：dist 与镜像源码均不可达' : !PI_DIST ? `｜skip：${SKIP_REASON}` : !INJECTOR_SRC ? '｜skip：skill-injector.ts 不可达' : ''}`,
  () => {
    it('taiji block 模板行与 pi 模板同骨架（tag / References 行 / 分隔 / 结束标签逐子串一致）', () => {
      // taiji 镜像（skill-injector.ts resolveSingleMarker）的模板变量名与 pi 不同
      //（cmd.name/path/baseDir/body vs skill.name/skill.filePath/skill.baseDir/body——
      // D7 切源后映射条目 name 已是裸名，前缀剥除局部变量随 legacy 路径删除），
      // 骨架子串（结构定值部分）必须逐字一致——pi 改模板而 taiji 未跟时，本断言与
      // PS-27 dist 锚分别红（双侧锚定，单侧改动无处遁形）。
      expect(
        INJECTOR_SRC.includes(
          'const block = `<skill name="${cmd.name}" location="${path}">\\nReferences are relative to ${baseDir}.\\n\\n${body}\\n</skill>`',
        ),
        'PS-27 漂移：taiji 镜像 block 模板行改形（与 pi dist :995 骨架脱钩）——复核 skill-injector.ts 与 pi 实装模板的一致性（PS-24 golden diff 本地全量验证）',
      ).toBe(true)
    })

    it('taiji stripFrontmatterPi 关键行与 pi frontmatter.js 行为镜像（闭界搜索偏移 + body trim）', () => {
      // 镜像本体在 utils/pi-frontmatter.ts（services/infra 双消费方共享纯原语）；
      // skill-injector 处只保留具名 re-export 与展开处调用形态。
      expect(
        FRONTMATTER_MIRROR_SRC.includes("const endIndex = normalized.indexOf('\\n---', FRONTMATTER_DELIM_LEN)"),
        'PS-27 漂移：taiji 镜像闭界搜索改形——复核 utils/pi-frontmatter.ts stripFrontmatterPi 与 pi extractFrontmatter 的一致性',
      ).toBe(true)
      expect(
        FRONTMATTER_MIRROR_SRC.includes('return normalized.slice(endIndex + FRONTMATTER_CLOSED_DELIM_LEN).trim()'),
        'PS-27 漂移：taiji 镜像 body 切片/trim 改形——复核 utils/pi-frontmatter.ts stripFrontmatterPi 与 pi extractFrontmatter 的一致性',
      ).toBe(true)
      expect(
        INJECTOR_SRC.includes('const body = stripFrontmatterPi(readFileSync(path, \'utf-8\')).trim()'),
        'PS-27 漂移：taiji 展开处双 trim 形态消失（pi 侧 stripFrontmatter(content).trim() 的镜像）——复核 PS-27',
      ).toBe(true)
    })
  },
)
});

// ======================================================================
// ← src/infra/pi/__tests__/pi-semantics-stdout-fifo.test.ts
// ======================================================================

const RPC_DIST = locatePiDist('pi-coding-agent', 'config.js')

const SKIP_REASON_m2_m2_m2_m2_m2_m2 = RPC_DIST
  ? ''
  : 'node_modules/@earendil-works/pi-coding-agent/dist 不可达（cwd 上溯 6 级未命中）'


const count_m2_m2_m2_m2_m2_m2 = (text: string, needle: string): number => text.split(needle).length - 1

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('pi-semantics-stdout-fifo', () => {
if (!RPC_DIST) console.warn(`[pi-semantics] skip：${SKIP_REASON}`)
describe.skipIf(!RPC_DIST)(
  `PS-57 探针：stdout 消息单点 + tail 链串行化（${SKIP_REASON ? `skip：${SKIP_REASON_m2_m2_m2_m2_m2_m2}` : ''}）`,
  () => {
    const rpcMode = readFileSync(join(RPC_DIST as string, 'modes', 'rpc', 'rpc-mode.js'), 'utf-8')
    const outputGuard = readFileSync(join(RPC_DIST as string, 'core', 'output-guard.js'), 'utf-8')

    it('装置：rpc-mode.js 与 output-guard.js 均可读且非空', () => {
      expect(rpcMode.length, 'rpc-mode.js 读取为空——dist 布局变化，更新本探针路径').toBeGreaterThan(0)
      expect(outputGuard.length, 'output-guard.js 读取为空——dist 布局变化，更新本探针路径').toBeGreaterThan(0)
    })

    it('语义①：rpc-mode 的 output 是唯一出口形态，汇入 writeRawStdout(serializeJsonLine(…))', () => {
      expect(
        rpcMode.includes('writeRawStdout(serializeJsonLine('),
        'PS-57 漂移：rpc-mode.js 中 output → writeRawStdout(serializeJsonLine(…)) 形态消失——' +
          '消息出口改形（换序列化器/换输出通道），stdout 顺序语义须重审。恢复动作：复核 rpc-mode.js ' +
          'output 定义与新出口的顺序保证，确认语义后更新本探针',
      ).toBe(true)
    })

    it('语义②：agent 事件流（含 agent_settled）经同一 output 单点逐条写出', () => {
      expect(
        rpcMode.includes('output(toJsonEvent(event))'),
        'PS-57 漂移：session.subscribe 回调不再经 output(toJsonEvent(event)) 写事件——事件流脱离 ' +
          'output 单点（分通道/直写 stdout），事件与其前后的受理回执消息的顺序保证定位失败。' +
          '恢复动作：复核事件转发路径，确认顺序语义后更新本探针',
      ).toBe(true)
    })

    it('语义③：writeRawStdout 以 promise tail 链串行化（写序 = 调用序的机械保证）', () => {
      expect(
        outputGuard.includes('rawStdoutWriteTail = rawStdoutWriteTail.then('),
        'PS-57 漂移：writeRawStdout 的 tail 链串行化形态消失——写入改为并行/无序（FIFO 前提定位失败），' +
          'notify-once 受理回执先于 agent_settled 处理的保证不复存在。恢复动作：复核 output-guard.js ' +
          '写入机制，若顺序保证由其他机制承担则重写本条 claim 与探针，否则升级为 pi 语义漂移处理',
      ).toBe(true)
    })

    it('语义④：背压重试限流于写入错误码（重试在 tail 链回调内，不改写序）', () => {
      expect(
        count_m2_m2_m2_m2_m2_m2(outputGuard, 'EAGAIN') >= 1 && count_m2_m2_m2_m2_m2_m2(outputGuard, 'ENOBUFS') >= 1,
        'PS-57 漂移：背压重试错误码词表（ENOBUFS/EAGAIN）消失——背压处理机制改形，' +
          'tail 链重试是否仍保序须复核 output-guard.js 后更新本探针',
      ).toBe(true)
    })
  },
)
});

// ======================================================================
// ← src/infra/pi/__tests__/pi-semantics-steer-drain-cascade.test.ts
// ======================================================================

const CODE_DIST = locatePiDist('pi-coding-agent', 'config.js')

const AGENT_CORE_DIST = locatePiDist('pi-agent-core', 'agent.js')

const SKIP_REASON_m2_m2_m2_m2_m2_m2_d1 =
  CODE_DIST && AGENT_CORE_DIST
    ? ''
    : `node_modules 实装 dist 不可达（coding-agent: ${!CODE_DIST}，agent-core: ${!AGENT_CORE_DIST}）`


const count_m2_m2_m2_m2_m2_m2_d1 = (text: string, needle: string): number => text.split(needle).length - 1

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('pi-semantics-steer-drain-cascade', () => {
if (SKIP_REASON_m2_m2_m2_m2_m2_m2_d1) console.warn(`[pi-semantics] skip：${SKIP_REASON}`)
describe.skipIf(!CODE_DIST || !AGENT_CORE_DIST)(
  `PS-58 探针：steer busy 入队 + run 循环逐轮排空（${SKIP_REASON ? `skip：${SKIP_REASON_m2_m2_m2_m2_m2_m2_d1}` : ''}）`,
  () => {
    const agentSession = readFileSync(join(CODE_DIST as string, 'core', 'agent-session.js'), 'utf-8')
    const agentLoop = readFileSync(join(AGENT_CORE_DIST as string, 'agent-loop.js'), 'utf-8')

    it('装置：dist 源文件可读且非空', () => {
      expect(agentSession.length, 'agent-session.js 读取为空——dist 布局变化，更新本探针路径').toBeGreaterThan(0)
      expect(agentLoop.length, 'agent-loop.js 读取为空——dist 布局变化，更新本探针路径').toBeGreaterThan(0)
    })

    it('语义①：prompt() streaming 分支内 steer 路径经 _queuePrompt 分流至 _queueSteer 入队（busy 不拒绝）', () => {
      const promptWin = methodWindow(agentSession, 'async prompt(text, options) {')
      expect(
        promptWin,
        'PS-58 装置漂移：prompt(text, options) 方法窗口提取为空——方法签名改名/改形，复核后更新 methodWindow 参数',
      ).not.toBe('')
      // 1.8.0：isStreaming 分支不再直调 _queueSteer，统一转 _queuePrompt(text, images, options)，
      // 由 options.streamingBehavior 分流（'followUp' → _queueFollowUp，其余 → _queueSteer）。
      // 「busy 不拒绝」由两段共同承担：prompt() 在 isStreaming 时恒入队不抛；_queuePrompt 只在
      // 缺 streamingBehavior 时 throw，带 behavior（delivery 内核恒带 'steer'）即入队。
      const isStreamingIdx = promptWin.indexOf('if (this.isStreaming) {')
      const queuePromptIdx = promptWin.indexOf('await this._queuePrompt(')
      expect(
        isStreamingIdx !== -1 && queuePromptIdx !== -1 && isStreamingIdx < queuePromptIdx,
        'PS-58 漂移：prompt() 的 isStreaming 分支不再经 _queuePrompt 入队——busy + steer 语义变化' +
          '（改为拒绝/异步丢弃），delivery 内核 steer 投递的 busy 兜底失效，injected→settled ' +
          '兑现链须重审。恢复动作：复核 agent-session.js prompt() 分支后更新本探针与 PS-58',
      ).toBe(true)
      const queuePromptWin = methodWindow(agentSession, 'async _queuePrompt(text, images, options) {')
      expect(
        queuePromptWin,
        'PS-58 装置漂移：_queuePrompt 方法窗口提取为空——入队分流方法改名/改形，复核后更新 methodWindow 参数',
      ).not.toBe('')
      expect(
        queuePromptWin.includes('await this._queueSteer(text, images);'),
        'PS-58 漂移：_queuePrompt 不再把 steer 分流到 _queueSteer——steer 入队路径改写/丢失' +
          '（改走 followUp 或直接丢弃），busy 窗口的 steer 消息存活与排空时机须重审。' +
          '恢复动作：复核 _queuePrompt 分流后更新本探针与 PS-58',
      ).toBe(true)
    })

    it('语义②：_queueSteer 体原样 agent.steer 入队（无 transform 旁路）', () => {
      const queueSteerWin = methodWindow(agentSession, 'async _queueSteer(text, images) {')
      expect(
        queueSteerWin.includes('this.agent.steer('),
        'PS-58 漂移：_queueSteer 不再直接 this.agent.steer( 入队——入队链出现改写/分流，' +
          'steer 消息的原文存活与排空时机须重审。恢复动作：复核 _queueSteer 体后更新本探针',
      ).toBe(true)
    })

    it('语义③：runAgentLoop 恰 3 处 getSteeringMessages poll（run 起始 / preparation 后 / 每轮尾）', () => {
      expect(
        count_m2_m2_m2_m2_m2_m2_d1(agentLoop, 'config.getSteeringMessages'),
        'PS-58 漂移：agent-loop.js 的 getSteeringMessages poll 点数量 ≠ 3——run 循环的排空调度变化，' +
          '「run 存续期间逐轮排空」前提须重审（新增 poll 点 = 排空更及时无害；减少 = busy 窗口 steer ' +
          '悬挂风险上升）。恢复动作：复核 agent-loop.js poll 结构后更新本探针与 PS-58',
      ).toBe(3)
    })

    it('语义④：drain 到的 pending 消息在下一轮响应前注入当前 run（emit + push 上下文）', () => {
      expect(
        agentLoop.includes('currentContext.messages.push(message)') &&
          agentLoop.includes('emit({ type: "message_start", message })'),
        'PS-58 漂移：agent-loop.js 的 pending 消息注入块（message_start emit + currentContext push）消失——' +
          'drain 到的 steer 消息不再进入当前 run 处理，「级联消费 → agent_settled 仍会到达」结论定位失败。' +
          '恢复动作：复核注入块形态后更新本探针',
      ).toBe(true)
    })
  },
)
});

// ======================================================================
// ← src/infra/pi/__tests__/pi-semantics-steering-drain.test.ts
// ======================================================================

const CORE_DIST = locatePiDist('pi-agent-core', 'agent.js')

const SKIP_REASON_m2_m2_m2_m2 = CORE_DIST
  ? ''
  : 'node_modules/@earendil-works/pi-agent-core/dist 不可达（cwd 上溯 6 级未命中）'


const AGENT_SRC = CORE_DIST ? readFileSync(join(CORE_DIST, 'agent.js'), 'utf-8') : ''

const count_m2 = (text: string, needle: string): number => text.split(needle).length - 1

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('pi-semantics-steering-drain', () => {
if (!CORE_DIST) console.warn(`[pi-semantics] skip：${SKIP_REASON}`)
describe.skipIf(!CORE_DIST)(
  `PS-05 探针：steeringQueue drain 点数量与形态（${SKIP_REASON ? `skip：${SKIP_REASON_m2_m2_m2_m2}` : ''}）`,
  () => {
    it('全文恰好 2 个 steeringQueue.drain() 调用点', () => {
      expect(
        count_m2(AGENT_SRC, 'steeringQueue.drain()'),
        'PS-05 漂移：steeringQueue drain 点数量 ≠ 2——pi 新增/删除了消费点，steer 投递的 at-most-once ' +
          '假设须重评（事故 A F2），复核 docs/pi-semantics.json PS-05 锚点与 session-delivery 账本通道',
      ).toBe(2)
    })

    it('两个 drain 点形态：continue() 路径（queuedSteering 接收）+ run 轮询（getSteeringMessages return）', () => {
      expect(
        AGENT_SRC.includes('const queuedSteering = this.steeringQueue.drain();'),
        'PS-05 漂移：continue() 路径 drain 形态消失——手动续跑的 steering 消费改形，复核 PS-05',
      ).toBe(true)
      expect(
        AGENT_SRC.includes('return this.steeringQueue.drain();'),
        'PS-05 漂移：run 轮询 drain 形态消失——turn 边界消费改形，复核 PS-05',
      ).toBe(true)
    })

    it('steer 入队与清空面存在（enqueue / clear，与 drain 区分的检查锚）', () => {
      expect(AGENT_SRC.includes('steeringQueue.enqueue(') || AGENT_SRC.includes('steeringQueue.enqueue(message'), 'PS-05 漂移：enqueue 形态消失——复核 PS-05').toBe(true)
      expect(AGENT_SRC.includes('steeringQueue.clear()'), 'PS-05 漂移：clear 形态消失——复核 PS-05').toBe(true)
    })
  },
)
});

// ======================================================================
// ← src/infra/pi/__tests__/pi-semantics-thinking-gating.test.ts
// ======================================================================

/** pi-ai 根入口形态（只声明消费到的两个函数；import 失败 = null → skip）。 */
type PiAiModule = {
  getSupportedThinkingLevels?: (model: { reasoning?: boolean; thinkingLevelMap?: Record<string, string | null | undefined> }) => string[]
  clampThinkingLevel?: (model: { reasoning?: boolean; thinkingLevelMap?: Record<string, string | null | undefined> }, level: string) => string
}

const piAi: PiAiModule | null = await (async () => {
  try {
    // 经 unknown 收窄：pi-ai 的正式签名要求完整 Model<TApi>，探针只构造最小字段
    //（两函数实读仅 reasoning + thinkingLevelMap）；运行时 guard 见下方 READY 判定
    return (await import('@earendil-works/pi-ai')) as unknown as PiAiModule
  } catch {
    return null
  }
})()

const SKIP_REASON_m2_m2_m2_m2_d1 = piAi
  ? ''
  : '@earendil-works/pi-ai 不可达（node_modules 上溯未命中）'

const READY = Boolean(piAi?.getSupportedThinkingLevels && piAi?.clampThinkingLevel)


/** 最小模型对象：两函数只读 reasoning + thinkingLevelMap（pi-ai dist/models.js 实读核实）。 */
const model = (overrides: { reasoning?: boolean; thinkingLevelMap?: Record<string, string | null | undefined> }) => ({
  id: 'probe-model',
  reasoning: undefined,
  ...overrides,
})

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('pi-semantics-thinking-gating', () => {
if (!piAi) console.warn(`[pi-semantics] skip：${SKIP_REASON}`)
describe.skipIf(!READY)(
  `PS-02 探针：思考能力两级门控（pi-ai 同源函数直调${SKIP_REASON ? `｜skip：${SKIP_REASON_m2_m2_m2_m2_d1}` : ''}）`,
  () => {
    const levels = piAi!.getSupportedThinkingLevels!

    it('reasoning undefined（GUI 手加模型未写该字段的形态）→ ["off"]', () => {
      expect(levels(model({}))).toEqual(['off'])
    })

    it('reasoning: false → ["off"]（第一关不过任何档位钳回 off）', () => {
      expect(levels(model({ reasoning: false, thinkingLevelMap: { high: 'high', max: 'max' } }))).toEqual(['off'])
    })

    it('reasoning: true 且无 thinkingLevelMap → 标准五档（xhigh/max 需显式映射）', () => {
      expect(levels(model({ reasoning: true }))).toEqual(['off', 'minimal', 'low', 'medium', 'high'])
    })

    it('thinkingLevelMap 的 null 显式排除档位；undefined 的 xhigh/max 不出现', () => {
      const got = levels(model({ reasoning: true, thinkingLevelMap: { off: 'off', high: 'high', max: null } }))
      expect(got).toContain('high')
      expect(got).not.toContain('max')
      expect(got).toEqual(['off', 'minimal', 'low', 'medium', 'high'])
    })
  },
)
describe.skipIf(!READY)(
  `PS-12 探针：档位钳制就近回落（pi-ai 同源函数直调${SKIP_REASON ? `｜skip：${SKIP_REASON_m2_m2_m2_m2_d1}` : ''}）`,
  () => {
    const clamp = piAi!.clampThinkingLevel!

    /** mimo 族形态：支持止于 high（xhigh/max 无显式映射）。 */
    const mimoLike = () => model({ reasoning: true, thinkingLevelMap: { off: 'off', low: 'low', medium: 'medium', high: 'high' } })

    it('mimo 族设 max → 就近回落 high（事故 B 钳制复现）', () => {
      expect(clamp(mimoLike(), 'max')).toBe('high')
    })

    it('受支持档位原样放行（钳制不碰合法值）', () => {
      expect(clamp(mimoLike(), 'medium')).toBe('medium')
      expect(clamp(mimoLike(), 'high')).toBe('high')
    })

    it('就近向上回退优先于向下（支持 xhigh 的族，max → xhigh 而非 high）', () => {
      const withXhigh = model({
        reasoning: true,
        thinkingLevelMap: { off: 'off', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh' },
      })
      expect(clamp(withXhigh, 'max')).toBe('xhigh')
    })

    it('未知请求档位 → 首个可用档兜底（requestedIndex=-1 路径）', () => {
      expect(clamp(mimoLike(), 'bogus-level')).toBe('off')
    })
  },
)
});

// ======================================================================
// ← src/infra/pi/__tests__/pi-semantics-tool-error-flag.test.ts
// ======================================================================

const AGENT_CORE_DIST_m2_m2 = locatePiDist('pi-agent-core', 'agent.js')

const SKIP_REASON_m2_m2 = AGENT_CORE_DIST_m2_m2
  ? ''
  : 'node_modules/@earendil-works/pi-agent-core/dist 不可达（cwd 上溯 6 级未命中）'

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('pi-semantics-tool-error-flag', () => {
if (!AGENT_CORE_DIST_m2_m2) console.warn(`[pi-semantics] skip：${SKIP_REASON}`)
describe.skipIf(!AGENT_CORE_DIST_m2_m2)(
  `PS-56 探针：正常 return 尊重返回值 isError（=== true 判定）、throw 置 true（${SKIP_REASON ? `skip：${SKIP_REASON_m2_m2}` : ''}）`,
  () => {
    const agentLoopRaw = readFileSync(join(AGENT_CORE_DIST_m2_m2 as string, 'agent-loop.js'), 'utf-8')
    const agentLoop = stripToCode(agentLoopRaw)
    const execFn = extractFunctionBody(agentLoop, 'async function executePreparedToolCall(')

    it('装置：executePreparedToolCall 函数体提取成功（0 = 形态漂移，禁静默放行）', () => {
      expect(
        execFn,
        'PS-56 装置漂移：agent-loop.js 未提取到 executePreparedToolCall 函数体——函数改名/改形，' +
          '恢复动作：复核 agent-loop.js 工具执行段形态后更新本探针定位器',
      ).not.toBeNull()
    })

    it('语义①：正常 return 以 result.isError === true 判定（返回值携带的 isError 字段被尊重）', () => {
      const fn = execFn as string
      expect(
        fn.includes('isError: result.isError === true'),
        'PS-56 漂移：正常 return 不再按 result.isError === true 判定错误——返回值错误标记语义改形' +
          '（回退硬编码丢弃 / 改由调用方判定），扩展在返回值上携带 isError 的语义须重审。' +
          '恢复动作：复核正常路径 return 形态后更新本探针与 PS-56',
      ).toBe(true)
    })

    it('语义②：catch 分支置 isError:true（throw 的错误标记来源不变）', () => {
      const fn = execFn as string
      const catchIdx = fn.indexOf('catch (error)')
      const errFlagIdx = fn.indexOf('isError: true')
      expect(
        catchIdx !== -1 && errFlagIdx > catchIdx,
        'PS-56 漂移：isError: true 不再位于 catch 分支内（W4 throw 范式「错误路径 throw 即呈现」' +
          '前提定位失败）。恢复动作：复核 catch 分支后更新本探针与 PS-56',
      ).toBe(true)
    })

    it('语义③：catch 的 result 经 createErrorToolResult 包装（throw 的 message 进 tool result）', () => {
      const fn = execFn as string
      const wrapped = fn.includes('createErrorToolResult(')
      expect(
        wrapped,
        'PS-56 漂移：catch 分支不再经 createErrorToolResult 包装错误 result——' +
          'throw 的错误信息呈现形态改形，agent 可见错误文本语义须重审。' +
          '恢复动作：复核 catch result 构造后更新本探针与 PS-56',
      ).toBe(true)
    })
  },
)
});

// ======================================================================
// ← src/infra/pi/__tests__/pi-semantics-ttft-anchors.test.ts
// ======================================================================

const PI_AI_DIST = locatePiDist('pi-ai', 'api')

const AGENT_CORE_DIST_m2_m2_d1 = locatePiDist('pi-agent-core', 'agent.js')

const SKIP_REASON_m2_m2_d1 = PI_AI_DIST && AGENT_CORE_DIST_m2_m2_d1
  ? ''
  : 'node_modules/@earendil-works/{pi-ai,pi-agent-core}/dist 不可达（cwd 上溯 6 级未命中）'


/** 全部出现位置（indexOf 累进）。 */
function allIndices(src: string, marker: string): number[] {
  const out: number[] = []
  let i = -1
  while ((i = src.indexOf(marker, i + 1)) !== -1) out.push(i)
  return out
}


/**
 * 通用不变量：marker 的每个出现位置，向前 window 字符内存在 preceding 之一。
 * 用于「delta 站点前置检查/start 推送」型断言；返回失败位置的序号供报错定位。
 */
function assertEveryPrecededBy(
  src: string,
  marker: string,
  precedings: string[],
  window: number,
  label: string,
  minCount = 1,
): void {
  // 装置下界：marker 计数 < minCount（含整体改名/消失 → 0 处）时显式红——否则后续循环
  // 空转、pi 重写流式实现时整用例保持绿（假绿通路，审查 2026-10-03 补封）
  const all = allIndices(src, marker)
  expect(
    all.length,
    `PS-47 装置（${label}）："${marker}" 在场 ${all.length} 处 < 下界 ${minCount}——事件串改名或流式实现重写，复核 pi-ai`,
  ).toBeGreaterThanOrEqual(minCount)
  for (const [n, idx] of all.entries()) {
    const before = src.slice(Math.max(0, idx - window), idx)
    const ok = precedings.some((p) => before.includes(p))
    expect(
      ok,
      `PS-47 漂移（${label}）：第 ${n + 1} 处 "${marker}" 向前 ${window} 字符内无 [${precedings.join(' / ')}]——该 delta 站点可能脱离对应 *_start 保障，复核 pi-ai 流式实现`,
    ).toBe(true)
  }
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('pi-semantics-ttft-anchors', () => {
if (SKIP_REASON_m2_m2_d1) console.warn(`[pi-semantics] skip：${SKIP_REASON}`)
describe.skipIf(SKIP_REASON_m2_m2_d1 !== '')(
  `PS-46 探针：turn_start 逐 LLM 请求 emit（静态断言${SKIP_REASON ? `｜skip：${SKIP_REASON_m2_m2_d1}` : ''}）`,
  () => {
    const agentLoop = readFileSync(join(AGENT_CORE_DIST_m2_m2_d1 as string, 'agent-loop.js'), 'utf-8')
    // 顶层函数切片：非贪婪至行首 `}`（同 PS-25 runLoop 切片范式）
    const runAgentLoopBody = /export async function runAgentLoop\(prompts[\s\S]*?\n\}/.exec(agentLoop)?.[0] ?? ''
    const runAgentLoopContinueBody = /export async function runAgentLoopContinue\([\s\S]*?\n\}/.exec(agentLoop)?.[0] ?? ''
    const runLoopBody = /async function runLoop\(initialContext[\s\S]*?\n\}/.exec(agentLoop)?.[0] ?? ''
    const streamBody = /async function streamAssistantResponse\([\s\S]*?\n\}/.exec(agentLoop)?.[0] ?? ''

    it('A1 首个请求：runAgentLoop 入口 agent_start 后、runLoop 调用前恰发一次 turn_start', () => {
      expect(runAgentLoopBody, 'PS-46 漂移：runAgentLoop 函数体切片为空——复核 agent-loop.js 结构').not.toBe('')
      const startIdx = runAgentLoopBody.indexOf('await emit({ type: "turn_start" });')
      const agentStartIdx = runAgentLoopBody.indexOf('await emit({ type: "agent_start" });')
      const runLoopCallIdx = runAgentLoopBody.indexOf('await runLoop(')
      expect(startIdx, 'PS-46 漂移：runAgentLoop 入口不再 emit turn_start——首个 LLM 请求失去起算锚点').toBeGreaterThan(-1)
      expect(agentStartIdx).toBeGreaterThan(-1)
      expect(runLoopCallIdx).toBeGreaterThan(-1)
      expect(
        agentStartIdx < startIdx && startIdx < runLoopCallIdx,
        'PS-46 漂移：runAgentLoop 的 turn_start 不再位于 agent_start 与 runLoop 之间——复核 agent-loop.js',
      ).toBe(true)
      expect(
        allIndices(runAgentLoopBody, 'type: "turn_start"').length,
        'PS-46 漂移：runAgentLoop 内 turn_start 出现次数 ≠ 1——逐请求锚点前提变化',
      ).toBe(1)
    })

    it('A2 重试续跑：runAgentLoopContinue 入口同款（agent_start 后、runLoop 前）', () => {
      expect(runAgentLoopContinueBody, 'PS-46 漂移：runAgentLoopContinue 函数体切片为空——复核 agent-loop.js 结构').not.toBe('')
      const startIdx = runAgentLoopContinueBody.indexOf('await emit({ type: "turn_start" });')
      const agentStartIdx = runAgentLoopContinueBody.indexOf('await emit({ type: "agent_start" });')
      const runLoopCallIdx = runAgentLoopContinueBody.indexOf('await runLoop(')
      expect(startIdx, 'PS-46 漂移：runAgentLoopContinue 入口不再 emit turn_start——重试轮失去起算锚点').toBeGreaterThan(-1)
      // 存在性断言与 A1 对称：-1 参与序断言恒真（agent_start 消失/移位时不红），单独钉住
      expect(agentStartIdx, 'PS-46 漂移：runAgentLoopContinue 入口不再 emit agent_start——复核 agent-loop.js').toBeGreaterThan(-1)
      expect(runLoopCallIdx, 'PS-46 漂移：runAgentLoopContinue 不再调用 runLoop——复核 agent-loop.js').toBeGreaterThan(-1)
      expect(
        agentStartIdx < startIdx && startIdx < runLoopCallIdx,
        'PS-46 漂移：runAgentLoopContinue 的 turn_start 位置变化——复核 agent-loop.js',
      ).toBe(true)
      expect(
        allIndices(runAgentLoopContinueBody, 'type: "turn_start"').length,
        'PS-46 漂移：runAgentLoopContinue 内 turn_start 出现次数 ≠ 1——逐请求锚点前提变化',
      ).toBe(1)
    })

    it('A3 工具循环后续轮：prepareNextTurn 之后、steering 注入与流式调用之前恰发一次 turn_start', () => {
      expect(runLoopBody, 'PS-46 漂移：runLoop 函数体切片为空——复核 agent-loop.js 结构').not.toBe('')
      // runLoop 内唯一发射点，且位于 lastCompletedTurn 检查内（首轮入口锚由 A1/A2 承担）
      expect(
        allIndices(runLoopBody, 'type: "turn_start"').length,
        'PS-46 漂移：runLoop 内 turn_start 出现次数 ≠ 1——逐请求锚点前提变化',
      ).toBe(1)
      const turnStartIdx = runLoopBody.indexOf('await emit({ type: "turn_start" });')
      const prepareIdx = runLoopBody.indexOf('await config.prepareNextTurn?.(lastCompletedTurn);')
      // pi 1.0.0：steering 注入循环头 = declareToolChanges 包裹（prepared + pending 合并注入）
      const steeringIdx = runLoopBody.indexOf('for (const message of declareToolChanges(currentContext, [...preparedMessages, ...pendingMessages])) {')
      const streamCallIdx = runLoopBody.indexOf('const message = await streamAssistantResponse(')
      expect(prepareIdx, 'PS-46 漂移：prepareNextTurn 调用点消失——复核 agent-loop.js runLoop').toBeGreaterThan(-1)
      expect(steeringIdx, 'PS-46 漂移：steering 注入循环消失——复核 agent-loop.js runLoop').toBeGreaterThan(-1)
      expect(streamCallIdx, 'PS-46 漂移：streamAssistantResponse 调用点消失——复核 agent-loop.js runLoop').toBeGreaterThan(-1)
      // 时序四元组：原生 compaction（prepareNextTurn 内）先于锚点 → 不含 TTFT 窗口；
      // 锚点先于 steering 注入与流式调用 → 两者计入窗口（设计 §3.2 窗口构成）
      expect(
        prepareIdx < turnStartIdx && turnStartIdx < steeringIdx && steeringIdx < streamCallIdx,
        'PS-46 漂移：turn_start 不再位于 prepareNextTurn 之后、steering 注入/流式调用之前——TTFT 窗口构成前提（不含原生压缩与工具执行）破裂，复核 agent-loop.js runLoop',
      ).toBe(true)
    })

    it('A4 流式函数内无 turn_start（锚点严格先于全部输出信号）', () => {
      expect(streamBody, 'PS-46 漂移：streamAssistantResponse 函数体切片为空——复核 agent-loop.js 结构').not.toBe('')
      expect(
        streamBody.includes('type: "turn_start"'),
        'PS-46 漂移：streamAssistantResponse 内出现 turn_start emit——锚点可能晚于输出信号，复核 agent-loop.js',
      ).toBe(false)
    })
  },
)
describe.skipIf(SKIP_REASON_m2_m2_d1 !== '')(
  `PS-47 探针：pi-ai 全族流式实现凡产 delta 必先产对应 *_start（静态断言${SKIP_REASON ? `｜skip：${SKIP_REASON_m2_m2_d1}` : ''}）`,
  () => {
    const read = (f: string): string => readFileSync(join(PI_AI_DIST as string, 'api', f), 'utf-8')

    // ── ① openai-completions（openai / openai 兼容端点）：lazy ensure 工厂族 ──
    describe('openai-completions：ensure*Block 创建分支同步产 *_start，delta 站点先取 block', () => {
      const src = read('openai-completions.js')

      it('block 创建唯一点（blocks.push）逐处紧跟对应 *_start 推送', () => {
        // 三处 blocks.push 全在 ensure* 工厂内；创建即播报——finishBlock 尾部 custom toolcall
        // flush 的 delta 操作的是既有 block，其创建时已产 start
        const pairs: Array<[string, string]> = [
          ['blocks.push(textBlock);', 'type: "text_start"'],
          ['blocks.push(thinkingBlock);', 'type: "thinking_start"'],
          ['blocks.push(block);', 'type: "toolcall_start"'],
        ]
        // 装置下界：三锚串整体消失（流式实现重写）时显式红，防循环空转绿
        expect(
          allIndices(src, 'blocks.push(').length,
          'PS-47 装置：openai-completions "blocks.push(" 不足 3 处——block 创建点形态变化，复核 pi-ai',
        ).toBeGreaterThanOrEqual(3)
        for (const [push, start] of pairs) {
          for (const idx of allIndices(src, push)) {
            const after = src.slice(idx, idx + 120)
            expect(
              after.includes(start),
              `PS-47 漂移：openai-completions "${push}" 后 120 字符内无 "${start}"——block 创建不再同步播报 start`,
            ).toBe(true)
          }
        }
      })

      it('text/thinking delta 站点前置 ensure 调用；toolcall delta 站点前置 ensure 或位于 finishBlock 既有块 flush', () => {
        assertEveryPrecededBy(src, 'type: "text_delta"', ['ensureTextBlock()'], 300, 'openai-completions text_delta')
        assertEveryPrecededBy(src, 'type: "thinking_delta"', ['ensureThinkingBlock('], 300, 'openai-completions thinking_delta')
        // 流式站点距 ensure 调用 ~1255 字符（间夹 toolCall 字段修补）；finishBlock 尾部 flush
        // 站点操作既有 block（创建点由上一用例钉住）
        assertEveryPrecededBy(
          src,
          'type: "toolcall_delta"',
          ['ensureToolCallBlock(', 'const finishBlock = (block)'],
          1400,
          'openai-completions toolcall_delta',
        )
      })
    })

    // ── ① openai-responses-shared（openai-responses / codex / azure 委托）──
    describe('openai-responses-shared：createSlot 播报 *_start，delta 站点经 getSlot 存在性检查', () => {
      const src = read('openai-responses-shared.js')
      const createSlotBody = src.slice(src.indexOf('const createSlot = (outputIndex, item) => {'), src.indexOf('const getOrCreateSlot = (outputIndex, item) => {'))

      it('createSlot 三个创建分支（reasoning/message/function_call|custom）各播报对应 *_start', () => {
        expect(createSlotBody, 'PS-47 漂移：createSlot 切片为空——复核 openai-responses-shared.js 结构').not.toBe('')
        expect(createSlotBody).toContain('type: "thinking_start"')
        expect(createSlotBody).toContain('type: "text_start"')
        expect(createSlotBody, 'createSlot 不再播报 toolcall_start（或函数切片错位）').toContain('type: "toolcall_start"')
        // getSlot 类型不匹配返回 undefined → delta 站点 if (!slot) continue 检查成立的前提
        expect(
          src.includes('return slot?.type === type ? slot : undefined;'),
          'PS-47 漂移：getSlot 不再按存在性+类型返回 undefined——delta 检查前提破裂，复核 openai-responses-shared.js',
        ).toBe(true)
      })

      it('text/thinking delta 站点前置 getSlot 存在性取槽；toolcall delta 经 pushToolCallDelta(slot) 助手（slot 同源）', () => {
        assertEveryPrecededBy(src, 'type: "text_delta"', ['getSlot(event.output_index, "text")'], 350, 'responses text_delta')
        assertEveryPrecededBy(src, 'type: "thinking_delta"', ['getSlot(event.output_index, "thinking")'], 350, 'responses thinking_delta')
        // 助手本体推送 toolcall_delta；调用点全部传 slot（getSlot/getOrCreateSlot 取得，
        // 前置检查见各站点 if (!slot) continue）
        const helper = /const pushToolCallDelta = \(slot, delta\) => \{[\s\S]*?type: "toolcall_delta"/.exec(src)
        expect(helper, 'PS-47 漂移：pushToolCallDelta 助手消失或不再推送 toolcall_delta——复核 openai-responses-shared.js').not.toBeNull()
        const callSites = allIndices(src, 'pushToolCallDelta(').length
        expect(callSites, 'pushToolCallDelta 调用点数量异常（含定义应为 6）').toBeGreaterThanOrEqual(5)
      })
    })

    // ── ② anthropic-messages：content_block_start 建块播报 / delta 经 openBlock 取已开块 + 类型检查 ──
    describe('anthropic-messages：delta 分支经 openBlock 取已开块 + 类型检查（块只在 start 分支创建）', () => {
      const src = read('anthropic-messages.js')
      const startBranch = src.slice(src.indexOf('else if (event.type === "content_block_start") {'), src.indexOf('else if (event.type === "content_block_delta") {'))

      it('content_block_start 分支建块即播报三种 *_start', () => {
        expect(startBranch, 'PS-47 漂移：content_block_start 分支切片为空——复核 anthropic-messages.js 结构').not.toBe('')
        expect(startBranch).toContain('type: "text_start"')
        expect(startBranch).toContain('type: "thinking_start"')
        expect(startBranch).toContain('type: "toolcall_start"')
        // 1.8.0：delta 站的「同源块」不再是 `const blocks = output.content;` 别名 + findIndex，而是
        // openBlocks Map——start 分支登记 anthropic index → { contentIndex, arguments? }，delta 站经
        // openBlock(index) 取回同一 content 块。登记点与建块点一一对应（text / thinking /
        // redacted_thinking / tool_use 四种 content_block 类型都登记），delta 才可能取到块。
        expect(
          allIndices(src, 'openBlocks.set(event.index,').length,
          'PS-47 漂移：anthropic-messages 的 openBlocks 登记点不足 4 处（text / thinking / redacted_thinking / ' +
          'tool_use）——start 建块与 delta 取块不再同源，复核 anthropic-messages.js 流式实现',
        ).toBeGreaterThanOrEqual(4)
        expect(
          src.includes('const open = openBlock(event.index);'),
          'PS-47 漂移：delta 站不再经 openBlock(event.index) 取已开块——取块机制改形，复核 anthropic-messages.js',
        ).toBe(true)
      })

      it('delta 站点全部前置已开块取回 + block 类型检查（无块不产 delta）', () => {
        // 1.8.0：`output.content.find(b => b.index === ...)` 式查块 → openBlock(event.index) 从
        // openBlocks Map 取 { contentIndex, block }；无块时 open === undefined，
        // `open?.block.type === "..."` 短路为 false → 不产 delta。
        // 等价性（防线未松动）：凡产 delta 必有同类型块，而块只在 content_block_start 分支创建、
        // 创建即播报对应 *_start——即「delta 前必先有对应 *_start」的原保证，只是判据从
        // 「数组 findIndex + block && 判空」变为「Map 取回 + 可选链判空 + 类型判等」。
        // 两道防线分开钉：取块入口在 delta 分支头（三个站点共用），类型检查逐站点各自成立——
        // 合并成一个「任一在场即可」的谓词会让类型检查只剩 1 项，漏站点失检查也不红。
        const deltaBranch = src.slice(
          src.indexOf('else if (event.type === "content_block_delta") {'),
          src.indexOf('else if (event.type === "content_block_stop") {'),
        )
        expect(deltaBranch, 'PS-47 漂移：content_block_delta 分支切片为空——复核 anthropic-messages.js 结构').not.toBe('')
        const openIdx = deltaBranch.indexOf('const open = openBlock(event.index);')
        expect(
          openIdx !== -1 && openIdx < deltaBranch.indexOf('type: "text_delta"'),
          'PS-47 漂移：delta 分支不再在入口统一经 openBlock(event.index) 取已开块——取块机制改形，' +
            '复核 anthropic-messages.js',
        ).toBe(true)
        assertEveryPrecededBy(
          deltaBranch,
          'type: "text_delta"',
          ['open?.block.type === "text"'],
          400,
          'anthropic text_delta',
        )
        assertEveryPrecededBy(
          deltaBranch,
          'type: "thinking_delta"',
          ['open?.block.type === "thinking"'],
          400,
          'anthropic thinking_delta',
        )
        assertEveryPrecededBy(
          deltaBranch,
          'type: "toolcall_delta"',
          ['open?.block.type === "toolCall"'],
          400,
          'anthropic toolcall_delta',
        )
      })
    })

    // ── ② bedrock-converse-stream：start 处理器建 toolCall 块播报 / delta 处理器检查建块 ──
    describe('bedrock-converse-stream：handleContentBlockStart 播报 toolcall_start，delta 处理器无块先建块播报', () => {
      const src = read('bedrock-converse-stream.js')
      const startIdx = src.indexOf('function handleContentBlockStart')
      const deltaIdx = src.indexOf('function handleContentBlockDelta')
      // 文件内函数序：Start 在前 Delta 在后；delta 几体切到下一个顶层 function 声明
      const deltaFn = src.slice(deltaIdx, deltaIdx === -1 ? undefined : src.indexOf('\nfunction ', deltaIdx + 1))

      it('toolUse 块唯一创建点（handleContentBlockStart）播报 toolcall_start', () => {
        const startFn = src.slice(startIdx, deltaIdx)
        expect(startFn, 'PS-47 漂移：handleContentBlockStart 切片为空——复核 bedrock-converse-stream.js 结构').not.toBe('')
        expect(startFn, 'toolUse 块创建不再播报 toolcall_start').toContain('type: "toolcall_start"')
      })

      it('text delta 无块先建块播报 text_start；toolcall delta 前置既有 toolCall 块检查；thinking 分支含建块播报', () => {
        expect(deltaFn, 'PS-47 漂移：handleContentBlockDelta 切片为空——复核 bedrock-converse-stream.js 结构').not.toBe('')
        // 1.8.0：无块判据从 `if (!block)` 改为 `if (!open)`（open 是 openBlocks Map 的登记项，
        // 比「content 里是否有块」更严格——登记后块必然存在，语义等价且更紧）
        expect(
          /if \(!open\) \{[\s\S]{0,400}type: "text_start"[\s\S]{0,200}type: "text_delta"/.test(deltaFn),
          'PS-47 漂移：text delta 不再走「无块先建块播报 text_start」路径，复核 handleContentBlockDelta',
        ).toBe(true)
        expect(
          // 1.8.0：分支条件在 `block?.type === "toolCall"` 之外追加 `&& open?.arguments !== undefined`
          // （toolcall delta 需要 arguments 流对象 append，块本身仍必须存在且是 toolCall）——
          // 「既有 toolCall 块检查」这一前提未变，故条件尾部的 `) {` 改为可变（容许追加合取项）
          /else if \(delta\?\.toolUse && block\?\.type === "toolCall"[\s\S]{0,80}?\{[\s\S]{0,400}type: "toolcall_delta"/.test(
            deltaFn,
          ),
          'PS-47 漂移：toolcall delta 失去既有 toolCall 块检查（块由 start 处理器创建并播报）——复核 handleContentBlockDelta',
        ).toBe(true)
        expect(
          /else if \(delta\?\.reasoningContent\) \{[\s\S]*?if \(!open\) \{[\s\S]{0,400}type: "thinking_start"/.test(deltaFn),
          'PS-47 漂移：reasoning 分支不再「无 thinking 块先建块播报 thinking_start」——复核 handleContentBlockDelta',
        ).toBe(true)
      })
    })

    // ── ③ google-generative-ai / mistral-conversations：检查分支紧邻建块播报 ──
    describe('google-generative-ai：!currentBlock 建块分支播报 *_start 与 delta 同迭代', () => {
      const src = read('google-generative-ai.js')

      it('delta 站点前置同迭代建块播报（text/thinking/toolcall）', () => {
        assertEveryPrecededBy(src, 'type: "text_delta"', ['type: "text_start"'], 1300, 'google text_delta')
        assertEveryPrecededBy(src, 'type: "thinking_delta"', ['type: "thinking_start"'], 1300, 'google thinking_delta')
        assertEveryPrecededBy(src, 'type: "toolcall_delta"', ['type: "toolcall_start"'], 400, 'google toolcall_delta')
      })
    })

    describe('mistral-conversations：检查分支建块播报 *_start 与 delta 紧邻', () => {
      const src = read('mistral-conversations.js')

      it('delta 站点前置建块播报（text/thinking/toolcall）', () => {
        assertEveryPrecededBy(src, 'type: "text_delta"', ['type: "text_start"'], 300, 'mistral text_delta')
        assertEveryPrecededBy(src, 'type: "thinking_delta"', ['type: "thinking_start"'], 300, 'mistral thinking_delta')
        assertEveryPrecededBy(src, 'type: "toolcall_delta"', ['type: "toolcall_start"'], 600, 'mistral toolcall_delta')
      })
    })

    // ── 全族覆盖：responses 系包装实现委托 processResponsesStream（无独立流式实现）──
    it('openai-responses 系包装（codex / azure）委托 openai-responses-shared 的 processResponsesStream', () => {
      for (const f of ['openai-codex-responses.js', 'azure-openai-responses.js']) {
        const src = read(f)
        expect(
          src.includes('processResponsesStream'),
          `PS-47 漂移：${f} 不再委托 openai-responses-shared.processResponsesStream——出现独立流式实现，需为其补 *_start 前提探针`,
        ).toBe(true)
      }
    })
  },
)
});

// ======================================================================
// ← src/infra/pi/__tests__/pi-semantics-turn-usage-model.test.ts
// ======================================================================

const PI_AI_DIST_m2 = locatePiDist('pi-ai', 'models.js')

const AGENT_CORE_DIST_m2 = locatePiDist('pi-agent-core', 'agent.js')

const CODING_AGENT_DIST = locatePiDist('pi-coding-agent', 'config.js')

const SKIP_REASON_m2 = PI_AI_DIST_m2 && AGENT_CORE_DIST_m2 && CODING_AGENT_DIST
  ? ''
  : 'node_modules/@earendil-works/{pi-ai,pi-agent-core,pi-coding-agent}/dist 不可达（cwd 上溯 6 级未命中）'

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('pi-semantics-turn-usage-model', () => {
if (SKIP_REASON_m2) console.warn(`[pi-semantics] skip：${SKIP_REASON}`)
describe.skipIf(SKIP_REASON_m2 !== '')(
  `PS-25 探针：turn_end.message AssistantMessage 结构与 model 语义（静态断言${SKIP_REASON ? `｜skip：${SKIP_REASON_m2}` : ''}）`,
  () => {
    const typesDts = readFileSync(join(PI_AI_DIST_m2 as string, 'types.d.ts'), 'utf-8')
    const openaiCompletions = readFileSync(join(PI_AI_DIST_m2 as string, 'api', 'openai-completions.js'), 'utf-8')
    const agentCore = readFileSync(join(AGENT_CORE_DIST_m2 as string, 'agent.js'), 'utf-8')
    const agentLoop = readFileSync(join(AGENT_CORE_DIST_m2 as string, 'agent-loop.js'), 'utf-8')
    const agentSession = readFileSync(join(CODING_AGENT_DIST as string, 'core', 'agent-session.js'), 'utf-8')
    const jsonEvent = readFileSync(join(CODING_AGENT_DIST as string, 'modes', 'json-event.js'), 'utf-8')
    const rpcMode = readFileSync(join(CODING_AGENT_DIST as string, 'modes', 'rpc', 'rpc-mode.js'), 'utf-8')

    it('pi-ai AssistantMessage：provider/model/usage 必填自带，responseModel 可选', () => {
      const m = /export interface AssistantMessage \{[\s\S]*?\n\}/.exec(typesDts)  // oe-exempt:20261027:test:
      expect(m, 'PS-25 漂移：pi-ai AssistantMessage 接口声明消失——复核 dist/types.d.ts 锚点').not.toBeNull()
      const body = m![0]
      // 必填三件套（gen-stats 扩展字段的类型层依据）
      expect(body, 'provider 必填字段消失').toMatch(/^\s{4}provider: ProviderId;$/m)
      expect(body, 'model 必填字段消失').toMatch(/^\s{4}model: string;$/m)
      expect(body, 'usage 必填字段消失').toMatch(/^\s{4}usage: Usage;$/m)
      // responseModel 可选（≠ model 语义：实际响应模型，多数 provider 恒缺）
      expect(body, 'responseModel 可选声明消失（若改为必填，PS-25 裁定前提变化，须重新登记）').toMatch(/^\s{4}responseModel\?: string;$/m)
    })

    it('pi-ai Usage：input/output/cacheRead/cacheWrite/totalTokens 全必填 number', () => {
      const m = /export interface Usage \{[\s\S]*?\n\}/.exec(typesDts)  // oe-exempt:20261027:test:
      expect(m, 'PS-25 漂移：pi-ai Usage 接口声明消失——复核 dist/types.d.ts 锚点').not.toBeNull()
      const body = m![0]
      for (const field of ['input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens'] as const) {
        expect(body, `Usage.${field} 必填 number 声明消失`).toMatch(new RegExp(`^\\s{4}${field}: number;$`, 'm'))
      }
    })

    it('pi-ai openai-completions：AssistantMessage 构造 model=model.id / provider=model.provider；responseModel 仅在 chunk.model≠请求 id 时设置', () => {
      // 构造点：流式 output 对象初始化（请求侧 id，非 provider 报告值）
      expect(
        openaiCompletions.includes('provider: model.provider,'),
        'PS-25 漂移：构造点 provider 不再取 model.provider——AssistantMessage.provider 语义变化，复核 PS-25',
      ).toBe(true)
      expect(
        openaiCompletions.includes('model: model.id,'),
        'PS-25 漂移：构造点 model 不再取 model.id——AssistantMessage.model 语义变化（这是「请求侧模型」裁定的承重锚点）',
      ).toBe(true)
      // responseModel 唯一赋值点：条件 chunk.model !== model.id（实际响应模型 ≠ 请求 id 才记录）
      const assign = /if \(typeof chunk\.model === "string" && chunk\.model\.length > 0 && chunk\.model !== model\.id\) \{\s*\n\s*output\.responseModel \|\|= chunk\.model;/.exec(openaiCompletions)
      expect(
        assign,
        'PS-25 漂移：responseModel 赋值条件改变（不再限定于 provider 报告模型≠请求 id）——responseModel 语义复核',
      ).not.toBeNull()
    })

    it('pi-agent-core agent-loop：turn_end.message = streamAssistantResponse 产物（正常路径恒 AssistantMessage）', () => {
      expect(
        agentLoop.includes('const message = await streamAssistantResponse('),
        'PS-25 漂移：turn 消息不再产自 streamAssistantResponse——复核 agent-loop.js',
      ).toBe(true)
      expect(
        /await emit\(\{ type: "turn_end", message, toolResults: \[\] \}\);/.test(agentLoop) &&
        /await emit\(\{ type: "turn_end", message, toolResults \}\);/.test(agentLoop),
        'PS-25 漂移：turn_end 发射点不再携带 streamAssistantResponse 的 message——复核 agent-loop.js 两个发射分支',
      ).toBe(true)
    })

    it('pi-agent-core handleRunFailure：失败路径合成 failureMessage 同 AssistantMessage 形态 + EMPTY_USAGE 全 0', () => {
      // EMPTY_USAGE：totalTokens=0 → taiji runtime 的 usage.totalTokens gate 丢弃失败 turn（不产 gen-stats 样本）
      const emptyUsage = /const EMPTY_USAGE = \{[\s\S]*?\};/.exec(agentCore)
      expect(emptyUsage, 'PS-25 漂移：EMPTY_USAGE 常量消失——复核 agent.js').not.toBeNull()
      expect(emptyUsage![0], 'EMPTY_USAGE.totalTokens 不再为 0——失败 turn 将穿过 runtime totalTokens gate，须重审 gen-stats 丢弃语义').toMatch(/totalTokens: 0/)
      // failureMessage：model/provider 取请求侧 state.model，usage = EMPTY_USAGE
      const failure = /const failureMessage = \{[\s\S]*?\n\s{8}\};/.exec(agentCore)
      expect(failure, 'PS-25 漂移：handleRunFailure.failureMessage 构造消失——复核 agent.js').not.toBeNull()
      const body = failure![0]
      expect(body, '失败路径 model 不再取 _state.model.id').toMatch(/model: this\._state\.model\.id,/)
      expect(body, '失败路径 provider 不再取 _state.model.provider').toMatch(/provider: this\._state\.model\.provider,/)
      expect(body, '失败路径 usage 不再是 EMPTY_USAGE').toMatch(/usage: EMPTY_USAGE,/)
      expect(
        agentCore.includes('await this.processEvents({ type: "turn_end", message: failureMessage, toolResults: [] });'),
        'PS-25 漂移：失败路径不再发射 turn_end——复核 agent.js handleRunFailure',
      ).toBe(true)
    })

    it('pi-coding-agent agent-session：turn_end 原样透传 listeners（仅 agent_end 附加 willRetry）', () => {
      expect(
        agentSession.includes('this._emit(event.type === "agent_end" ? { ...event, willRetry: this._willRetryAfterAgentEnd(event) } : event);'),
        'PS-25 漂移：_handleAgentEvent 的 listener 透传形态改变（turn_end 不再原样 _emit）——复核 agent-session.js',
      ).toBe(true)
      // 扩展事件形态（pi 1.0.0：_emitExtensionEvent 的 turn_end 分支改经 _dispatchTurnEndBoundary
      // → emitBoundary 下发，message 原样简写引用 + 新增 messageEntryId/toolResultEntryIds/outcome；
      // listener 面 _emit 透传不变，此为扩展订阅侧形态）
      const ext = /const boundary = await this\._extensionRunner\.emitBoundary\(\{\s*\n\s*type: "turn_end",\s*\n\s*turnIndex: this\._turnIndex,\s*\n\s*message,\s*\n\s*toolResults,\s*\n\s*messageEntryId,\s*\n\s*toolResultEntryIds,\s*\n\s*outcome: this\._lastActivityOutcome,/.exec(agentSession)
      expect(ext, 'PS-25 漂移：turn_end 扩展 boundary（emitBoundary）不再原样引用 message——扩展字段字段被重写/裁剪').not.toBeNull()
    })

    it('pi-coding-agent RPC 通路：toJsonEvent 非 message_update 原样返回 + rpc-mode 经其下发全部 session 事件', () => {
      expect(
        jsonEvent.includes('if (event.type !== "message_update") {'),
        'PS-25 漂移：toJsonEvent 的原样透传分支消失——turn_end RPC 下发形态改变，复核 modes/json-event.js',
      ).toBe(true)
      expect(
        /if \(event\.type !== "message_update"\) \{\s*\n\s*return event;/.test(jsonEvent),
        'PS-25 漂移：toJsonEvent 非 message_update 不再 return event 原样——AssistantMessage 附加字段可能在 RPC 下发时被裁剪',
      ).toBe(true)
      expect(
        rpcMode.includes('output(toJsonEvent(event));'),
        'PS-25 漂移：rpc-mode 不再经 toJsonEvent 下发 session 事件——复核 modes/rpc/rpc-mode.js subscribe 段',
      ).toBe(true)
    })

    // ── genstats-speed-llm-window 探针组：LLM 请求窗口时序契约（设计 §2.4 P1/P3①/P3②/P4）──
    // 函数体切片依据：dist 编译产物顶层函数以行首 `}` 收尾、agent.js 类方法以 4 空格 `}` 收尾，
    // 非贪婪切片在首个匹配收尾符处安全截断（同文件 PS-25 接口切片同范式）。
    const runLoopBody = /async function runLoop\([\s\S]*?\n\}/.exec(agentLoop)?.[0] ?? ''
    const streamBody = /async function streamAssistantResponse\([\s\S]*?\n\}/.exec(agentLoop)?.[0] ?? ''
    const handleFailureBody = /    async handleRunFailure\(error, aborted\) \{[\s\S]*?\n    \}/.exec(agentCore)?.[0] ?? ''

    describe('genstats-speed-llm-window 探针：LLM 请求窗口时序契约 P1/P3①/P3②/P4（静态断言）', () => {
      it('P1：成功路径 assistant message_end 先于 turn_end（流式收敛结构 + runLoop 直线序）', () => {
        expect(runLoopBody, 'P1 锚点漂移：runLoop 函数体切片为空——复核 agent-loop.js 结构').not.toBe('')
        expect(streamBody, 'P1 锚点漂移：streamAssistantResponse 函数体切片为空——复核 agent-loop.js 结构').not.toBe('')
        // ① 流式函数内不出现 turn_end：封窗信号必在流结束（message_end 已 emit）之后由 runLoop 发出
        expect(
          streamBody.includes('type: "turn_end"'),
          'P1 漂移：streamAssistantResponse 内部出现 turn_end emit——message_end 先于 turn_end 的窗口封闭契约破裂，复核 agent-loop.js',
        ).toBe(false)
        // ② 双收敛点（done/error case + for-await 循环后兜底）均以 message_end 为返回前最后动作
        const convergences = streamBody.match(/await emit\(\{ type: "message_end", message: finalMessage \}\);\s*\n\s*return finalMessage;/g) ?? []
        expect(
          convergences.length,
          'P1 漂移：流式收敛点不再以 message_end 为返回前最后 emit（done/error 收敛 + 循环后兜底应各一处）——复核 agent-loop.js streamAssistantResponse 收敛段',
        ).toBe(2)
        // ③ runLoop 直线序：streamAssistantResponse 调用（内部必以 message_end 收敛）先于成功路径 turn_end
        const callIdx = runLoopBody.indexOf('const message = await streamAssistantResponse(')
        const turnEndIdx = runLoopBody.indexOf('await emit({ type: "turn_end", message, toolResults })')
        expect(callIdx, 'P1 锚点漂移：streamAssistantResponse 调用点消失——复核 agent-loop.js runLoop').toBeGreaterThan(-1)
        expect(turnEndIdx, 'P1 锚点漂移：成功路径 turn_end(toolResults) 发射点消失——复核 agent-loop.js runLoop').toBeGreaterThan(-1)
        expect(
          callIdx < turnEndIdx,
          'P1 漂移：成功路径 turn_end 不再位于 streamAssistantResponse 之后——assistant message_end 先于 turn_end 的窗口封闭前提破裂，复核 agent-loop.js runLoop 直线序',
        ).toBe(true)
      })

      it('P3①：error/aborted 分支——真实 partial message 的 message_end（流内收敛）先于 turn_end(空工具结果) + return', () => {
        expect(streamBody, 'P3① 锚点漂移：streamAssistantResponse 函数体切片为空——复核 agent-loop.js 结构').not.toBe('')
        expect(runLoopBody, 'P3① 锚点漂移：runLoop 函数体切片为空——复核 agent-loop.js 结构').not.toBe('')
        // 流内 error 事件与 done 同 case：result() 闭包（pi 1.0.0：response.result() 包装
        // thinkingLevel 附加后返回）取真实 partial message 并 emit message_end 后返回
        expect(
          /case "done":\s*\n\s*case "error": \{\s*\n\s*const finalMessage = await result\(\);[\s\S]*?await emit\(\{ type: "message_end", message: finalMessage \}\);\s*\n\s*return finalMessage;/.test(streamBody),
          'P3① 漂移：流 error 事件不再收敛出真实 partial message 的 message_end——Esc 中断的「部分流窗口」样本前提破裂，复核 agent-loop.js case "error" 段',
        ).toBe(true)
        // runLoop 分支：stopReason error/aborted → finishTurn 钩子（pi 1.0.0 起失败轮也触发，
        // 扩展 boundary 可表决续跑）→ turn_end(toolResults:[]) → agent_end → return
        expect(
          /if \(message\.stopReason === "error" \|\| message\.stopReason === "aborted"\) \{\s*\n\s*lastCompletedTurn = \{\s*\n\s*message,\s*\n\s*toolResults: \[\],\s*\n\s*context: currentContext,\s*\n\s*newMessages,\s*\n\s*\};\s*\n\s*await config\.finishTurn\?\.\(lastCompletedTurn, signal\);\s*\n\s*await emit\(\{ type: "turn_end", message, toolResults: \[\] \}\);\s*\n\s*await emit\(\{ type: "agent_end", messages: newMessages \}\);\s*\n\s*return;/.test(runLoopBody),
          'P3① 漂移：error/aborted 分支不再是「finishTurn → turn_end(空工具结果) → agent_end → return」结构——复核 agent-loop.js',
        ).toBe(true)
      })

      it('P3②：handleRunFailure 合成四事件序（start→end→turn_end→agent_end）+ failureMessage 形态（assistant role/空 text/EMPTY_USAGE/stopReason 三元）', () => {
        expect(handleFailureBody, 'P3② 锚点漂移：handleRunFailure 方法体切片为空——复核 agent.js 结构').not.toBe('')
        const failure = /const failureMessage = \{[\s\S]*?\n\s{8}\};/.exec(handleFailureBody)
        expect(failure, 'P3② 漂移：failureMessage 构造消失——复核 agent.js handleRunFailure').not.toBeNull()
        const body = failure![0]
        expect(body, 'failureMessage.role 不再是 assistant').toMatch(/role: "assistant",/)
        expect(body, 'failureMessage.content 不再是空文本 text（合成 message_end 将携带非空内容）').toMatch(/content: \[\{ type: "text", text: "" \}\],/)
        expect(body, 'failureMessage.usage 不再引用 EMPTY_USAGE（runtime totalTokens gate 依赖其丢弃合成 turn 的样本）').toMatch(/usage: EMPTY_USAGE,/)
        expect(body, 'failureMessage.stopReason 不再是 aborted?"aborted":"error" 三元').toMatch(/stopReason: aborted \? "aborted" : "error",/)
        // 合成四事件：message_start → message_end → turn_end → agent_end 依次 processEvents
        const seq = [
          'await this.processEvents({ type: "message_start", message: failureMessage });',
          'await this.processEvents({ type: "message_end", message: failureMessage });',
          'await this.processEvents({ type: "turn_end", message: failureMessage, toolResults: [] });',
          'await this.processEvents({ type: "agent_end", messages: [failureMessage] });',
        ].map((s) => handleFailureBody.indexOf(s))
        for (const [i, idx] of seq.entries()) {
          expect(idx, `P3② 锚点漂移：合成事件 #${i + 1}（start/end/turn_end/agent_end）形态改变——复核 agent.js handleRunFailure`).toBeGreaterThan(-1)
        }
        expect(
          seq[0]! < seq[1]! && seq[1]! < seq[2]! && seq[2]! < seq[3]!,
          'P3② 漂移：合成四事件不再按 message_start → message_end → turn_end → agent_end 顺序发射——复核 agent.js handleRunFailure',
        ).toBe(true)
      })

      it('P4：内层循环每 turn 迭代恰一次 streamAssistantResponse 调用（调用点全文件唯一 + 内层 while 直线体）', () => {
        // 全文件唯一调用点（函数定义行无 await 前缀，不重复计数）
        const calls = agentLoop.match(/await streamAssistantResponse\(/g) ?? []
        expect(
          calls.length,
          'P4 漂移：streamAssistantResponse 调用点不再唯一——每 turn 恰一次 LLM 请求的 1:1 配对前提破裂，新口径将产「末窗口 × 全 turn tokens」静默偏高样本，复核 agent-loop.js',
        ).toBe(1)
        // 调用点位于 runLoop 内层 while 直线体：while 头 → turn_start/steering 注入 → 唯一流式调用（无条件执行）
        // pi 1.0.0：steering 注入循环头 = declareToolChanges 包裹（prepared + pending 合并注入）
        const whileIdx = runLoopBody.indexOf('while (hasMoreToolCalls || pendingMessages.length > 0) {')
        const steeringIdx = runLoopBody.indexOf('for (const message of declareToolChanges(currentContext, [...preparedMessages, ...pendingMessages])) {')
        const callIdx = runLoopBody.indexOf('const message = await streamAssistantResponse(')
        expect(whileIdx, 'P4 锚点漂移：内层 while 条件结构改变——复核 agent-loop.js runLoop').toBeGreaterThan(-1)
        expect(steeringIdx, 'P4 锚点漂移：steering 注入循环消失——复核 agent-loop.js runLoop').toBeGreaterThan(-1)
        expect(callIdx, 'P4 锚点漂移：streamAssistantResponse 调用点消失——复核 agent-loop.js runLoop').toBeGreaterThan(-1)
        expect(
          whileIdx < steeringIdx && steeringIdx < callIdx,
          'P4 漂移：steering 注入与流式调用的次序改变（设计前提：steering 只注入 user 消息、发生在 turn_start 与 streaming 之间，不产生 assistant message）——复核 agent-loop.js runLoop',
        ).toBe(true)
      })
    })
  },
)
});
}

// ======================================================================
// 合并来源：pi-semantics-filelog.test.ts
// ======================================================================
{
const PI_DIST = locatePiCodingAgentDist()
const mainJs = PI_DIST === null || PI_DIST === undefined ? '' : readFileSync(join(PI_DIST, 'main.js'), 'utf8')
const agentSession = PI_DIST === null || PI_DIST === undefined ? '' : readFileSync(join(PI_DIST, 'core', 'agent-session.js'), 'utf8')
const sessionManager = PI_DIST === null || PI_DIST === undefined ? '' : readFileSync(join(PI_DIST, 'core', 'session-manager.js'), 'utf8')
const rpcMode = PI_DIST === null || PI_DIST === undefined ? '' : readFileSync(join(PI_DIST, 'modes', 'rpc', 'rpc-mode.js'), 'utf8')
const extensionTypes = PI_DIST === null || PI_DIST === undefined ? '' : readFileSync(join(PI_DIST, 'core', 'extensions', 'types.d.ts'), 'utf8')
const imageProcess = PI_DIST === null || PI_DIST === undefined ? '' : readFileSync(join(PI_DIST, 'utils', 'image-process.js'), 'utf8')
const imageResize = PI_DIST === null || PI_DIST === undefined ? '' : readFileSync(join(PI_DIST, 'utils', 'image-resize.js'), 'utf8')
const PI_AGENT_CORE_DIST = locatePiDist('pi-agent-core', 'agent.js')
const agentLoop = PI_AGENT_CORE_DIST === null ? '' : readFileSync(join(PI_AGENT_CORE_DIST, 'agent-loop.js'), 'utf8')
// 并入自 pi-semantics-image-hint.test.ts（test-growth files 棘轮并簇，同探针家族同宿主；
// 2026-12-10 去重：原并入带来的重复声明组与本文件上方逐字重名致 PARSE_ERROR，删重复声明组，测试引用落原生段）

describe.skipIf(PI_DIST === null || PI_DIST === undefined)('filelog pi semantics', () => {
  it('public event dispatch precedes session persistence', () => {
    const handler = agentSession.slice(agentSession.indexOf('_handleAgentEvent = async'))
    const dispatch = handler.indexOf('await this._emitExtensionEvent(event)')
    const publicEmit = handler.indexOf('this._emit(event.type === "agent_end"')
    const persistence = handler.indexOf('// Handle session persistence')
    expect(dispatch).toBeGreaterThanOrEqual(0)
    expect(publicEmit).toBeGreaterThan(dispatch)
    expect(persistence).toBeGreaterThan(publicEmit)
  })

  it('message_end carries no entry id and is emitted before appendMessage', () => {
    const handler = agentSession.slice(agentSession.indexOf('_handleAgentEvent = async'))
    const persistence = handler.indexOf('// Handle session persistence')
    const messageEnd = handler.indexOf('if (event.type === "message_end")', persistence)
    const appendMessage = handler.indexOf('this.sessionManager.appendMessage(event.message)', messageEnd)
    const publicEmit = handler.indexOf('this._emit(event.type === "agent_end"')
    expect(messageEnd).toBeGreaterThan(persistence)
    expect(appendMessage).toBeGreaterThan(messageEnd)
    expect(publicEmit).toBeLessThan(messageEnd)
    expect(handler.slice(publicEmit, messageEnd)).not.toContain('entryId')
  })

  it('pi entry_appended is not emitted by ordinary message persistence', () => {
    const emits = [...agentSession.matchAll(/_emit\(\{ type: "entry_appended", entry \}\)/g)]
    expect(emits).toHaveLength(6)
    for (const emit of emits) {
      const context = agentSession.slice(Math.max(0, (emit.index ?? 0) - 400), (emit.index ?? 0) + 200)
      expect(context).not.toContain('appendMessage(')
    }
    expect(agentSession).toContain('appendCustomMessageEntry(event.message.customType')
    expect(agentSession).toContain('appendContextEdit(targetId, null)')
  })

  it('message persistence appends synchronously before returning the entry id', () => {
    const append = sessionManager.slice(sessionManager.indexOf('appendMessage(message) {'))
    const method = append.slice(0, append.indexOf('\n    /**', 1))
    expect(method).toContain('this._appendEntry(entry)')
    expect(method).toContain('return entry.id')
    const persist = sessionManager.slice(sessionManager.indexOf('_persist(entry) {'))
    const body = persist.slice(0, persist.indexOf('\n    _appendEntry', 1))
    expect(body).toContain('appendFileSync(this.sessionFile, `${JSON.stringify(entry)}\\n`)')
    expect(body).not.toMatch(/await\s+append/)
  })

  it('tree navigation is exposed only through extension command context', () => {
    expect(rpcMode).not.toMatch(/case\s+["']navigate/)
    expect(rpcMode).toContain('navigateTree: async')
    expect(extensionTypes).toContain('navigateTree(targetId: string')
  })
})

// PS-110：abort 早于流 start 时占位气泡恒建（chat-log turn-stopped 投影守卫前提）。
// 消费点见 packages/core/src/domain/chat/effects/notice-record.ts；既有人读锚点
// docs/chat-log/fact-check.parts/A.md L20（agent-loop.js:316-319）。
// ── PS-109（并入自 pi-semantics-image-hint.test.ts）─────────────────────────
// PS-109 pi 图片归一化提示的语义锁（test-growth files 棘轮并簇并入，锚点与断言原样保留）。
describe.skipIf(PI_DIST === null)('PS-109 pi 图片归一化提示', () => {
  it('hints 追加面 = 非流式起始消息（before_agent_start 之后）+ 排队投递点；prompt() 本体不再内联归一化', () => {
    const prompt = methodWindow(agentSession, 'async prompt(text, options) {')
    expect(prompt, 'PS-109 漂移：prompt() 方法消失/改签名——复核 PS-109 锚点 dist/core/agent-session.js').not.toBe('')
    expect(prompt, 'PS-109 漂移：归一化回到 prompt() 内联（1.0.0 形态）——复核 PS-109 两路径锚点').not.toContain(
      '_normalizePromptImages',
    )
    const prepareRun = methodWindow(agentSession, 'async _prepareRun(trigger) {')
    const beforeAgentStart = prepareRun.indexOf('await this._extensionRunner.emitBeforeAgentStart(trigger')
    const normalizeIdx = prepareRun.indexOf('await this._normalizePromptImages(trigger.images)')
    const appendIdx = prepareRun.indexOf('normalized.hints.length > 0')
    expect(beforeAgentStart, 'PS-109 漂移：before_agent_start 调用点消失').toBeGreaterThanOrEqual(0)
    expect(normalizeIdx, 'PS-109 漂移：_prepareRun 内归一化调用点消失').toBeGreaterThan(beforeAgentStart)
    expect(appendIdx, 'PS-109 漂移：hints 尾附 trigger.prompt 的形态消失').toBeGreaterThan(normalizeIdx)
    const handler = methodWindow(agentSession, '_handleAgentEvent = async (event) => {')
    const queuedNormalize = handler.indexOf('await this._normalizeQueuedMessageImages(event.message)')
    const extEmit = handler.indexOf('await this._emitExtensionEvent(event)')
    expect(queuedNormalize, 'PS-109 漂移：排队消息投递点归一化消失——复核 _handleAgentEvent 锚点').toBeGreaterThan(0)
    expect(queuedNormalize, 'PS-109 漂移：排队归一化挪到事件分发之后（事件与持久化会看到未改写正文）').toBeLessThan(extEmit)
  })

  it('_normalizePromptImages 收集 processImage 的 hints', () => {
    const method = methodWindow(agentSession, 'async _normalizePromptImages(images) {')
    expect(method, 'PS-109 漂移：_normalizePromptImages 方法消失/改名').not.toBe('')
    expect(method).toContain('processImage(')
    expect(method).toContain('hints.push(processed.message)')
    expect(method).toContain('hints.push(...processed.hints)')
  })

  it('提示文案由 image-process 的 conversionHint / formatDimensionNote 产出', () => {
    expect(imageProcess, 'PS-109 漂移：processImage 不再合并 formatDimensionNote').toContain('formatDimensionNote(resized)')
    expect(
      imageResize,
      'PS-109 漂移：formatDimensionNote 文案改形（[Image: original …] 前缀兜底依赖该形态）——复核 PS-109',
    ).toContain('`[Image: original ${result.originalWidth}x${result.originalHeight}, displayed at ${result.width}x${result.height}.')
  })

  it('steer / followUp 排队入列路径不做图片归一化（归一化在投递点 _handleAgentEvent）', () => {
    const steer = methodWindow(agentSession, 'async _queueSteer(text, images) {')
    const followUp = methodWindow(agentSession, 'async _queueFollowUp(text, images) {')
    expect(steer, 'PS-109 漂移：_queueSteer 方法消失/改名').not.toBe('')
    expect(followUp, 'PS-109 漂移：_queueFollowUp 方法消失/改名').not.toBe('')
    expect(steer).not.toContain('_normalizePromptImages')
    expect(followUp).not.toContain('_normalizePromptImages')
  })
})

// PS-110：abort 早于流 start 时占位气泡恒建（chat-log turn-stopped 投影守卫前提）。
// 消费点见 packages/core/src/domain/chat/effects/notice-record.ts；既有人读锚点
// docs/chat-log/fact-check.parts/A.md L20（agent-loop.js:316-319）。
describe.skipIf(PI_AGENT_CORE_DIST === null)('pi-agent-core streamAssistantResponse 无 partial 收敛（PS-110）', () => {
  it('done/error 分支：无 partial 时先 emit message_start{finalMessage} 再 message_end', () => {
    const branch = agentLoop.slice(agentLoop.indexOf('case "done":'))
    const finalMessage = branch.indexOf('const finalMessage = await result()')
    const noPartialGuard = branch.indexOf('if (!addedPartial) {', finalMessage)
    const startEmit = branch.indexOf('type: "message_start", message: { ...finalMessage }', noPartialGuard)
    const endEmit = branch.indexOf('type: "message_end", message: finalMessage', noPartialGuard)
    expect(finalMessage, 'PS-110 漂移：done/error 分支的 finalMessage 取值消失——复核 agent-loop.js').toBeGreaterThanOrEqual(0)
    expect(noPartialGuard, 'PS-110 漂移：done/error 分支不再以 !addedPartial 守卫 message_start——占位气泡恒建前提破裂').toBeGreaterThan(finalMessage)
    expect(startEmit, 'PS-110 漂移：无 partial 时不再补发 message_start{finalMessage}').toBeGreaterThan(noPartialGuard)
    expect(endEmit, 'PS-110 漂移：message_end 不再位于补发 message_start 之后').toBeGreaterThan(startEmit)
  })

  it('循环后兜底路径：addedPartial=false 的 else 分支同样先 emit message_start 再 message_end', () => {
    const fallback = agentLoop.slice(agentLoop.lastIndexOf('const finalMessage = await result();'))
    const partialGuard = fallback.indexOf('if (addedPartial) {')
    const elseBranch = fallback.indexOf('else {', partialGuard)
    const startEmit = fallback.indexOf('type: "message_start", message: { ...finalMessage }', elseBranch)
    const endEmit = fallback.indexOf('type: "message_end", message: finalMessage', startEmit)
    expect(partialGuard, 'PS-110 漂移：兜底路径不再以 addedPartial 分叉——复核 agent-loop.js').toBeGreaterThanOrEqual(0)
    expect(elseBranch, 'PS-110 漂移：兜底路径的 else（无 partial）分支消失').toBeGreaterThan(partialGuard)
    expect(startEmit, 'PS-110 漂移：兜底路径无 partial 时不再补发 message_start{finalMessage}').toBeGreaterThan(elseBranch)
    expect(endEmit, 'PS-110 漂移：message_end 不再位于补发 message_start 之后').toBeGreaterThan(startEmit)
  })
})

// PS-109：pi 图片归一化提示语义（原 pi-semantics-image-hint.test.ts，dev-merge 质量门并簇）。
// PS-117：--session <不存在绝对路径> 新建并保留显式路径（宿主派发即知 sessionFile 的语义锚）。
// 消费方：subagent-core createRegisteredRecord 生成 <sessionsDir>/<subagentId>.jsonl →
// ctx.sessionFile → pi-subagent-cli spawn-args 组装 --session <path>（fresh run）。
describe.skipIf(PI_DIST === null || PI_DIST === undefined)('PS-117 --session 显式路径新建并保留', () => {
  it('resolveSessionPath：路径形态参数按 path 直通 resolvePath（含 / \\ 或 .jsonl 后缀）', () => {
    const start = mainJs.indexOf('async function resolveSessionPath(sessionArg, cwd, sessionDir) {')
    expect(start, 'PS-117 漂移：resolveSessionPath 函数消失/改名——复核 PS-117 锚点 dist/main.js').toBeGreaterThanOrEqual(0)
    const win = mainJs.slice(start, start + 1400)
    expect(win, 'PS-117 漂移：路径判定分支消失（--session 可能被当 session id 前缀解析）').toContain(
      'sessionArg.includes("/") || sessionArg.includes("\\\\") || sessionArg.endsWith(".jsonl")',
    )
    expect(win, 'PS-117 漂移：path 分支不再直通 resolvePath(sessionArg, cwd)').toContain(
      'return { type: "path", path: resolvePath(sessionArg, cwd) }',
    )
  })

  it('createSessionManager --session path 分支 → openSessionOrExit → SessionManager.open(path, sessionDir)', () => {
    const openStart = mainJs.indexOf('function openSessionOrExit(path, sessionDir) {')
    expect(openStart, 'PS-117 漂移：openSessionOrExit 消失/改名').toBeGreaterThanOrEqual(0)
    expect(mainJs.slice(openStart, openStart + 400)).toContain('return SessionManager.open(path, sessionDir);')
    const createStart = mainJs.indexOf('export async function createSessionManager(parsed, cwd, sessionDir, settingsManager) {')
    expect(createStart, 'PS-117 漂移：createSessionManager 消失/改名').toBeGreaterThanOrEqual(0)
    const win = mainJs.slice(createStart, createStart + 5000)
    expect(win, 'PS-117 漂移：--session path 分支不再走 openSessionOrExit(resolved.path, sessionDir)').toContain(
      'return openSessionOrExit(resolved.path, sessionDir);',
    )
  })

  it('_setSessionFile 不存在路径分支：newSession() 后回填 sessionFile = explicitPath（保留显式路径）', () => {
    const win = methodWindow(sessionManager, '_setSessionFile(sessionFile, preloadedFileEntries) {')
    expect(win, 'PS-117 漂移：_setSessionFile 方法消失/改签名——复核 session-manager.js').not.toBe('')
    expect(
      win,
      'PS-117 漂移：不存在路径分支不再保留 explicitPath（--session <path> 的落点会被 newSession 时间戳文件名取代）',
    ).toMatch(/else \{\s*const explicitPath = this\.sessionFile;\s*this\.newSession\(\);\s*this\.sessionFile = explicitPath;/)
  })

  it('newSession 文件名带 timestamp+sessionId（--session-id 无法预知路径，必须用 --session 绝对路径）', () => {
    const win = methodWindow(sessionManager, 'newSession(options) {')
    expect(win, 'PS-117 漂移：newSession 方法消失/改名').not.toBe('')
    expect(win).toContain('const fileTimestamp = timestamp.replace(/[:.]/g, "-");')
    expect(win).toContain('this.sessionFile = join(this.getSessionDir(), `${fileTimestamp}_${this.sessionId}.jsonl`);')
  })

  it('_persist 首写延迟门控：!flushed 且无 user/assistant 消息时早退（首条消息前文件不存在，读侧须容忍）', () => {
    const win = methodWindow(sessionManager, '_persist(entry) {')
    expect(win, 'PS-117 漂移：_persist 方法消失/改名').not.toBe('')
    expect(win).toContain('if (!this.flushed) {')
    expect(win).toContain('if (!this._hasConversation())')
    // 首写前父目录可新建（openSync "wx" 前先 mkdirSync recursive）——宿主预写的
    // <sessionsDir>/<subagentId>.jsonl 父目录在 pi 首次 flush 前可能不存在（
    // --session 显式路径的父目录由 pi 侧建，宿主只生成路径字符串）。
    expect(win, 'PS-117 漂移：首写不再确保父目录在（父目录缺失 → openSync "wx" ENOENT）').toContain(
      'mkdirSync(dirname(this.sessionFile), { recursive: true });',
    )
    expect(win).toContain('const fd = openSync(this.sessionFile, "wx");')
  })
})

// 依据锚点与消费方见 docs/pi-semantics.json PS-109 条目（guard 指向本文件）。
describe.skipIf(PI_DIST === null || PI_DIST === undefined)('PS-109 pi 图片归一化提示', () => {
  it('hints 追加面 = 非流式起始消息（before_agent_start 之后）+ 排队投递点；prompt() 本体不再内联归一化', () => {
    const prompt = methodWindow(agentSession, 'async prompt(text, options) {')
    expect(prompt, 'PS-109 漂移：prompt() 方法消失/改签名——复核 PS-109 锚点 dist/core/agent-session.js').not.toBe('')
    expect(prompt, 'PS-109 漂移：归一化回到 prompt() 内联（1.0.0 形态）——复核 PS-109 两路径锚点').not.toContain(
      '_normalizePromptImages',
    )
    const prepareRun = methodWindow(agentSession, 'async _prepareRun(trigger) {')
    const beforeAgentStart = prepareRun.indexOf('await this._extensionRunner.emitBeforeAgentStart(trigger')
    const normalizeIdx = prepareRun.indexOf('await this._normalizePromptImages(trigger.images)')
    const appendIdx = prepareRun.indexOf('normalized.hints.length > 0')
    expect(beforeAgentStart, 'PS-109 漂移：before_agent_start 调用点消失').toBeGreaterThanOrEqual(0)
    expect(normalizeIdx, 'PS-109 漂移：_prepareRun 内归一化调用点消失').toBeGreaterThan(beforeAgentStart)
    expect(appendIdx, 'PS-109 漂移：hints 尾附 trigger.prompt 的形态消失').toBeGreaterThan(normalizeIdx)
    const handler = methodWindow(agentSession, '_handleAgentEvent = async (event) => {')
    const queuedNormalize = handler.indexOf('await this._normalizeQueuedMessageImages(event.message)')
    const extEmit = handler.indexOf('await this._emitExtensionEvent(event)')
    expect(queuedNormalize, 'PS-109 漂移：排队消息投递点归一化消失——复核 _handleAgentEvent 锚点').toBeGreaterThan(0)
    expect(queuedNormalize, 'PS-109 漂移：排队归一化挪到事件分发之后（事件与持久化会看到未改写正文）').toBeLessThan(extEmit)
  })

  it('_normalizePromptImages 收集 processImage 的 hints', () => {
    const method = methodWindow(agentSession, 'async _normalizePromptImages(images) {')
    expect(method, 'PS-109 漂移：_normalizePromptImages 方法消失/改名').not.toBe('')
    expect(method).toContain('processImage(')
    expect(method).toContain('hints.push(processed.message)')
    expect(method).toContain('hints.push(...processed.hints)')
  })

  it('提示文案由 image-process 的 conversionHint / formatDimensionNote 产出', () => {
    expect(imageProcess, 'PS-109 漂移：processImage 不再合并 formatDimensionNote').toContain('formatDimensionNote(resized)')
    expect(
      imageResize,
      'PS-109 漂移：formatDimensionNote 文案改形（[Image: original …] 前缀兜底依赖该形态）——复核 PS-109',
    ).toContain('`[Image: original ${result.originalWidth}x${result.originalHeight}, displayed at ${result.width}x${result.height}.')
  })

  it('steer / followUp 排队入列路径不做图片归一化（归一化在投递点 _handleAgentEvent）', () => {
    const steer = methodWindow(agentSession, 'async _queueSteer(text, images) {')
    const followUp = methodWindow(agentSession, 'async _queueFollowUp(text, images) {')
    expect(steer, 'PS-109 漂移：_queueSteer 方法消失/改名').not.toBe('')
    expect(followUp, 'PS-109 漂移：_queueFollowUp 方法消失/改名').not.toBe('')
    expect(steer).not.toContain('_normalizePromptImages')
    expect(followUp).not.toContain('_normalizePromptImages')
  })
})
}

// ======================================================================
// ← src/infra/pi/__tests__/pi-semantics-prompt-template-golden.test.ts（PS-119 提示模板镜像对拍；顶层 pi → pi_m1 避重名）
// ======================================================================
type PiPromptTemplatesModule_m1 = {
  parseCommandArgs(argsString: string): string[]
  substituteArgs(content: string, args: string[]): string
}

let pi_m1: PiPromptTemplatesModule_m1

beforeAll(async () => {
  const dist = locatePiCodingAgentDist()
  if (dist === null) throw new Error('pi-coding-agent dist not found — cannot run the prompt-template parity check')
  pi_m1 = (await import(pathToFileURL(join(dist, 'core', 'prompt-templates.js')).href)) as PiPromptTemplatesModule_m1
})

/** 参数解析语料：引号成组 / 未闭合引号 / 转义引号 / 空引号 token / 混合空白。 */
const ARGS_CORPUS: readonly string[] = [
  '',
  '   ',
  'a b c',
  '"a b" c',
  "'a b' c",
  '"" \'\' x',
  'a "unclosed quote',
  '"say \\"hi\\"" tail',
  'a\'b c\'d e',
  'one\ttwo  three',
  '  leading and trailing  ',
  '"nested \'quote\'" z',
  '\\"escaped\\" plain',
]

/** 替换语料：位置 / 全参 / 缺省值 / 切片 / 未命中 / 边界索引。 */
const SUBSTITUTE_CORPUS: readonly string[] = [
  'Hello $1 and ${1:-fallback}',
  '[$ARGUMENTS] [${@:-none}]',
  'slice ${@:2} tail',
  'slice ${@:2:2} tail',
  'slice ${@:0} tail',
  '${2:-d2} / ${5:-d5}',
  'plain $1$2',
  '$0 $99',
  'no placeholders here',
  '${ARGUMENTS:-empty}',
]

const ARGS_CASES: readonly string[][] = [[], ['world'], ['x', 'y'], ['x', 'y', 'z'], ['a b', 'c']]

describe('提示模板镜像对拍 pi 实装 dist/core/prompt-templates.js', () => {
  it('parseCommandArgs：语料逐条与 pi 实装同输出', () => {
    for (const input of ARGS_CORPUS) {
      expect(parseCommandArgs(input), `parseCommandArgs(${JSON.stringify(input)})`).toEqual(
        pi_m1.parseCommandArgs(input),
      )
    }
  })

  it('substituteArgs：模板 × 参数集逐条与 pi 实装同输出', () => {
    for (const template of SUBSTITUTE_CORPUS) {
      for (const args of ARGS_CASES) {
        expect(
          substituteArgs(template, args),
          `substituteArgs(${JSON.stringify(template)}, ${JSON.stringify(args)})`,
        ).toBe(pi_m1.substituteArgs(template, args))
      }
    }
  })
})
