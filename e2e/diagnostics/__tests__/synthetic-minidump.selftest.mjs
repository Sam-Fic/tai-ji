#!/usr/bin/env node
/**
 * e2e/diagnostics/__tests__/synthetic-minidump.selftest.mjs —— 合成 minidump 夹具
 * 生成函数自检（node 直跑，e2e 域资产形态：e2e/** 不入 vitest 收集，playwright 只收
 * *.spec.ts，本脚本按需 `node --import tsx <本文件>` 执行）。
 *
 * 两层断言：
 *  ① 夹具层（零 import）：两种形态 buffer 的关键字节结构——形态 A 的 [u32 keyLen] 前缀、
 *     key 终止符、4 字节对齐 pad；形态 B 的行边界 k=v。
 *  ② 契约层（tsx import 真实 parseMinidumpAnnotations）：两种 buffer 各自解析回填，
 *     与夹具 expect 逐字段一致（P-07-2 的验收判据：夹具对齐真实 dump 形态 A 布局，
 *     且解析不走文本回退——形态 A 的 onFallback 不得触发）。
 *
 * exit 0 = SELFTEST_OK；任一断言失败非零退出。fs 触点只在 os.tmpdir()。
 */
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildAlignedMinidump, buildTextMinidump } from '../synthetic-minidump.mjs'

const t17Stack = 'at probe-t17 (fake.js:7:1)'
const args = { ptype: 'renderer', pid: process.pid, oomLocation: 'heap:InlineAllocator:0xdead', oomStack: t17Stack }

// ── ① 夹具层：字节结构 ─────────────────────────────────────────────────────
const aligned = buildAlignedMinidump({ ...args, padByte: 0xAB })
assert.ok(aligned.buffer.subarray(0, 4).toString('utf8') === 'MDMP', '形态 A 以 MDMP 前缀起')

/** 在 buffer 中核对一条形态 A 注解条目的字节结构，返回条目总长。 */
function assertAnnotationLayout (buf, from, key, value) {
  const keyBytes = Buffer.byteLength(key, 'utf8')
  const keyLen = buf.readUInt32LE(from)
  assert.equal(keyLen, keyBytes, `[u32 keyLen] = ${keyLen}（期望 ${keyBytes}，不含 \\0）`)
  const keyAt = from + 4
  assert.equal(buf.toString('utf8', keyAt, keyAt + keyBytes), key, 'key 字节逐字')
  assert.equal(buf[keyAt + keyBytes], 0, 'key 终止符 \\0')
  const afterKey = keyAt + keyBytes + 1
  const padLen = (4 - (afterKey % 4)) % 4
  for (let i = 0; i < padLen; i++) assert.equal(buf[afterKey + i], 0xAB, `pad 字节 = 传入 padByte（非零验证内容无关）`)
  const vLenAt = afterKey + padLen
  const vLen = buf.readUInt32LE(vLenAt)
  assert.equal(vLen, Buffer.byteLength(value, 'utf8'), `[u32 vLen] = ${vLen}（期望不含 \\0 的值长）`)
  assert.equal(buf.toString('utf8', vLenAt + 4, vLenAt + 4 + vLen), value, 'value 字节逐字')
  const valueEnd = vLenAt + 4 + vLen + 1 // value 终止符
  return (valueEnd + ((4 - (valueEnd % 4)) % 4)) - from // 补齐到 4 的条目总长
}

{
  let at = 4 // 跳过 MDMP
  for (const [k, v] of [['ptype', args.ptype], ['pid', String(args.pid)], ['v8-oom-location', args.oomLocation], ['v8-oom-stack', args.oomStack]]) {
    at += assertAnnotationLayout(aligned.buffer, at, k, v)
  }
  assert.equal(at, aligned.buffer.length, '形态 A buffer 无尾随多余字节')
}

const text = buildTextMinidump(args)
{
  const lines = text.buffer.toString('utf8').split('\n')
  assert.deepEqual(lines, ['MDMP', `ptype=${args.ptype}`, `pid=${args.pid}`, `v8-oom-location=${args.oomLocation}`, `v8-oom-stack=${args.oomStack}`, ''], '形态 B 逐行 k=v')
}

// expect 结构（journal 行字段推导规则）
for (const fx of [aligned.expect, text.expect]) {
  assert.equal(fx.event, 'crash')
  assert.equal(fx.reason, 'oom')
  assert.equal(fx.layer, 'renderer')
  assert.deepEqual(fx.summary, { ptype: args.ptype, pid: args.pid, v8OomLocation: args.oomLocation, v8OomStackHead: args.oomStack })
}
// layer 派生规则的 browser 分支
assert.equal(buildAlignedMinidump({ ...args, ptype: 'browser' }).expect.layer, 'main', 'ptype=browser → layer=main')

console.log('SELFTEST ① 夹具层字节结构 OK')

// ── ② 契约层：真实 parseMinidumpAnnotations 往返（tsx 直驱产品模块）──────────
const modUrl = new URL('../../../apps/electron/main/diagnostics/minidump-backfill.ts', import.meta.url).href
const mod = await import(modUrl)

function parseWithFallbackProbe (buffer) {
  const fallbacks = []
  const parsed = mod.parseMinidumpAnnotations(buffer, (reason) => fallbacks.push(reason))
  return { parsed, fallbacks }
}

{
  const { parsed, fallbacks } = parseWithFallbackProbe(aligned.buffer)
  assert.deepEqual(
    { ...parsed },
    { ptype: args.ptype, pid: args.pid, v8OomLocation: args.oomLocation, v8OomStackHead: args.oomStack },
    '形态 A 经真实解析器逐字段往返',
  )
  assert.equal(fallbacks.length, 0, `形态 A 不走文本回退（onFallback 触发：${fallbacks.join('; ')}）`)
}
{
  const { parsed, fallbacks } = parseWithFallbackProbe(text.buffer)
  assert.deepEqual(
    { ...parsed },
    { ptype: args.ptype, pid: args.pid, v8OomLocation: args.oomLocation, v8OomStackHead: args.oomStack },
    '形态 B 经真实解析器逐字段往返',
  )
  assert.equal(fallbacks.length, 0, `形态 B 是合法回退通道，非解析回退（onFallback 触发：${fallbacks.join('; ')}）`)
}

// 回填链路级：合成 dump 经 backfillMinidumpSummaries 全链（tmp pendingDir + tmp journal）
{
  const tmp = mkdtempSync(path.join(os.tmpdir(), 't17-selftest-'))
  try {
    const pendingDir = path.join(tmp, 'pending')
    const journalPath = path.join(tmp, 'crashes', 'main.jsonl')
    mkdirSync(path.dirname(journalPath), { recursive: true })
    mkdirSync(pendingDir, { recursive: true })
    writeFileSync(path.join(pendingDir, 'case.dmp'), aligned.buffer)
    const appendedLines = []
    // fake journal 与产品 CrashJournalFileWriter 同形：append 落单行 JSON（回填的写后
    // 回读校验以 journalPath 在场为准，纯内存 writer 会让 appended=0）
    const result = mod.backfillMinidumpSummaries({
      pendingDir,
      journalPath,
      journal: { append: (e) => { appendedLines.push(e); appendFileSync(journalPath, JSON.stringify(e) + '\n') } },
    })
    assert.equal(result.appended, 1, '回填链路 append 1 行')
    const hit = appendedLines[0]
    assert.equal(hit.layer, aligned.expect.layer, '回填链 layer')
    assert.equal(hit.event, aligned.expect.event, '回填链 event')
    assert.equal(hit.reason, aligned.expect.reason, '回填链 reason')
    assert.equal(hit.minidumpSummary.ptype, aligned.expect.summary.ptype, '回填链 ptype')
    assert.equal(hit.minidumpSummary.pid, aligned.expect.summary.pid, '回填链 pid')
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  }
}

console.log('SELFTEST ② 契约层往返 OK')
console.log('SELFTEST_OK synthetic-minidump 夹具生成函数自检全过')
