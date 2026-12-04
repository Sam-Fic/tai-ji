#!/usr/bin/env node
/**
 * 攻击探针 card-05（特殊文件与环境形态）——真 pi 1.0.0 + 仓内 host-internals。
 *
 * 攻击面：session JSONL 异常形态下，编辑重发回退（`__taiji_nav__ <id> taiji:edited`）的持久化锚
 * 是否仍成立（G06：label 锚落盘使重启后回退不复活；T2 哨兵 REWIND_SURVIVES_RESTART）。
 *   T1  截断尾行（末条 entry 只剩半行）→ 重启 → 编辑最后一条 user → 命令通道回退非叶 user →
 *       文件尾形态 → 再重启 → 回退是否复活
 *   T2  文件头 BOM → 重启 → 回退 → 再重启 → 回退是否复活
 *   T3  活跃链中部垃圾行（非 JSON）→ 重启 → get_entries → taiji readTreeSnapshot/walkActiveChain
 *       判定（chain-broken → 编排 nav-failed 不发信令）
 *   T4  session 文件只读（chmod 444）→ 回退信令 → 内存树 vs 文件分叉 → 再重启 → 回退复活
 *
 * 运行：node scripts/probes/edit-resend/c05-session-file-forms.mjs
 *
 * 注意：walkActiveChain / locateTarget 需要 @taiji/shared 解析（session-tree-snapshot.ts import
 * '@taiji/shared'），故本探针经 packages/runtime 的 tsx 运行：
 *   pnpm --filter @taiji/runtime exec tsx ../../scripts/probes/edit-resend/c05-session-file-forms.mjs
 */
import { readFileSync, writeFileSync, chmodSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createRig, repo, obs, fact, sleep, textOf, activeChain, finish } from './_realpi-lib.mjs'

const { readTreeSnapshot, walkActiveChain, locateTarget } = await import(pathToFileURL(join(repo, 'packages', 'runtime', 'src', 'services', 'session', 'session-tree-snapshot.ts')).href)
const { EditResendOrchestrator } = await import(pathToFileURL(join(repo, 'packages', 'runtime', 'src', 'services', 'session', 'edit-resend-orchestrator.ts')).href)

const SCRIPT = [{ text: 'REPLY-ONE', stopReason: 'stop' }, { text: 'REPLY-TWO', stopReason: 'stop' }, { text: 'REPLY-3', stopReason: 'stop' }, { text: 'REPLY-4', stopReason: 'stop' }]
const tailLines = (file) => readFileSync(file, 'utf8').split('\n').filter(Boolean)
const chainHas = (data, e) => activeChain(data.entries, data.leafId).includes(e.id)

async function seedTwoTurns(rig) {
  const pi = await rig.start()
  for (const t of ['ONE-ORIGINAL', 'TWO-ORIGINAL']) {
    const m = pi.mark()
    const r = await pi.call('prompt', { message: t })
    if (!r.success || r.data?.disposition !== 'started') throw new Error(`prompt ${t}: ${JSON.stringify(r)}`)
    if (!(await pi.waitSettled(m))) throw new Error(`not settled: ${t}`)
  }
  const data = await rig.getEntries(pi)
  const byText = (t) => data.entries.find((e) => e.type === 'message' && textOf(e).includes(t))
  const ids = { file: rig.sessionFiles()[0], U1: byText('ONE-ORIGINAL'), A1: byText('REPLY-ONE'), U2: byText('TWO-ORIGINAL'), A2: byText('REPLY-TWO') }
  await rig.stop(pi)
  return ids
}
async function navAndVerify(rig, pi, targetId) {
  const m = pi.mark()
  const r = await pi.call('prompt', { message: `/__taiji_nav__ ${targetId} taiji:edited` })
  await sleep(150)
  const extErr = pi.lines.slice(m).filter((l) => l.type === 'extension_error').map((l) => l.error)
  return { r, extErr, data: await rig.getEntries(pi) }
}
const labelsOf = (data) => data.entries.filter((e) => e.type === 'label').map((e) => `${e.label}→${e.targetId}`)

/**
 * 编排驱动装配（P-05-01/02/03 wave-1 修复的验证面）：真 pi 之上接真 EditResendOrchestrator
 * （最小 deps）。sendMessage 替身 = 合成受理回执（c2 outbox 先行：受理先于信令，T4「锚缺失
 * → nav-failed」须走过受理段才能抵达锚验证点）；outboundPrompts 记录非信令出站，证「零投递」
 * （合成受理不产生出站，T3a/T3b 信令前失败照旧不触达投递）。
 */
function buildOrchestrator(rig, pi, view) {
  const outboundPrompts = []
  const client = {
    prompt: async (text) => {
      if (!String(text).startsWith('/__taiji_nav__')) outboundPrompts.push(text)
      const r = await pi.call('prompt', { message: text })
      return { success: r.success, data: r.data, command: 'prompt' }
    },
    getEntries: async () => ({ success: true, data: await rig.getEntries(pi), command: 'get_entries' }),
    getCommands: async () => [{ name: '__taiji_nav__', source: 'extension' }],
    touchActivity: () => {},
    clearQueue: async () => ({ steering: [], followUp: [] }),
    abort: async () => ({}),
    onEvent: () => () => {},
  }
  const orch = new EditResendOrchestrator({
    getSession: () => view,
    ensureActive: async () => client,
    hasRunningWorkflow: async () => false,
    invalidateDerivedState: () => {},
    notifyEntryInvalidation: () => {},
    registry: () => ({
      beginRevokeHold: () => true,
      endRevokeHold: () => {},
      entries: () => ({ active: [] }),
      cancel: async () => ({ cancelled: true }),
    }),
    sendSystemCommand: async (_sid, cmd) => { await pi.call('prompt', { message: cmd }); return { kind: 'sent' } },
    // c2：合成受理回执（内核受理语义；出站在生产由 revoking hold 挂起，替身不出站）
    sendMessage: async (_sid, _content, _images, clientUuid) => ({ blocked: false, receipt: { clientUuid, state: 'queued', lane: 'direct' } }),
  })
  return { orch, outboundPrompts, client }
}

// ── T1：截断尾行 ───────────────────────────────────────────────────────────────
{
  const rig = await createRig({ script: SCRIPT })
  let pi = null
  try {
    const ids = await seedTwoTurns(rig)
    const lines = tailLines(ids.file)
    writeFileSync(ids.file, lines.slice(0, -1).join('\n') + '\n' + lines.at(-1).slice(0, 40)) // A2 只剩 40 字节
    const sizeBefore = statSync(ids.file).size
    pi = await rig.start(['--session', ids.file])
    let data = await rig.getEntries(pi)
    fact('T1_AFTER_TRUNC_RESTART', `A2-loaded=${!!data.entries.find((e) => e.id === ids.A2.id)} leaf=${data.leafId} leafIsU2=${data.leafId === ids.U2.id}`)
    // UI 形态：编辑最后一条 user（U2）
    const v = await navAndVerify(rig, pi, ids.U2.id)
    const verdict = chainHas(v.data, ids.U2) ? 'target-on-chain' : 'ok'
    fact('T1_EDIT_LAST_USER', `prompt=${JSON.stringify(v.r.data)} extErr=${JSON.stringify(v.extErr)} verdict=${verdict}`)
    obs('T1_TRUNCATED_TAIL_EDIT_LAST_USER_FAIL_CLOSED', verdict !== 'ok', `verdict=${verdict}（leaf===U2 → navigateTree 同 id no-op → nav-failed）`)
    // 命令通道形态：目标 = 非叶 user（U1）→ navigateTree 执行 → label 追加到残行之后
    const v2 = await navAndVerify(rig, pi, ids.U1.id)
    const lastLine = tailLines(ids.file).at(-1)
    const sewn = typeof lastLine === 'string' && !lastLine.startsWith('{"type":"label"') && lastLine.includes('"type":"label"')
    fact('T1_FILE_TAIL_AFTER_LABEL_APPEND', `lastLineHead=${JSON.stringify(lastLine?.slice(0, 70))} size ${sizeBefore}→${statSync(ids.file).size}`)
    obs('T1_LABEL_NOT_SEWN_ONTO_PARTIAL_LINE', !sewn, `残行 + appendFileSync → 单行双 JSON（重启后两者皆丢）`)
    const inMemoryOk = v2.r.success && !chainHas(v2.data, ids.U1)
    await rig.stop(pi); pi = null
    pi = await rig.start(['--session', ids.file])
    data = await rig.getEntries(pi)
    fact('T1_AFTER_SECOND_RESTART', `inMemoryRewindOk=${inMemoryOk} labels=${JSON.stringify(labelsOf(data))} U1-on-chain=${chainHas(data, ids.U1)}`)
    obs('T1_REWIND_SURVIVES_RESTART', inMemoryOk && !chainHas(data, ids.U1), `内存回退成功=${inMemoryOk}；重启后 U1 仍在活跃链=${chainHas(data, ids.U1)}（回退复活）`)
    obs('T1_EDITED_ANCHOR_PRESENT_AFTER_RESTART', labelsOf(data).some((l) => l.startsWith('taiji:edited')), `labels=${JSON.stringify(labelsOf(data))}`)
  } catch (e) { obs('T1_FATAL', false, String(e?.stack ?? e)) } finally { await rig.stop(pi); await rig.dispose() }
}

// ── T2：文件头 BOM ─────────────────────────────────────────────────────────────
{
  const rig = await createRig({ script: SCRIPT })
  let pi = null
  try {
    const ids = await seedTwoTurns(rig)
    writeFileSync(ids.file, '\uFEFF' + readFileSync(ids.file, 'utf8'))
    const sizeBefore = statSync(ids.file).size
    let refused = ''
    try { pi = await rig.start(['--session', ids.file]) } catch (e) { refused = String(e.message) }
    fact('T2_BOM_START', refused.slice(0, 160))
    obs('T2_BOM_SESSION_REFUSED_NOT_SILENTLY_DROPPED', /not a valid/.test(refused), `pi 拒绝加载=${/not a valid/.test(refused)} 文件未变=${statSync(ids.file).size === sizeBefore}`)
  } catch (e) { obs('T2_FATAL', false, String(e?.stack ?? e)) } finally { await rig.stop(pi); await rig.dispose() }
}

// ── T3：活跃链中部垃圾行 ────────────────────────────────────────────────────────
{
  const rig = await createRig({ script: SCRIPT })
  let pi = null
  try {
    // T3a：垃圾替换 A1（U2 的父）——断点在目标之下
    const ids = await seedTwoTurns(rig)
    let lines = tailLines(ids.file)
    lines[lines.findIndex((l) => JSON.parse(l).id === ids.A1.id)] = '{not json at all'
    writeFileSync(ids.file, lines.join('\n') + '\n')
    pi = await rig.start(['--session', ids.file])
    let client = { getEntries: async () => ({ data: await rig.getEntries(pi) }) }
    let snap = await readTreeSnapshot(client)
    let chain = walkActiveChain(snap)
    let located = locateTarget(snap, ids.U2.id)
    fact('T3a_LOADED', `A1-loaded=${!!snap.byId.get(ids.A1.id)} complete=${chain.complete} chain=${JSON.stringify([...chain.ids])}`)
    fact('T3a_PRE_SIGNAL_RAW', `pre.complete=${chain.complete} pre.ids.has(U2)=${located ? chain.ids.has(located.entryId) : 'n/a'}（快照层事实：断链快照目标仍在部分链集合——修复点在编排信令前校验）`)
    const v = await navAndVerify(rig, pi, ids.U2.id)
    fact('T3a_NAV', `prompt=${JSON.stringify(v.r.data)} extErr=${JSON.stringify(v.extErr)} U2-on-chain=${chainHas(v.data, ids.U2)} labels=${JSON.stringify(labelsOf(v.data))}`)
    obs('T3a_NAV_FAIL_CLOSED_BY_PI', chainHas(v.data, ids.U2) && labelsOf(v.data).length === 0, `pi 抛 Entry not found 兜底=${v.extErr.some((e) => /not found/.test(e))}`)
    // P-05-02/P-05-03 wave-1 修复验证：编排驱动——信令前链完整性预检拒绝（零信令零树操作零投递）
    {
      const entriesBefore = (await rig.getEntries(pi)).entries.length
      const { orch, outboundPrompts } = buildOrchestrator(rig, pi, { id: 'probe-c05', cwd: rig.projectDir, label: 'p', modelId: 'mock-1', createdAt: 1, lastActiveAt: 1, tokenCount: 0, occupancy: { turn: 'idle', compacting: false, bash: false, handingOff: false } })
      const out = await orch.editAndResend('probe-c05', ids.U2.id, 'SHOULD-NEVER-SEND-T3a', 'u-t3a0000-0000-4000-8000-000000000000')
      const after = await rig.getEntries(pi)
      obs('T3a_ORCH_PRE_SIGNAL_CHAIN_BROKEN_NAV_FAILED', out?.ok === false && out?.error === 'nav-failed' && out?.reason === 'active chain broken pre-signal', `reply=${JSON.stringify(out)}`)
      obs('T3a_ORCH_ZERO_TREE_OPS_ZERO_SEND', after.entries.length === entriesBefore && labelsOf(after).length === 0 && outboundPrompts.length === 0, `entries ${entriesBefore}→${after.entries.length} labels=${JSON.stringify(labelsOf(after))} outbound=${outboundPrompts.length}`)
    }
    await rig.stop(pi); pi = null

    // T3b：垃圾替换 U1（目标的祖父）——断点在目标父节点之上；回退可执行且落盘，复核 chain-broken
    const ids2 = await seedTwoTurns(rig)
    const files = rig.sessionFiles()
    const file2 = files.at(-1)
    lines = tailLines(file2)
    lines[lines.findIndex((l) => JSON.parse(l).id === ids2.U1.id)] = '{not json at all'
    writeFileSync(file2, lines.join('\n') + '\n')
    pi = await rig.start(['--session', file2])
    client = { getEntries: async () => ({ data: await rig.getEntries(pi) }) }
    snap = await readTreeSnapshot(client)
    chain = walkActiveChain(snap)
    fact('T3b_LOADED', `U1-loaded=${!!snap.byId.get(ids2.U1.id)} complete=${chain.complete} chain=${JSON.stringify([...chain.ids])}`)
    // P-05-02 wave-1 修复验证先行（编排驱动，未受 raw 信令污染的原始状态）：断点在目标之上
    // 时信令前拒绝（零信令零树操作零投递）；重试同形态恒拒绝
    {
      const entriesBefore = (await rig.getEntries(pi)).entries.length
      const { orch, outboundPrompts } = buildOrchestrator(rig, pi, { id: 'probe-c05', cwd: rig.projectDir, label: 'p', modelId: 'mock-1', createdAt: 1, lastActiveAt: 1, tokenCount: 0, occupancy: { turn: 'idle', compacting: false, bash: false, handingOff: false } })
      const out = await orch.editAndResend('probe-c05', ids2.U2.id, 'SHOULD-NEVER-SEND-T3b', 'u-t3b0000-0000-4000-8000-000000000000')
      const after = await rig.getEntries(pi)
      obs('T3b_ORCH_PRE_SIGNAL_CHAIN_BROKEN_NAV_FAILED', out?.ok === false && out?.error === 'nav-failed' && out?.reason === 'active chain broken pre-signal', `reply=${JSON.stringify(out)}`)
      obs('T3b_ORCH_ZERO_TREE_OPS_ZERO_SEND', after.entries.length === entriesBefore && labelsOf(after).length === 0 && outboundPrompts.length === 0, `entries ${entriesBefore}→${after.entries.length} labels=${JSON.stringify(labelsOf(after))} outbound=${outboundPrompts.length}`)
      const retry = await orch.editAndResend('probe-c05', ids2.U2.id, 'RETRY-T3b', 'u-t3b0001-0000-4000-8000-000000000000')
      obs('T3b_ORCH_RETRY_SAME_PRE_SIGNAL_REFUSAL', retry?.ok === false && retry?.error === 'nav-failed' && retry?.reason === 'active chain broken pre-signal', `retry=${JSON.stringify(retry)}`)
    }
    // raw 信令层事实（非产品路径；记录 pi 原生行为供对照）
    const v2 = await navAndVerify(rig, pi, ids2.U2.id)
    const post = walkActiveChain(await readTreeSnapshot(client))
    const rewound = !chainHas(v2.data, ids2.U2) && labelsOf(v2.data).length > 0
    fact('T3b_NAV', `prompt=${JSON.stringify(v2.r.data)} extErr=${JSON.stringify(v2.extErr)} U2-on-chain=${chainHas(v2.data, ids2.U2)} post.complete=${post.complete} labels=${JSON.stringify(labelsOf(v2.data))}`)
    fact('T3b_RAW_PI_REWIND_PERSISTED_ON_CHAIN_BROKEN', `树已回退并落盘=${rewound} 复核 chain-broken=${!post.complete}（raw 信令下回退已持久化——编排修复后该形态在信令前拒绝）`)
    await rig.stop(pi); pi = null
    pi = await rig.start(['--session', file2])
    const d1 = await rig.getEntries(pi)
    fact('T3b_AFTER_RESTART', `U2-on-chain=${chainHas(d1, ids2.U2)} labels=${JSON.stringify(labelsOf(d1))}`)
  } catch (e) { obs('T3_FATAL', false, String(e?.stack ?? e)) } finally { await rig.stop(pi); await rig.dispose() }
}

// ── T4：session 文件只读 ────────────────────────────────────────────────────────
{
  const rig = await createRig({ script: SCRIPT })
  let pi = null
  let file = null
  try {
    const ids = await seedTwoTurns(rig)
    file = ids.file
    chmodSync(file, 0o444)
    const sizeBefore = statSync(file).size
    pi = await rig.start(['--session', file])
    // P-05-01 wave-1 修复验证先行（编排驱动，只读文件的原始内存树）：复核段盘面验证发现
    // 锚未落盘 → nav-failed + 防御性失效，不投递（修复前形态 = edited:true 假成功）
    {
      const { orch, outboundPrompts } = buildOrchestrator(rig, pi, { id: 'probe-c05', cwd: rig.projectDir, label: 'p', modelId: 'mock-1', createdAt: 1, lastActiveAt: 1, tokenCount: 0, occupancy: { turn: 'idle', compacting: false, bash: false, handingOff: false }, sessionFilePath: file })
      const out = await orch.editAndResend('probe-c05', ids.U2.id, 'SHOULD-NEVER-SEND-T4', 'u-t4a0000-0000-4000-8000-000000000000')
      const sizeAfterOrch = statSync(file).size
      obs('T4_ORCH_ANCHOR_MISSING_NAV_FAILED', out?.ok === false && out?.error === 'nav-failed' && out?.reason === 'label anchor missing from session file tail', `reply=${JSON.stringify(out)} file ${sizeBefore}→${sizeAfterOrch}`)
      obs('T4_ORCH_ZERO_SEND_FILE_UNTOUCHED', outboundPrompts.length === 0 && sizeAfterOrch === sizeBefore, `outbound=${outboundPrompts.length} file ${sizeBefore}→${sizeAfterOrch}`)
    }
    // raw 信令层事实（非产品路径；只读文件下 pi 内存树成功而落盘失败的既有形态）
    const v = await navAndVerify(rig, pi, ids.U2.id)
    const sizeAfter = statSync(file).size
    const inMemoryRewound = !chainHas(v.data, ids.U2)
    fact('T4_READONLY_NAV', `prompt=${JSON.stringify(v.r.data)} extErr=${JSON.stringify(v.extErr).slice(0, 80)} labelsInMemory=${JSON.stringify(labelsOf(v.data))} file ${sizeBefore}→${sizeAfter}`)
    fact('T4_READONLY_MEMORY_FILE_DIVERGENCE', `内存树已回退=${inMemoryRewound} 文件未变=${sizeAfter === sizeBefore}（raw 信令下 pi 内存树成功而落盘失败——编排修复后该形态在复核段拒绝）`)
    await rig.stop(pi); pi = null
    chmodSync(file, 0o644)
    pi = await rig.start(['--session', file])
    const d1 = await rig.getEntries(pi)
    // raw 信令在只读文件下的重启残留（非产品路径，fact 留证；编排路径已在本段开头拒绝）
    fact('T4_READONLY_RAW_REWIND_RESIDUE_AFTER_RESTART', `重启后 U2 仍在活跃链=${chainHas(d1, ids.U2)}（raw 信令内存回退不落盘 → 重启复活）`)
  } catch (e) { obs('T4_FATAL', false, String(e?.stack ?? e)) } finally { try { if (file) chmodSync(file, 0o644) } catch { /* n/a */ } await rig.stop(pi); await rig.dispose() }
}

process.exit(finish('c05-session-file-forms'))
