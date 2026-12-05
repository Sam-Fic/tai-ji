#!/usr/bin/env node
/**
 * R1-05 wave-3 翻转探针（复审探针 r1-05-bare-uuid-ws-clients 的修复语义版）：wire 契约
 * （isMessageClientUuid = `u-` + 小写 8-4-4-4-12）收紧后，仓内经 WS 直发 delivery.submit /
 * message.send 的客户端（scripts/perf-probes 工具族）已全部对齐 `u-<uuid>` 形态——
 * 裸 crypto.randomUUID() 调用点清零，前缀形态调用点计数一致。
 *
 * 运行（cwd = packages/runtime）：
 *   pnpm exec tsx ../../scripts/probes/edit-resend/r1-05-bare-uuid-aligned.mjs
 */
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { isMessageClientUuid } from '@taiji/shared'
import { repoRoot, mkResults } from './a-lib.mjs'

const { check, info, finish } = mkResults()

// HEAD handler 判据（session-message-handler delivery.submit / message.send）：谓词 fail-closed
const headAccept = (v) => isMessageClientUuid(v)

// 仓内 perf-probes 全量扫描（.mjs，含 lib/）
const perfDir = join(repoRoot, 'scripts', 'perf-probes')
const listMjs = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
  const p = join(dir, e.name)
  return e.isDirectory() ? listMjs(p) : (e.name.endsWith('.mjs') ? [p] : [])
})

let bareSites = []
let prefixedSites = []
for (const p of listMjs(perfDir)) {
  const rel = p.slice(repoRoot.length + 1)
  readFileSync(p, 'utf8').split('\n').forEach((l, i) => {
    if (/clientUuid\s*=\s*crypto\.randomUUID\(\)/.test(l) || /clientUuid:\s*crypto\.randomUUID\(\)/.test(l)) {
      bareSites.push(`${rel}:${i + 1}`)
    }
    if (/clientUuid\s*=\s*`u-\$\{crypto\.randomUUID\(\)\}`/.test(l) || /clientUuid:\s*`u-\$\{crypto\.randomUUID\(\)\}`/.test(l)) {
      prefixedSites.push(`${rel}:${i + 1}`)
    }
  })
}
info('prefixed-sites', prefixedSites.join(' '))
check('翻转点：仓内 perf-probes 零裸 crypto.randomUUID() 作 clientUuid 的调用点', bareSites.length === 0, bareSites)
check('对齐形态调用点在册（u-<uuid> 形态 = wire 文法，13 处含 lib/harness 与 scroll-count）',
  prefixedSites.length === 13, prefixedSites.length)

const sampleBare = randomUUID()
check('HEAD 判据拒绝裸形态、接受 u- 形态（perf-probes 真机采集在 HEAD 可达）',
  headAccept(sampleBare) === false && headAccept(`u-${sampleBare}`) === true,
  { bare: headAccept(sampleBare), prefixed: headAccept(`u-${sampleBare}`) })

// 正对照：仓外验收 lib 维持 u- 形态（R2-06a wave-4：本机绝对路径改为 repoRoot 相对推导——
// .agents 为 worktree 初始化部署的共享目录（非 git 跟踪），红线禁本机绝对路径入仓库内容；
// 干净 clone（repoRoot 下无 .agents）语义下改用临时目录构造协议 lib 同形输入自证匹配器，
// 探针保持可跑且幂等（临时文件即建即清）。
const VT_UUUID_PATTERN = /clientUuid\s*=\s*opts\.clientUuid\s*\?\?\s*`u-\$\{randomUuid\(\)\}`/
const agentsRoot = join(repoRoot, '.agents')
const vt = join(agentsRoot, 'skills', 'verify-taiji', 'scripts', 'lib', 'protocol.mjs')
let vtUsesPrefix = null
try {
  vtUsesPrefix = VT_UUUID_PATTERN.test(readFileSync(vt, 'utf8'))
} catch { vtUsesPrefix = 'unreadable' }
info('verify-taiji protocol.mjs uses u- prefix', vtUsesPrefix)
// worktree 判定独立于 lib 读取结果：.agents 在 repoRoot 部署 = worktree 形态，此时 lib
// 不可读即派发面断链 → FAIL；干净 clone（.agents 缺席）走临时 fixture 分支。
const inWorktree = existsSync(join(repoRoot, '.agents'))
if (inWorktree) {
  check('正对照：仓外验收 lib u- 形态与仓内工具族一致（repo 相对推导，worktree 实读）', vtUsesPrefix === true, vtUsesPrefix)
} else {
  const fixtureDir = mkdtempSync(join(tmpdir(), 'r1-05-fixture-'))
  let fixtureMatches = null
  try {
    // 协议 lib 同形输入（仓外 verify-taiji protocol.mjs 发号行的规范形态）
    const fixture = join(fixtureDir, 'protocol.mjs')
    writeFileSync(fixture, "export function call(opts) {\n  const clientUuid = opts.clientUuid ?? `u-${randomUuid()}`\n}\n")
    fixtureMatches = VT_UUUID_PATTERN.test(readFileSync(fixture, 'utf8'))
  } finally {
    rmSync(fixtureDir, { recursive: true, force: true, maxRetries: 5 })
  }
  info('clean-clone semantics: .agents absent, matcher self-check via temp fixture', fixtureMatches)
  check('正对照（干净 clone 语义）：协议 lib 同形输入 u- 形态匹配器自证', fixtureMatches === true, fixtureMatches)
}

process.exit(finish('r1-05-bare-uuid-aligned'))
