import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

interface Mutation {
  id: string
  rule: string
  description: string
  oldText: string
  newText: string
}

interface MutationResult {
  id: string
  rule: string
  description: string
  typecheckExit: number | null
  testExit: number | null
  killedByAssertion: boolean
  logPath: string
}

const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url))
const sourcePath = join(repoRoot, 'packages/core/src/domain/chat/store.ts')
const outIndex = process.argv.indexOf('--out')
const outValue = outIndex >= 0 ? process.argv[outIndex + 1] : undefined
const artifactDir = outValue !== undefined && !outValue.startsWith('--')
  ? resolve(repoRoot, outValue)
  : join(repoRoot, '.run/tree-plant/chat-log-filelog/exec/mutation')
const testArgs = [
  '--filter',
  '@taiji/core',
  'exec',
  'vitest',
  'run',
  '--pool=threads',
  'src/domain/chat/__tests__/chat-log-property.test.ts',
]

const mutations: Mutation[] = [
  {
    id: 'M1-snapshot-equal-rejected',
    rule: '规则①快照接受/整体替换',
    description: '把陈旧快照判据从 W<local 改为 W<=local，等水位快照被误拒',
    oldText: 'if (local !== undefined && samePath && watermark < st.watermark) {',
    newText: 'if (local !== undefined && samePath && watermark <= st.watermark) {',
  },
  {
    id: 'M2-outside-window-accepted',
    rule: '规则②确认幂等与窗口内低序号回填',
    description: '移除窗口外低序号丢弃门，表外确认错误回填持久层',
    oldText: 'if (ordinal < st.windowStartOrdinal) {',
    newText: 'if (ordinal < 0) {',
  },
  {
    id: 'M3-pending-end-dropped',
    rule: '规则③无序号 message_end 进入 pending',
    description: '无序号 message_end 不再写入 pending 层',
    oldText: 'else applyFileLogPendingEnd(sessionId, st, payload)',
    newText: 'else return',
  },
  {
    id: 'M4-delta-not-applied',
    rule: '规则④提示帧更新 inflight',
    description: 'delta 计算后仍写回旧消息，文本增量不进入投影',
    oldText: 'if (updated !== undefined) st.inflightMessages.set(delta.key, updated)',
    newText: 'if (updated !== undefined) st.inflightMessages.set(delta.key, message)',
  },
  {
    id: 'M5-notice-anchor-lost',
    rule: '规则⑤notice/turn_complete/fileChanges 记录',
    description: 'notice 缺省 afterOrdinal 时错误锚到 0，不锚到当前 W',
    oldText: "afterOrdinal: typeof payload['afterOrdinal'] === 'number' ? payload['afterOrdinal'] : st.watermark,",
    newText: "afterOrdinal: typeof payload['afterOrdinal'] === 'number' ? payload['afterOrdinal'] : 0,",
  },
  {
    id: 'M6-projection-order-swapped',
    rule: '规则⑥persistent→pending→inflight 显示顺序',
    description: '交换 pending 与 inflight 的显示顺序',
    oldText: '      ...st.pending.values(),\n      ...st.inflightMessages.values(),',
    newText: '      ...st.inflightMessages.values(),\n      ...st.pending.values(),',
  },
]

function run(command: string, args: string[]): { status: number | null; output: string; error?: string } {
  const result = spawnSync(command, args, {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 600_000,
    maxBuffer: 16 * 1024 * 1024,
  })
  return {
    status: result.status,
    output: `${result.stdout ?? ''}${result.stderr ?? ''}`,
    ...(result.error !== undefined ? { error: result.error.message } : {}),
  }
}

function main(): void {
  mkdirSync(artifactDir, { recursive: true })
  const original = readFileSync(sourcePath, 'utf8')
  const results: MutationResult[] = []

  for (const mutation of mutations) {
    const occurrences = original.split(mutation.oldText).length - 1
    if (occurrences !== 1) {
      throw new Error(`${mutation.id}: expected one source match, found ${occurrences}`)
    }
    const mutated = original.replace(mutation.oldText, mutation.newText)
    const logPath = join(artifactDir, `${mutation.id}.log`)
    let typecheckExit: number | null = null
    let testExit: number | null = null
    let killedByAssertion = false
    try {
      writeFileSync(sourcePath, mutated)
      const typecheck = run('pnpm', ['--filter', '@taiji/core', 'typecheck'])
      typecheckExit = typecheck.status
      const typecheckPassed = typecheck.status === 0
      let testOutput = ''
      if (typecheckPassed) {
        const test = run('pnpm', testArgs)
        testExit = test.status
        testOutput = test.output
        killedByAssertion = test.status !== 0
          && testOutput.includes('AssertionError')
          && !testOutput.includes('SyntaxError')
          && !testOutput.includes('Test timed out')
      }
      writeFileSync(logPath, [
        `id=${mutation.id}`,
        `rule=${mutation.rule}`,
        `description=${mutation.description}`,
        `typecheckExit=${typecheckExit ?? 'null'}`,
        `testExit=${testExit ?? 'not-run'}`,
        `killedByAssertion=${killedByAssertion}`,
        '',
        '--- typecheck ---',
        typecheck.output,
        '',
        '--- test ---',
        testOutput,
      ].join('\n'))
      results.push({
        id: mutation.id,
        rule: mutation.rule,
        description: mutation.description,
        typecheckExit,
        testExit,
        killedByAssertion,
        logPath,
      })
    } finally {
      writeFileSync(sourcePath, original)
    }
  }

  writeFileSync(join(artifactDir, 'summary.json'), JSON.stringify({ results }, null, 2))
  const killed = results.filter((result) => result.killedByAssertion).length
  console.log(`MUTATION_RESULTS rules=${results.length} killed=${killed}`)
  for (const result of results) {
    console.log(`${result.id} typecheck=${result.typecheckExit} test=${result.testExit} killed=${result.killedByAssertion}`)
  }
  if (killed !== mutations.length) process.exit(1)
  console.log('MUTATION_OK')
}

try {
  main()
} catch (error) {
  console.error(error)
  process.exit(1)
}
