import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import {
  resolveLatestReleaseCompatDecision,
  resolvePiInterruptionLabel,
} from '../../../packages/shared/src/update.ts'
import {
  DEFAULT_COMPATIBLE_RESTART_HANDLER,
  resolveCompatibleRestartCapability,
} from '../../../apps/electron/main/update/compat-restart.ts'

const scenario = process.argv[2]
const scenarios = {
  'kept-alive': { decision: 'compatible', table: true, bound: true, label: 'kept-alive', key: 'piInterruptionKeptAlive' },
  interrupted: { decision: 'compatible', table: false, bound: true, label: 'interrupted', key: 'piInterruptionInterrupted' },
  'full-exit': { decision: 'incompatible', table: true, bound: true, label: 'full-exit', key: 'piInterruptionFullExit' },
  'table-true-handler-unbound': { decision: 'compatible', table: true, bound: false, label: 'interrupted', key: 'piInterruptionInterrupted' },
}
const selected = scenarios[scenario]
assert.ok(selected, `unknown scenario: ${scenario}`)

const handler = selected.bound ? { onCompatibleRestart: async () => {} } : DEFAULT_COMPATIBLE_RESTART_HANDLER
const platform = 'probe-platform'
const { keepsPiAlive } = resolveCompatibleRestartCapability(platform, handler, { [platform]: selected.table })
const label = resolvePiInterruptionLabel(selected.decision, keepsPiAlive)
assert.equal(label.label, selected.label)
assert.equal(label.key, selected.key)
if (scenario === 'table-true-handler-unbound') assert.equal(keepsPiAlive, false)

const manifest = {
  entries: [{ fromVersion: '0.0.1', decision: selected.decision }],
}
assert.equal(resolveLatestReleaseCompatDecision(manifest, 'v0.0.1'), selected.decision)
assert.equal(resolvePiInterruptionLabel(undefined, true).label, 'full-exit')
assert.equal(resolvePiInterruptionLabel('broken', true).label, 'full-exit')

const components = [
  ['packages/renderer/src/components/sidebar/UpdateButton.vue', 'update-confirm-pi-interruption', 'sidebar.update.'],
  ['packages/renderer/src/components/settings/UpdateCheckCard.vue', 'settings-update-confirm-pi-interruption', 'settings.system.'],
]
const localeFiles = [
  'packages/renderer/src/i18n/locales/zh-CN/sidebar.ts',
  'packages/renderer/src/i18n/locales/en-US/sidebar.ts',
  'packages/ui/src/locale/zh-CN/settings.ts',
  'packages/ui/src/locale/en-US/settings.ts',
]
for (const [path, testid, namespace] of components) {
  const source = await readFile(path, 'utf8')
  const index = source.indexOf(`data-testid="${testid}"`)
  assert.ok(index >= 0, `${testid} missing`)
  assert.match(source.slice(index, index + 240), /t\(interruption\.translationKey\)/)
  assert.ok(source.includes(`${namespace}confirmInstallKeptAlive`))
}
for (const path of localeFiles) {
  const source = await readFile(path, 'utf8')
  for (const key of ['piInterruptionKeptAlive', 'piInterruptionInterrupted', 'piInterruptionFullExit', 'confirmInstallKeptAlive']) {
    assert.ok(source.includes(`${key}:`), `${path} missing ${key}`)
  }
}

console.log(`label=${label.label}`)
console.log(`key=${label.key}`)
if (selected.label === 'full-exit') {
  console.log('testids=update-confirm-incompatible,update-postpone,update-confirm-pi-interruption')
} else {
  console.log('testids=update-confirm-install,update-confirm-pi-interruption')
}
console.log('i18n-keys-present')
