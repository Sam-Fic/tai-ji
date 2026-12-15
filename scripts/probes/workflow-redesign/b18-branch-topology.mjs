#!/usr/bin/env node
/**
 * B18 探针 D（声明拓扑渲染对照 + 共享出口，判定值 B18_PASS——B18 四探针链的收口哨兵）。
 *
 * 断言面（acceptance B18 ⑤⑥）：
 * ⑤ fixtures/workflow-canvas-branch-topology.html 的 4 方案 × 2 阶段 × 5 case = 40 对照
 *    组合不回归（真浏览器 headless Chrome 驱动切换遍历）；实现验收以 declared 方案
 *    2 阶段 × 5 case = 10 组合为准：开跑前全部 pending、全部边 candidate；运行后
 *    42/43 未走 candidate 边分别 2/4 条且已走臂 declared 实线；40 组合可见文本零 `*`
 *    零 `L<行>:<列>`、无 console error、无外部网络请求；
 * ⑥ extension-protocol 共享目录零 @taiji/shared import；./workflow-canvas 开发子出口可
 *    解析（tsx 真实 import）；publishConfig 发布子出口登记在案；check-publish-surface 全绿。
 *
 * 运行：node scripts/probes/workflow-redesign/b18-branch-topology.mjs
 * （acceptance 命令链末位：b18-branch-declared && negative && bounds && topology）
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

import { obs, fact, finish } from './b37-lib.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, '..', '..', '..')
const DEMO_PATH = join(here, 'fixtures', 'workflow-canvas-branch-topology.html')
const CASES = ['37', '38', '42', '43', '50']
const SCHEMES = ['static', 'runtime', 'declared', 'hybrid']

// ── ⑤ 40 组合对照（headless Chrome via playwright-core，system chrome channel）──────
{
  obs('demo.fixture-exists', existsSync(DEMO_PATH), `path=${DEMO_PATH}`)
  const html = readFileSync(DEMO_PATH, 'utf8')
  // 静态门（渲染断言前的形状完备面）：4 方案 tab × 5 case 数据 × 2 阶段切换全在案
  for (const s of SCHEMES) obs(`demo.scheme-tab[${s}]`, html.includes(`id:'${s}'`), `scheme ${s} 在案`)
  for (const c of CASES) obs(`demo.case[${c}]`, html.includes(`id:'${c}'`), `case ${c} 在案`)

  const { chromium } = await import('@playwright/test')
  let browser
  try {
    browser = await chromium.launch({ channel: 'chrome', headless: true })
    const page = await browser.newPage()
    const consoleErrors = []
    const externalRequests = []
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text())
    })
    page.on('request', (req) => {
      const url = req.url()
      if (!url.startsWith('file://') && !url.startsWith('data:')) externalRequests.push(url)
    })
    await page.goto(`file://${DEMO_PATH}`)

    let combos = 0
    const textViolations = []
    for (const scheme of SCHEMES) {
      await page.click(`.tab[data-scheme="${scheme}"]`)
      for (const stage of ['pre', 'post']) {
        const stageLabel = await page.textContent('#stage-toggle')
        const needClick = (await page.getAttribute('#stage-toggle', 'class'))?.includes('active') !== (stage === 'post')
        if (needClick) await page.click('#stage-toggle')
        void stageLabel
        for (const caseId of CASES) {
          const section = page.locator(`#case-${caseId}`)
          const edgeCount = await section.locator('path.edge').count()
          const nodeCount = await section.locator('.node').count()
          const bodyText = await section.textContent()
          if (bodyText.includes('*') || /L\d+:\d+/.test(bodyText)) textViolations.push(`${scheme}/${stage}/${caseId}`)
          obs(`combo[${scheme}/${stage}/case${caseId}].rendered`, edgeCount > 0 || nodeCount > 0, `edges=${edgeCount} nodes=${nodeCount}`)
          combos += 1
        }
      }
    }
    obs('demo.40-combos', combos === 40, `combos=${combos}`)
    obs('demo.zero-star-zero-lcol', textViolations.length === 0, `violations=${JSON.stringify(textViolations)}`)
    obs('demo.no-console-error', consoleErrors.length === 0, `errors=${JSON.stringify(consoleErrors.slice(0, 3))}`)
    obs('demo.no-external-request', externalRequests.length === 0, `requests=${JSON.stringify(externalRequests.slice(0, 3))}`)

    // ── 实现验收：declared 方案 2 阶段 × 5 case = 10 组合 ──
    await page.click('.tab[data-scheme="declared"]')
    await page.click('#stage-toggle') // → pre
    for (const caseId of CASES) {
      const section = page.locator(`#case-${caseId}`)
      const pendingNodes = await section.locator('.node.pending').count()
      const totalNodes = await section.locator('.node').count()
      const candidateEdges = await section.locator('path.edge.candidate').count()
      const solidEdges = await section.locator('path.edge.declared, path.edge.observed').count()
      obs(`declared.pre[case${caseId}].all-pending`, pendingNodes === totalNodes, `pending=${pendingNodes}/${totalNodes}`)
      obs(`declared.pre[case${caseId}].all-candidate`, candidateEdges > 0 && solidEdges === 0, `candidate=${candidateEdges} solid=${solidEdges}`)
    }
    await page.click('#stage-toggle') // → post
    const wantCandidate = { 37: 0, 38: 0, 42: 2, 43: 4, 50: 0 }
    for (const caseId of CASES) {
      const section = page.locator(`#case-${caseId}`)
      const candidateEdges = await section.locator('path.edge.candidate').count()
      const declaredEdges = await section.locator('path.edge.declared').count()
      obs(`declared.post[case${caseId}].untaken-candidates`, candidateEdges === wantCandidate[caseId], `candidate=${candidateEdges} want=${wantCandidate[caseId]}`)
      obs(`declared.post[case${caseId}].taken-solid`, declaredEdges > 0, `declared=${declaredEdges}`)
    }
    // case 42/43 已走臂实线 + 未走候选并存的菱形形态
    const c42Tags = await page.locator('#case-42 .tag').allTextContents()
    obs('declared.post[case42].shape-tags', c42Tags.some((t) => t.includes('显式声明')) && c42Tags.some((t) => t.includes('含未走候选')), `tags=${JSON.stringify(c42Tags)}`)
  } finally {
    await browser?.close()
  }
}

// ── ⑥ 共享出口（./workflow-canvas dev 子出口真实可解析 + publish 登记在案 + 表面检查）──
{
  const pkgPath = join(repo, 'packages', 'extension-protocol', 'package.json')
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
  const devExport = pkg.exports?.['./workflow-canvas']
  const pubExport = pkg.publishConfig?.exports?.['./workflow-canvas']
  const devTargetOf = (e) => (typeof e === 'string' ? e : e?.import ?? e?.default)
  obs('exports.dev-subpath', devExport !== undefined && devTargetOf(devExport) !== undefined, `dev=${JSON.stringify(devExport)}`)
  obs('exports.publish-subpath', pubExport !== undefined, `publish=${JSON.stringify(pubExport)}`)
  const devTarget = devTargetOf(devExport)
  obs('exports.dev-target-exists', typeof devTarget === 'string' && existsSync(join(repo, 'packages', 'extension-protocol', devTarget)), `target=${String(devTarget)}`)
  const pubJs = typeof pubExport === 'object' ? (pubExport.default ?? pubExport.import) : pubExport
  obs('exports.publish-dist-built', typeof pubJs === 'string' && existsSync(join(repo, 'packages', 'extension-protocol', pubJs)), `target=${String(pubJs)}`)

  // 真实 import（dev 子出口解析 + 命名导出在案）
  const tsxCheck = await new Promise((resolveExit) => {
    const child = spawn('npx', ['tsx', '-e', "import('@zhushanwen/extension-protocol/workflow-canvas').then((m) => { const ok = typeof m.deriveWorkflowCanvas === 'function' && typeof m.deriveCanvasEdges === 'function'; console.log(ok ? 'SUBPATH_OK' : 'SUBPATH_MISSING'); process.exit(ok ? 0 : 1) }).catch((e) => { console.log('SUBPATH_ERROR', String(e).slice(0, 120)); process.exit(1) })"], {
      cwd: join(repo, 'packages', 'renderer'),
      encoding: 'utf-8',
      timeout: 120000,
    })
    let out = ''
    child.stdout.on('data', (d) => { out += d })
    child.on('close', (code) => resolveExit({ code, out }))
  })
  obs('exports.dev-subpath-import', tsxCheck.code === 0 && tsxCheck.out.includes('SUBPATH_OK'), `out=${tsxCheck.out.trim().slice(0, 200)}`)

  // check-publish-surface 全绿（发布范围一致性）
  const surface = await new Promise((resolveExit) => {
    const child = spawn('node', ['scripts/check-publish-surface.mjs'], { cwd: repo, encoding: 'utf-8', timeout: 120000 })
    let out = ''
    child.stdout.on('data', (d) => { out += d })
    child.stderr.on('data', (d) => { out += d })
    child.on('close', (code) => resolveExit({ code, out }))
  })
  obs('publish-surface.green', surface.code === 0 && surface.out.includes('全绿'), `tail=${surface.out.trim().split('\n').slice(-1)[0]?.slice(0, 160)}`)
  fact('publish-surface.exit', surface.code)
}

// ── 共享目录零 @taiji/shared import（B18 ⑥ 双保险断言：静态扫描）───────────────────
{
  const canvasDir = join(repo, 'packages', 'extension-protocol', 'src', 'workflow-canvas')
  const strip = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1')
  const offenders = readdirSync(canvasDir).filter((f) => f.endsWith('.ts')).filter((f) => /@taiji\/shared/.test(strip(readFileSync(join(canvasDir, f), 'utf8'))))
  obs('shared.zero-taiji-import', offenders.length === 0, `offenders=${JSON.stringify(offenders)}`)
}

process.exit(finish('B18_PASS'))
