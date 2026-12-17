/**
 * G1-2 ③ Workflow CLI 调用参数契约锁：dev-merge-gates / pr-lifecycle 共享源对 changeset-check.mjs、
 * quality-gates.mjs、pr-pre-merge.sh 的全部调用点必须显式传 --base，且 base 缺省必填校验在场。
 *
 * 背景：dev-merge-gates 曾漏传 --base（脚本自身回退 merge-base(github/main, HEAD)），把整条 dev 线
 * 未发布内容吃进增量口径（443 笔 / 2h12m vs 显式传值 7m）。本锁防同款回潮。
 *
 * 执行形态双轨：本机 pre-commit 校实时 .agents 实体（worktree 内 .agents 是 symlink）；CI 物化
 * refs/skills-snapshot 副本。两侧都没有该文件（如只在仓内跑且 .agents 缺失）→ SKIP 出声不红。
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const REPO_ROOT = resolve(import.meta.dirname, '..', '..')
const SRC_DIR = join(REPO_ROOT, '.agents', 'workflows', 'src')
const FILES = {
  'dev-merge-gates.shared.ts': ['changeset-check.mjs', 'quality-gates.mjs'],
  'pr-lifecycle.shared.ts': ['quality-gates.mjs', 'pr-pre-merge.sh', 'coverage-gate.py', 'metrics-gate.py'],
}
/** 脚本在调用行里的出现形态：字面路径（"scripts/x.mjs"）或常量名（GATES_SCRIPT / CHANGESET_SCRIPT，定义处指向该脚本） */
const MENTIONS = {
  'changeset-check.mjs': ['scripts/changeset-check.mjs', 'CHANGESET_SCRIPT'],
  'quality-gates.mjs': ['scripts/quality-gates.mjs', 'GATES_SCRIPT'],
  'pr-pre-merge.sh': ['scripts/pr-pre-merge.sh'],
  'coverage-gate.py': ['coverage-gate.py'],
  'metrics-gate.py': ['metrics-gate.py'],
}
const mentions = (window, script) => MENTIONS[script].some((m) => window.includes(m))

/** 判定与读取同源：内容在模块加载时一次性读出（try-read），available 即「两份都读到」。
 *  此前的 existsSync 判定 + describe body 二次 readFileSync 存在 TOCTOU 形态缺陷——
 *  判定与消费之间文件消失时以 Failed Suites 形态炸（无 it 结论、CI 归因困难）。 */
const srcCache = Object.fromEntries(
  Object.keys(FILES).map((file) => {
    let text
    try {
      text = readFileSync(join(SRC_DIR, file), 'utf8')
    } catch {
      text = undefined
    }
    return [file, text]
  }),
)
const available = Object.values(srcCache).every((t) => t !== undefined)

describe.skipIf(!available)('G1-2 ③ workflow 共享源 CLI 调用参数契约锁', () => {
  it('存在性（.agents 实体在场；CI 由 refs/skills-snapshot 物化）', () => {
    expect(available).toBe(true)
  })

  for (const [file, scripts] of Object.entries(FILES)) {
    describe(file, () => {
      const src = srcCache[file]

      it('base 缺省必填校验在场（入口参数校验层，先于任何门脚本调用）', () => {
        const checkAt = src.indexOf('参数 base 必填')
        expect(checkAt).toBeGreaterThan(0)
        // 第一个门脚本调用必须在校验之后；观测探针 / git status / 常量定义不算
        const callIdxAll = []
        src.split('\n').forEach((l, i) => { if (/await (runSh|runNode|runGateCapped)\(/.test(l)) callIdxAll.push(i) })
        const srcLines = src.split('\n')
        const firstGateLine = Math.min(...callIdxAll.filter((i) => scripts.some((sc) => mentions(srcLines.slice(i, i + 4).join('\n'), sc))))
        const firstGateCall = srcLines.slice(0, firstGateLine).join('\n').length
        expect(firstGateCall).toBeGreaterThan(0)
        expect(checkAt).toBeLessThan(firstGateCall)
      })

      for (const script of scripts) {
        it(`${script} 的全部调用点都带 --base`, () => {
          const lines = src.split('\n')
          // 调用点 = 该行是 run* 调用，且其参数窗口（本行 + 后 3 行）出现该脚本名
          const callIdx = []
          lines.forEach((l, i) => { if (/await (runSh|runNode|runGateCapped)\(/.test(l)) callIdx.push(i) })
          const hits = callIdx.filter((i) => mentions(lines.slice(i, i + 4).join('\n'), script))
          expect(hits.length, `${file} 未找到 ${script} 调用点（调用形态变了须同步本锁）`).toBeGreaterThan(0)
          for (const i of hits) {
            const window = lines.slice(i, i + 4).join('\n')
            // --base 可直接写字面量，也可经变量（baseRef / base）透传
            expect(window, `${file}:${i + 1} 调 ${script} 缺 --base`).toMatch(/"--base"|\.\.\.extra/)
          }
        })
      }

      it('常量形态的脚本路径定义指向真实脚本（防常量改名后本锁空转）', () => {
        for (const [script, ms] of Object.entries(MENTIONS)) {
          const constName = ms.find((m) => /^[A-Z_]+$/.test(m))
          // 只核本文件实际用到常量形态的脚本（pr-lifecycle 直接写字面路径，无 GATES_SCRIPT 常量）
          if (!constName || !scripts.includes(script) || !src.includes(constName)) continue
          const defRe = new RegExp(`const ${constName} = "scripts/${script.replace(/\./g, '\\.')}"`)
          expect(src, `${file} 的 ${constName} 定义不指向 scripts/${script}`).toMatch(defRe)
        }
      })

      it('不再出现静默回退 merge-base(github/main, HEAD) 作为 base 缺省', () => {
        expect(src).not.toMatch(/base = mb\.exitCode === 0 \? mb\.stdout\.trim\(\) : "main"/)
        expect(src).not.toMatch(/const base = baseRaw !== "" \? baseRaw : "main"/)
      })
    })
  }
})
