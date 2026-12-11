// src/__tests__/no-ask-intercept.test.ts
//
// no-ask 全托管拦截（E24/F21）SDK 契约单测：schedule 工具 execute 顶部单点拦截——
// agent 自建定时任务形成无人监督的自唤醒链（ADR-0190 白名单④限定用户显式创建），
// 激活时不建任务、固定中文文案正常返回（软拦截：非 throw / 非 error）；schedule_control
// 不拦（查询/停用非自建链）；非激活回落原直建路径。
//
// mock 型逻辑测试（TEST-STRATEGY 单测层）：slot 注入控制 isNoAskActive（globalThis
// Symbol slot；注入形态同 permission no-ask-gate.test.ts），任务库 FS 哑化（scheduler-store
// mock 协议，同 sdk-contract.test.ts 布景），不触碰真实 fs/network。
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
	isNoAskActive,
	NO_ASK_INTERCEPT_GUIDANCE,
	NO_ASK_INTERCEPT_TEXT,
	NO_ASK_SLOT_KEY,
} from '@zhushanwen/extension-protocol'
import { writeSchedulerStore } from '@zhushanwen/extension-protocol/scheduler-store'

// 任务库 FS 哑化（同 sdk-contract.test.ts）：session_start 推导 store 路径并读盘，
// mock 协议 store 模块使装配零 FS 副作用（missing = 空任务集，等价新 session）。
vi.mock('@zhushanwen/extension-protocol/scheduler-store', () => ({
	schedulerStoreFilePath: () => '/sched-test-store/sess.json',
	readSchedulerStore: () => ({ kind: 'missing' }),
	writeSchedulerStore: vi.fn(),
}))

import schedulerExtension from '../index.js'

/** 注入 no-ask 谓词 slot（goal 扩展在生产挂闭包，测试直接置函数）。 */
function setNoAsk(active: boolean): void {
	Reflect.set(globalThis, NO_ASK_SLOT_KEY, () => active)
}

afterEach(() => {
	Reflect.deleteProperty(globalThis, NO_ASK_SLOT_KEY)
})

interface CapturedTool {
	name: string
	execute: (...args: unknown[]) => Promise<{
		content: { type: string; text: string }[]
		details: unknown
		isError?: boolean
	}>
}

function createMockPi(): {
	pi: ExtensionAPI
	tools: CapturedTool[]
	events: Map<string, (...args: unknown[]) => void>
} {
	const tools: CapturedTool[] = []
	const events = new Map<string, (...args: unknown[]) => void>()
	const pi = {
		registerTool: (tool: CapturedTool) => tools.push(tool),
		registerCommand: () => {},
		on: (event: string, handler: (...args: unknown[]) => void) => events.set(event, handler),
		sendMessage: vi.fn(),
		appendEntry: vi.fn(),
	} as unknown as ExtensionAPI
	return { pi, tools, events }
}

/** 最小 fakeCtx（覆盖 session_start / refreshWidget 读到的字段，同 sdk-contract.test.ts）。 */
function createFakeCtx(): ExtensionContext {
	return {
		cwd: '/test',
		isIdle: () => true,
		hasPendingMessages: () => false,
		ui: { setWidget: vi.fn() },
		sessionManager: {
			getSessionId: () => 'sess-no-ask',
			getSessionFile: () => '/test/session.json',
		},
	} as unknown as ExtensionContext
}

/** 装配 + 触发 session_start（service 就绪，等价正常会话），返回 schedule / schedule_control 两工具 */
async function setupStarted() {
	const { pi, tools, events } = createMockPi()
	schedulerExtension(pi)
	const fakeCtx = createFakeCtx()
	await events.get('session_start')!({ type: 'session_start', reason: 'startup' }, fakeCtx)
	const schedule = tools.find((t) => t.name === 'schedule')!
	const control = tools.find((t) => t.name === 'schedule_control')!
	return { schedule, control, fakeCtx }
}

const INTERCEPT_TEXT =
	`${NO_ASK_INTERCEPT_TEXT}\n${NO_ASK_INTERCEPT_GUIDANCE}\n` +
	'全托管下不创建定时任务（无人监督的自唤醒链）；确需定时任务，请说明需求引导用户以 /schedule 命令显式创建。'

// ── ① 激活：schedule 软拦截 ────────────────────────────

describe('no-ask 激活：schedule 拦截（E24/F21）', () => {
	it('激活 → 固定文案正常返回（details.summary 置位），不建任务、不触 service', async () => {
		setNoAsk(true)
		expect(isNoAskActive()).toBe(true)
		const { schedule } = await setupStarted()

		const res = await schedule.execute('call-1', { prompt: 'check build', schedule: '5m' }, undefined, undefined, createFakeCtx())

		// 软拦截：正常返回（非 throw / 非 error——不进工具报错审计），文案 = 单源原文 + 本点行动指引
		expect(res.isError).toBeFalsy()
		expect(res.content[0].text).toBe(INTERCEPT_TEXT)
		expect(res.details).toEqual({ summary: NO_ASK_INTERCEPT_TEXT })
		// 不建任务：拦截在 getService/handleSchedule 之前，任务库零写入
		expect(writeSchedulerStore).not.toHaveBeenCalled()
	})
})

// ── ② 计划内不拦点：schedule_control 不拦 ──────────────

describe('no-ask 激活：schedule_control 不拦（查询/停用非自建链）', () => {
	it('激活 + schedule_control list → 正常查询路径返回，无拦截文案', async () => {
		setNoAsk(true)
		const { control } = await setupStarted()

		const res = await control.execute('call-1', { action: 'list' }, undefined, undefined, createFakeCtx())

		expect(res.isError).toBeFalsy()
		expect(res.content[0].text).toBe('No scheduled tasks.')
		expect(res.content[0].text).not.toContain(NO_ASK_INTERCEPT_TEXT)
	})
})

// ── ③ 非激活：回落原直建路径 ──────────────────────────

describe('no-ask 非激活：schedule 回落原直建路径（fail-open）', () => {
	it('slot 显式 false → 照常建任务，details.summary 为任务摘要（非拦截形状）', async () => {
		setNoAsk(false)
		const { schedule } = await setupStarted()

		const res = await schedule.execute('call-1', { prompt: 'check build', schedule: '5m' }, undefined, undefined, createFakeCtx())

		expect(res.isError).toBeFalsy()
		expect(res.content[0].text).toContain('Task "check build"')
		const details = res.details as { summary?: string }
		expect(details.summary).toBeTruthy()
		expect(details.summary).not.toBe(NO_ASK_INTERCEPT_TEXT)
		// 建任务落盘：store 写入被触达（原路径副作用未变）
		expect(writeSchedulerStore).toHaveBeenCalled()
	})

	it('slot 缺席（goal 扩展被禁用）→ 同样 fail-open 建任务', async () => {
		// 不注入 slot：isNoAskActive 读缺席 slot 且无 SUBAGENT env → false
		expect(isNoAskActive()).toBe(false)
		const { schedule } = await setupStarted()

		const res = await schedule.execute('call-2', { prompt: 'ping', schedule: '1h' }, undefined, undefined, createFakeCtx())

		expect(res.content[0].text).toContain('Task "ping"')
	})
})
