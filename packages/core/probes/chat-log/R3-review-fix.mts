import assert from 'node:assert/strict'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '../../../..')
const temp = mkdtempSync(path.join(tmpdir(), 'chat-log-r3-'))
symlinkSync(path.join(root, 'node_modules'), path.join(temp, 'node_modules'), 'dir')
const sourceRoot = 'packages/mobile-renderer/src'
const cases = [
  { name: 'alias', source: "const notify = chatStore.appendSystemNotice; notify('s', 'x')\n", kind: 'appendSystemNotice' },
  { name: 'bracket-optional', source: "chatStore['appendSystemNotice']?.('s', 'x')\n", kind: 'appendSystemNotice' },
  { name: 'constant-true', source: 'const yes = true; const notice = { liveOnly: yes }\n', kind: 'liveOnly' },
  { name: 'shorthand', source: 'const liveOnly = true; const notice = { liveOnly }\n', kind: 'liveOnly' },
  { name: 'string', source: "const text = \"notify('s', 'x'); liveOnly: true\"\n", kind: null },
  { name: 'comment', source: "// notify('s', 'x')\n/* { liveOnly: true } */\n", kind: null },
  { name: 'vue-script', source: '<template>{{ "appendSystemNotice(" }}</template><script lang="ts">chatStore.appendSystemNotice("s", "x")</script>\n', kind: 'appendSystemNotice', vue: true },
  { name: 'vue-template-only', source: '<template>{{ "appendSystemNotice(" }}</template>\n', kind: null, vue: true },
]

try {
  mkdirSync(path.join(temp, sourceRoot), { recursive: true })
  mkdirSync(path.join(temp, 'packages/renderer/src'), { recursive: true })
  for (const rel of ['docs/chat-log/api.md', 'packages/runtime/src/services/session-log/record-kinds.json', 'packages/runtime/src/infra/pi/event-adapter.ts']) {
    mkdirSync(path.dirname(path.join(temp, rel)), { recursive: true })
    copyFileSync(path.join(root, rel), path.join(temp, rel))
  }
  const script = path.join(temp, 'scripts/check-chat-log-completeness.mjs')
  mkdirSync(path.dirname(script), { recursive: true })
  copyFileSync(path.join(root, 'scripts/check-chat-log-completeness.mjs'), script)
  const helper = path.join(root, 'scripts/lib/chat-log-ast.mjs')
  if (existsSync(helper)) {
    mkdirSync(path.join(temp, 'scripts/lib'), { recursive: true })
    copyFileSync(helper, path.join(temp, 'scripts/lib/chat-log-ast.mjs'))
  }
  const { findUnregisteredDirectInserts } = await import(pathToFileURL(script).href)
  for (const item of cases) {
    const file = item.vue ? 'Notice.vue' : 'notice.ts'
    writeFileSync(path.join(temp, sourceRoot, file), item.source)
    const actual = findUnregisteredDirectInserts(temp)
    assert.deepEqual(actual, item.kind === null ? [] : [`${sourceRoot}/${file}#${item.kind}`], `R3 ${item.name}`)
    rmSync(path.join(temp, sourceRoot, file))
  }
  console.log('OK: R3 AST completeness scan catches aliases/bracket/optional/constants and ignores strings/comments/templates')
} catch (error) {
  console.error('FAIL: R3 completeness AST', error)
  process.exit(1)
} finally {
  rmSync(temp, { recursive: true, force: true })
}
