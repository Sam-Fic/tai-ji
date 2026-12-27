import fs from 'node:fs'
import path from 'node:path'
import { check, finish, exists, read, repoRoot, stripComments } from './_assert.mjs'

const deleted = [
  'extensions/taiji/host-internals/src/msg-id-mapper.ts',
  'packages/runtime/src/services/session/user-key-registry.ts',
  'packages/runtime/src/services/session/reattach-delivery-trigger.ts',
  'packages/core/src/domain/chat/message-client-uuid.ts',
  'packages/session-delivery/src/corrupt-quarantine.ts',
]
for (const f of deleted) check(`旧机制文件已删：${f}`, !exists(f))

const reg = read('packages/runtime/src/services/session/session-delivery-registry.ts')
for (const sym of [
  'RECONCILE_MIN_INTERVAL_MS',
  'holdEdgeTick',
  'splitComposed',
  'transcriptContainsOutbound',
  'persistedPromptTextOf',
  'piQueueTexts',
  'replayDeliveries',
  'disposeCleared',
  'rebuildEntry',
  'adoptText',
  'genLocalId',
  'BATCH_SEP',
  'pendingRevoke',
  'redeemedRevokes',
  'unmarkedEntryIds',
]) {
  check(`registry 旧符号已删：${sym}`, !reg.includes(sym))
}

// 全仓禁止手写 marker 字面量（唯一单源 = message-identity.ts；独立发布 extension 允许窄镜像）
const hits = []
const visit = (dir) => {
  if (!fs.existsSync(dir)) return
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '__tests__') continue
      visit(full)
    } else if ((entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) && !entry.name.includes('.test.')) {
      const rel = path.relative(repoRoot, full)
      if (rel === 'packages/shared/src/message-identity.ts') continue
      if (stripComments(fs.readFileSync(full, 'utf8')).includes('<!--taiji:msg:')) hits.push(rel)
    }
  }
}
visit(path.join(repoRoot, 'packages'))
visit(path.join(repoRoot, 'extensions'))
const allowed = (rel) =>
  rel === 'extensions/universal/provider-aggregation/src/quota-watch/command.ts' ||
  rel.startsWith('extensions/taiji/host-bridge/src/internals/')
const unexpected = hits.filter((h) => !allowed(h))
check('全仓手写 marker 字面量仅限单源与窄镜像', unexpected.length === 0, unexpected.join(', '))

const cpl = read('scripts/check-cross-process-literals.mjs')
check('跨进程字面量登记不再指向 msg-id-mapper', !cpl.includes('msg-id-mapper.ts'))

finish()
