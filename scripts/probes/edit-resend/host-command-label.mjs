#!/usr/bin/env node
/**
 * B11 探针：`__taiji_nav__` handler 的 label 闭集（edit-resend acceptance B11 行）。
 *
 * 轻量形态：记录调用的 pi 对象驱动真实 registerHostCommands（host-internals TS 源码
 * 经 tsx 直 import，E-26），替代的真机路径 = 真实 pi 上手敲内部命令传非法 label（无法
 * 在自动探针内稳定注入）。四哨兵（acceptance 断言清单 B11 行为准）：
 *   LABEL_CLOSED_SET_ENFORCED  非闭集 label → 抛错且 navigateTree 未被调用
 *   DEFAULT_LABEL_REVOKED      缺省（无第二参）→ label taiji:revoked
 *   EDIT_LABEL_PASSTHROUGH     taiji:edited → label 透传且 summarize:false
 *   NAV_PROMISE_CHAINED        handler 返回 promise 在 navigateTree settle 前不 settle
 *
 * 运行（acceptance B11 命令，cwd = extensions/taiji/host-internals）：
 *   pnpm --filter @zhushanwen/pi-host-internals exec tsx ../../../scripts/probes/edit-resend/host-command-label.mjs
 *
 * 退出码契约：0 = 四哨兵全 PASS；1 = 任一 FAIL（逐条输出后统一退出）。
 */
import { pathToFileURL } from 'node:url'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const hostCommandsTs = resolve(here, '..', '..', '..', 'extensions', 'taiji', 'host-internals', 'src', 'host-commands.ts')
const { registerHostCommands } = await import(pathToFileURL(hostCommandsTs).href)

const results = []
function check(id, ok, detail) {
  results.push({ id, ok: !!ok })
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'} ${id} ${typeof detail === 'string' ? detail : JSON.stringify(detail)}\n`)
}
function info(id, detail) {
  process.stdout.write(`INFO ${id} ${typeof detail === 'string' ? detail : JSON.stringify(detail)}\n`)
}

/** Proxy 假体 pi：捕获 registerCommand 注册点（agent-ext.test.ts 同款 harness，脚本化形态）。 */
function createHarness() {
  const commands = new Map()
  const pi = new Proxy({}, {
    get(_target, prop) {
      if (prop === 'registerCommand') {
        return (name, def) => {
          commands.set(name, def)
        }
      }
      return () => undefined
    },
  })
  return { commands, pi }
}

/** 记录调用的 navigateTree ctx：calls 收集 (targetId, options)，gate 可换手控 deferred。 */
function createRecordingCtx() {
  const calls = []
  let gate = Promise.resolve({ cancelled: false })
  return {
    calls,
    ctx: {
      cwd: process.cwd(),
      getSystemPrompt: () => '',
      navigateTree: (targetId, options) => {
        calls.push({ targetId, options })
        return gate
      },
    },
    setGate: (p) => { gate = p },
  }
}

const harness = createHarness()
registerHostCommands(harness.pi)
const nav = harness.commands.get('__taiji_nav__')
if (nav === undefined) {
  process.stdout.write('FAIL __taiji_nav__ not registered by registerHostCommands\n')
  process.exit(1)
}
info('registered', [...harness.commands.keys()])

// ── LABEL_CLOSED_SET_ENFORCED：非闭集 label → 抛错且 navigateTree 未被调用 ──
{
  const { calls, ctx } = createRecordingCtx()
  let threw = ''
  try {
    await nav.handler('a1b2c3d4 not-a-label', ctx)
  } catch (err) {
    threw = err instanceof Error ? err.message : String(err)
  }
  check(
    'LABEL_CLOSED_SET_ENFORCED',
    threw.includes('label') && threw.includes('taiji:edited') && calls.length === 0,
    threw || 'no throw',
  )
}

// ── DEFAULT_LABEL_REVOKED：缺省（无第二参）→ label taiji:revoked ──
{
  const { calls, ctx } = createRecordingCtx()
  await nav.handler('a1b2c3d4', ctx)
  const call = calls[0]
  const ok = calls.length === 1
    && call.targetId === 'a1b2c3d4'
    && call.options.summarize === false
    && call.options.label === 'taiji:revoked'
  check('DEFAULT_LABEL_REVOKED', ok, call ?? 'no call')
}

// ── EDIT_LABEL_PASSTHROUGH：taiji:edited 透传且 summarize:false ──
{
  const { calls, ctx } = createRecordingCtx()
  // 尾随空格形态：pi 原样余串不 trim，handler trim + split 消化（E-02 P-args 同形态）
  await nav.handler('b2c3d4e5 taiji:edited  ', ctx)
  const call = calls[0]
  const ok = calls.length === 1
    && call.targetId === 'b2c3d4e5'
    && call.options.summarize === false
    && call.options.label === 'taiji:edited'
  check('EDIT_LABEL_PASSTHROUGH', ok, call ?? 'no call')
}

// ── NAV_PROMISE_CHAINED：手控 deferred——handler 的 promise 在 navigateTree settle 前不 settle ──
{
  let resolveNav
  const sentinel = new Promise((resolve) => { resolveNav = resolve })
  const probe = createHarness()
  registerHostCommands(probe.pi)
  const def = probe.commands.get('__taiji_nav__')
  const returned = def.handler('c3d4e5f6', {
    cwd: process.cwd(),
    getSystemPrompt: () => '',
    navigateTree: () => sentinel,
  })
  const isPromise = returned instanceof Promise
  let handlerSettled = false
  if (isPromise) returned.then(() => { handlerSettled = true }, () => { handlerSettled = true })
  // 泵微任务：给「async 无 await 体」形态先 settle 的机会（agent-ext.test.ts 判别同款）
  await Promise.resolve()
  await Promise.resolve()
  const heldBeforeNav = handlerSettled === false
  resolveNav({ cancelled: false })
  await returned
  check('NAV_PROMISE_CHAINED', isPromise && heldBeforeNav && handlerSettled, `promise=${isPromise} heldBeforeNav=${heldBeforeNav}`)
}

const failed = results.filter((r) => !r.ok)
process.stdout.write(`SUMMARY ${results.length - failed.length}/${results.length} sentinels pass\n`)
process.exit(failed.length > 0 ? 1 : 0)
