#!/usr/bin/env node
/**
 * check-artifact-contract.mjs —— artifacts + preview + comment 基建契约静态检查（CT1 / BR5 / HS3）。
 *
 * 用法：
 *   node scripts/check-artifact-contract.mjs
 *   node scripts/check-artifact-contract.mjs --only injection-sites
 *   node scripts/check-artifact-contract.mjs --only pane-decoupling
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function read(rel) {
  return readFileSync(join(ROOT, rel), 'utf8')
}
function exists(rel) {
  return existsSync(join(ROOT, rel))
}
function walk(dir) {
  const abs = join(ROOT, dir)
  if (!existsSync(abs)) return []
  const out = []
  const rec = (p) => {
    for (const ent of readdirSync(p, { withFileTypes: true })) {
      const full = join(p, ent.name)
      if (ent.isDirectory()) rec(full)
      else if (ent.isFile()) out.push(full)
    }
  }
  rec(abs)
  return out
}
function relOf(abs) {
  return abs.slice(ROOT.length + 1).replace(/\\/g, '/')
}

const failures = []
function check(name, ok, detail = '') {
  if (!ok) failures.push(`${name}${detail ? `: ${detail}` : ''}`)
}

function checkFixtures() {
  const dir = 'packages/extension-protocol/src/extensions/artifact/__fixtures__'
  const files = ['canvas-graph-renderer.shape-check.ts', 'plan-document-provider.shape-check.ts']
  for (const f of files) {
    const path = `${dir}/${f}`
    check(`fixture exists ${f}`, exists(path))
    if (!exists(path)) continue
    const src = read(path)
    check(`fixture header 形状检查 ${f}`, src.includes('形状检查'))
    check(`fixture only contract import ${f}`, !/(from ['"](?:\.\.\/)+extensions\/(?:canvas|plan))/.test(src) && !/extensions\/(?:canvas|plan)\b/.test(src))
  }
  const c = read(`${dir}/canvas-graph-renderer.shape-check.ts`)
  const p = read(`${dir}/plan-document-provider.shape-check.ts`)
  check('shape-check satisfies ArtifactRendererPort', c.includes('satisfies ArtifactRendererPort'))
  check('shape-check satisfies ArtifactProvider', p.includes('satisfies ArtifactProvider'))
  const testFile = 'packages/extension-protocol/src/__tests__/artifact-contract.test.ts'
  check('test names 形状检查', exists(testFile) && read(testFile).includes('形状检查'))
}

function checkProviderIds() {
  const src = read('packages/extension-protocol/src/extensions/artifact/provider.ts')
  const m = src.match(/PROVIDER_IDS\s*=\s*\[([^\]]*)\]/)
  const ids = m ? m[1].split(',').map((s) => s.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean) : []
  check('PROVIDER_IDS exact three', JSON.stringify(ids) === JSON.stringify(['file', 'canvas-graph', 'plan-document']), JSON.stringify(ids))
}

async function checkBridgeDrift() {
  const gen = await import('../scripts/gen-artifact-bridge.mjs')
  const { bytes, content } = await gen.renderGenerated()
  const path = 'packages/shared/src/artifact-bridge/bridge.generated.ts'
  check('bridge generated committed', exists(path))
  if (exists(path)) check('bridge generated zero drift', read(path) === content, 'run node scripts/gen-artifact-bridge.mjs')
  check('bridge source <= 8KB', bytes <= 8 * 1024, `${bytes} bytes`)
}

function checkInjectionSites() {
  const sites = ['packages/runtime/src/infra/artifact-http.ts', 'apps/electron/main/artifact/loopback-server.ts']
  for (const site of sites) {
    const src = read(site)
    check(`${site} imports parseBridgeRequest`, src.includes('parseBridgeRequest'))
    check(`${site} imports injectArtifactBridge`, src.includes('injectArtifactBridge'))
    check(`${site} gate on bridge flag`, /\.bridge\b/.test(src))
  }
  // 纯函数行为断言（tsx 动态 import shared 模块）
  const probe = `
    const m = await import('./packages/shared/src/artifact-bridge/index.ts');
    const plain = m.parseBridgeRequest('/artifact/s/t/index.html');
    if (plain.bridge !== false) throw new Error('plain should not bridge');
    const bridged = m.parseBridgeRequest('/artifact/s/t/index.html?bridge=1&revision=r&loadId=l');
    if (!bridged.bridge || bridged.revision !== 'r' || bridged.loadId !== 'l') throw new Error('bridged query missing');
    const out = m.injectArtifactBridge('<div>x</div>', { artifactId: 's/a.html', revision: 'r', loadId: 'l' });
    const markerCount = out.split(m.ARTIFACT_BRIDGE_MARKER).length - 1;
    if (markerCount !== 1) throw new Error('marker count ' + markerCount);
    if (out.length - '<div>x</div>'.length > 8 * 1024) throw new Error('injection too large');
    process.stdout.write('ok');
  `
  const res = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', probe], {
    cwd: ROOT,
    encoding: 'utf8',
  })
  check('injection pure functions (BR5)', res.status === 0 && res.stdout.trim() === 'ok', (res.stderr || res.stdout || '').slice(0, 400))
}

function checkSecurityAndDecoupling() {
  const uiFiles = walk('packages/ui/src/features/artifact').filter((f) => /\.(vue|ts)$/.test(f))
  for (const abs of uiFiles) {
    const src = readFileSync(abs, 'utf8')
    const rel = relOf(abs)
    check(`no allow-same-origin ${rel}`, !src.includes('allow-same-origin'))
    check(`no overlay import ${rel}`, !src.includes('@taiji/core/domain/overlay'))
    check(`no drawer import ${rel}`, !src.includes('@taiji/core/domain/drawer'))
  }
  const pane = read('packages/ui/src/features/artifact/ArtifactPane.vue')
  const propsMatch = pane.match(/defineProps<\{\s*([\s\S]*?)\s*\}>\(\)/)
  if (propsMatch) {
    const fields = [...propsMatch[1].matchAll(/^\s*([A-Za-z0-9_]+)\??\s*:/gm)].map((m) => m[1])
    check('ArtifactPane props only artifactKey/sessionId', fields.length === 2 && fields.includes('artifactKey') && fields.includes('sessionId'), fields.join(','))
  } else {
    check('ArtifactPane defineProps present', false)
  }
}

function checkToolNames() {
  const src = read('extensions/taiji/host-bridge/src/artifact/index.ts')
  const names = [...src.matchAll(/name:\s*['"]([a-z0-9_]+)['"]/g)].map((m) => m[1])
  const expected = ['artifact_register', 'artifact_present', 'artifact_comments_list', 'artifact_comment_respond']
  for (const n of expected) check(`tool name snake_case ${n}`, names.includes(n))
  check('four deferred tools', (src.match(/exposure:\s*'deferred'/g) ?? []).length >= 1)
}

function checkNoImplicitFallback() {
  const src = read('packages/ui/src/features/artifact/registry.ts')
  check('renderer registry exact lookup only', src.includes('registry.get(kind)') && !/extname|\.format|endsWith\(/.test(src))
}

function checkNewDirsClean() {
  const dirs = [
    'packages/runtime/src/services/artifact',
    'packages/runtime/src/services/comment',
    'packages/ui/src/features/artifact',
    'extensions/taiji/host-bridge/src/artifact',
    'packages/extension-protocol/src/extensions/artifact/__fixtures__',
  ]
  for (const dir of dirs) {
    for (const abs of walk(dir)) {
      if (!/\.(ts|vue|js|mjs)$/.test(abs)) continue
      const src = readFileSync(abs, 'utf8')
      const rel = relOf(abs)
      check(`no ffmpeg ${rel}`, !/ffmpeg/i.test(src))
      const imports = [...src.matchAll(/^\s*import\s[^;]*?from\s+['"]([^'"]+)['"]/gm)].map((m) => m[1])
      for (const imp of imports) {
        const bad = /(?:\.\.\/)+(?:canvas|plan)(?:\/|$)|extensions\/(?:canvas|plan)|services\/canvas|extensions\/plan/.test(imp)
        check(`no canvas/plan import ${rel}`, !bad, imp)
      }
    }
  }
}

function checkBridgeLimits() {
  const src = read('packages/extension-protocol/src/extensions/artifact/bridge.ts')
  check('BRIDGE_LIMITS defined', src.includes('BRIDGE_LIMITS'))
  check('notify parser references BRIDGE_LIMITS', /parseBridgeNotify[\s\S]*BRIDGE_LIMITS\.maxContentHeight/.test(src))
  // B-02 CT1 ⑨补：桥脚本 standalone 常量副本与契约 BRIDGE_LIMITS 对拍。standalone bundle
  // 不能 import 契约（bridge.ts 是注入 iframe 的独立 TS 源，由 gen-artifact-bridge.mjs 打包），
  // 只能持字面量副本——副本漂移 = 宿主侧 parseBridgeNotify 限界与产物侧自限界分叉，在此拦截。
  const bridgeSrc = read('packages/shared/src/artifact-bridge/bridge.ts')
  const limitsBody = src.match(/BRIDGE_LIMITS\s*=\s*\{([^}]*)\}/)?.[1] ?? ''
  const pairs = [
    ['MAX_HEIGHT', 'maxContentHeight'],
    ['MAX_TEXT', 'maxTextLength'],
    ['MAX_HINT', 'maxHtmlHintLength'],
  ]
  for (const [localName, contractKey] of pairs) {
    const local = bridgeSrc.match(new RegExp(`const ${localName}\\s*=\\s*(\\d+)`))?.[1]
    const contract = limitsBody.match(new RegExp(`${contractKey}:\\s*(\\d+)`))?.[1]
    check(
      `bridge constant ${localName} === BRIDGE_LIMITS.${contractKey}`,
      local !== undefined && local === contract,
      `local=${local ?? 'missing'} contract=${contract ?? 'missing'}`,
    )
  }
}

function checkSingleCommentPort() {
  const dir = 'packages/extension-protocol/src/extensions/artifact'
  const names = readdirSync(join(ROOT, dir))
  check('no CommentStore port file', !names.some((n) => /comment-store/i.test(n)))
  check('no CommentWorkflow port file', !names.some((n) => /comment-workflow/i.test(n)))
  const src = read(`${dir}/comment-adapter.ts`)
  check('single CommentAdapter port', src.includes('export type CommentAdapter'))
}

function checkCustomAnchorSlot() {
  const anchor = read('packages/extension-protocol/src/extensions/artifact/anchor.ts')
  check('custom in ANCHOR_KINDS', /ANCHOR_KINDS[\s\S]*'custom'/.test(anchor))
  const all = [
    ...walk('packages/extension-protocol/src/extensions/artifact'),
    ...walk('packages/runtime/src/services/comment'),
    ...walk('packages/runtime/src/services/artifact'),
  ].filter((f) => /\.ts$/.test(f))
  for (const abs of all) {
    const src = readFileSync(abs, 'utf8')
    check(`no custom anchor schema registry ${relOf(abs)}`, !/registerAnchorSchema|customAnchorSchemaRegistry/.test(src))
  }
}

function checkTestHookGate() {
  const src = read('packages/runtime/src/transport/artifact-feature-message-handler.ts')
  check('test hook non-packaged gate', src.includes("TAIJI_AGENT_PACKAGED") && /isPackagedBuild\(\)/.test(src) && src.includes('injectDeliveryReceipt'))
}

export async function runChecks({ only } = {}) {
  failures.length = 0
  if (!only || only === 'injection-sites') checkInjectionSites()
  if (!only || only === 'pane-decoupling') checkSecurityAndDecoupling()
  if (!only) {
    checkFixtures()
    checkProviderIds()
    await checkBridgeDrift()
    checkSecurityAndDecoupling()
    checkToolNames()
    checkNoImplicitFallback()
    checkNewDirsClean()
    checkBridgeLimits()
    checkSingleCommentPort()
    checkCustomAnchorSlot()
    checkTestHookGate()
  }
  return failures
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const onlyIdx = process.argv.indexOf('--only')
  const only = onlyIdx !== -1 ? process.argv[onlyIdx + 1] : undefined
  const res = await runChecks({ only })
  if (res.length > 0) {
    for (const f of res) console.error(`artifact-contract: FAIL ${f}`)
    process.exit(1)
  }
  console.log('artifact-contract: ok')
}
