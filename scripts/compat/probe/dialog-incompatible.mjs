import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { readFile } from 'node:fs/promises'
import { createServer } from 'vite'
import { chromium } from 'playwright'

const root = fileURLToPath(new URL('../../../packages/renderer/', import.meta.url))
const appVersion = JSON.parse(await readFile(new URL('../../../package.json', import.meta.url), 'utf8')).version
const configFile = fileURLToPath(new URL('../../../packages/renderer/vite.config.ts', import.meta.url))
const virtualId = '\0compat-dialog-probe'
const probeCode = `
import { createApp, nextTick } from 'vue'
import { createI18n } from 'vue-i18n'
import UpdateButton from '/src/components/sidebar/UpdateButton.vue'
import UpdateCheckCard from '/src/components/settings/UpdateCheckCard.vue'
import sidebar from '/src/i18n/locales/zh-CN/sidebar.ts'
import settings from '/@compat-ui-settings'
import { useAppUpdate } from '/src/composables/features/settings/useAppUpdate.ts'
const i18n = createI18n({ legacy: false, locale: 'zh-CN', messages: { 'zh-CN': { sidebar, settings } } })
export async function run() {
  const results = []
  for (const entry of [
    { component: UpdateButton, open: 'update-downloaded', confirm: 'update-confirm-incompatible', postpone: 'update-postpone' },
    { component: UpdateCheckCard, open: 'settings-update-install', confirm: 'settings-update-confirm-incompatible', postpone: 'settings-update-confirm-postpone' },
  ]) {
    let installCalls = 0
    window.electronAPI = {
      getCompatibleRestartCapability: async () => ({ keepsPiAlive: true }),
      updateInstall: async () => { installCalls++; return { triggerRestart: true } },
    }
    const state = useAppUpdate().state
    state.state = 'downloaded'
    state.latestRelease = {
      version: '0.0.2', tagName: 'v0.0.2', releaseNotes: '', publishedAt: '', htmlUrl: '', assets: {},
      compat: {
        schemaVersion: 1, canonicalVersion: 1, generatedBy: 'probe', fromRange: 1,
        entries: [{ fromVersion: __PROBE_APP_VERSION__.replace(/^v/, ''), decision: 'incompatible', reasons: [], fastPath: true, faces: [], reportHash: 'a'.repeat(64), chain: [] }],
      },
    }
    const host = document.createElement('div')
    document.body.append(host)
    const app = createApp(entry.component)
    app.use(i18n)
    app.mount(host)
    await nextTick()
    await Promise.resolve()
    await nextTick()
    host.querySelector('[data-testid="' + entry.open + '"]').click()
    await nextTick()
    const confirm = document.querySelector('[data-testid="' + entry.confirm + '"]')
    const postpone = document.querySelector('[data-testid="' + entry.postpone + '"]')
    if (!confirm || !postpone) throw new Error(entry.confirm + ' missing')
    const text = confirm.textContent || ''
    postpone.click()
    await nextTick()
    results.push({ confirm, text, installCalls })
    app.unmount()
    host.remove()
  }
  return results
}
`

let server
let browser
try {
  server = await createServer({
    root,
    configFile,
    server: { host: '127.0.0.1', port: 0, strictPort: false },
    plugins: [{
      name: 'compat-dialog-probe',
      resolveId(id) {
        if (id === '/@compat-dialog-probe') return virtualId
        if (id === '/@compat-ui-settings') return fileURLToPath(new URL('../../../packages/ui/src/locale/zh-CN/settings.ts', import.meta.url))
        if (id.startsWith('@taiji/ui/locale/')) {
          return fileURLToPath(new URL('../../../packages/ui/src/locale/' + id.slice('@taiji/ui/locale/'.length) + '.ts', import.meta.url))
        }
      },
      load(id) { if (id === virtualId) return probeCode.replaceAll('__PROBE_APP_VERSION__', JSON.stringify(appVersion)) },
    }],
  })
  await server.listen()
  const address = server.httpServer.address()
  assert.ok(address && typeof address === 'object')
  browser = await chromium.launch({ headless: true })
  const page = await browser.newPage()
  await page.goto(`http://127.0.0.1:${address.port}/@vite/client`)
  const results = await page.evaluate(async () => {
    const probe = await import('/@compat-dialog-probe')
    return probe.run()
  })
  for (const [index, result] of results.entries()) {
    assert.match(result.text, /退出并升级/)
    assert.equal(result.installCalls, 0, 'postpone must not install')
    console.log(index === 0 ? 'update-confirm-incompatible' : 'settings-update-confirm-incompatible')
  }
  console.log('update-postpone-no-install')
} finally {
  await browser?.close()
  await server?.close()
}
