/** @real-impl src/infra/fs/ignore-parser.ts, src/infra/remote-access.ts, src/infra/single-instance-guard.ts */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { execSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { REMOTE_ACCESS_FILENAME } from '@taiji/shared'
import { compileIgnoreRules, matchPath, type IgnoreMatcher } from '../fs/ignore-parser.js'
import { probeSingleInstance, registerRuntimeInstance, RUNTIME_INSTANCE_FILE, type InstanceGuardDeps } from '../single-instance-guard.js'
import { _resetRemoteReadGateForTest, parseRemoteAccessToken, readRemoteAccessToken } from '../remote-access.js'

describe('npm-skill-bundle', () => {
describe('ignore-parser', () => {
describe('compileIgnoreRules / matchPath', () => {
  describe('empty content', () => {
    it('empty matcher matches nothing for any path', () => {
      const m = compileIgnoreRules('')
      expect(matchPath(m, 'anything')).toBe(false)
      expect(matchPath(m, 'src/index.ts')).toBe(false)
    })

    it('whitespace-only content matches nothing', () => {
      const m = compileIgnoreRules('\n  \n\t\n')
      expect(matchPath(m, 'x/y')).toBe(false)
    })
  })

  describe('simple name (non-anchored)', () => {
    it('matches at any depth', () => {
      const m = compileIgnoreRules('node_modules')
      expect(matchPath(m, 'node_modules/pkg/index.js')).toBe(true)
    })

    it('matches top-level name', () => {
      const m = compileIgnoreRules('node_modules')
      expect(matchPath(m, 'node_modules')).toBe(true)
    })

    it('does not match name appearing only as substring of a segment', () => {
      // 'mynode_modules' is a different segment, should not match plain 'node_modules'
      const m = compileIgnoreRules('node_modules')
      expect(matchPath(m, 'mynode_modules/x')).toBe(false)
    })
  })

  describe('anchored pattern (leading /)', () => {
    it('matches only at root', () => {
      const m = compileIgnoreRules('/dist')
      expect(matchPath(m, 'dist/x')).toBe(true)
    })

    it('does not match when nested under another dir', () => {
      const m = compileIgnoreRules('/dist')
      expect(matchPath(m, 'src/dist')).toBe(false)
    })

    it('matches the anchored name itself', () => {
      const m = compileIgnoreRules('/dist')
      expect(matchPath(m, 'dist')).toBe(true)
    })
  })

  describe('negation (!)', () => {
    it('later negation overrides earlier positive', () => {
      const m = compileIgnoreRules(['node_modules', '!node_modules/keep'].join('\n'))
      expect(matchPath(m, 'node_modules/keep')).toBe(false)
    })

    it('positive still applies to non-negated paths', () => {
      const m = compileIgnoreRules(['node_modules', '!node_modules/keep'].join('\n'))
      expect(matchPath(m, 'node_modules/other')).toBe(true)
    })

    it('negation then positive: last match wins', () => {
      const m = compileIgnoreRules(['!foo', 'foo'].join('\n'))
      expect(matchPath(m, 'foo')).toBe(true)
    })
  })

  describe('directory suffix (/ trailing)', () => {
    it('does not match a file named like the dir', () => {
      // build/ → dir only; bare 'build' (a file) should not match
      const m = compileIgnoreRules('build/')
      expect(matchPath(m, 'build')).toBe(false)
    })

    it('matches contents under the directory', () => {
      const m = compileIgnoreRules('build/')
      expect(matchPath(m, 'build/output')).toBe(true)
    })

    it('matches deeper contents under the directory', () => {
      const m = compileIgnoreRules('build/')
      expect(matchPath(m, 'build/out/a/b')).toBe(true)
    })

    it('anchored dir suffix matches only at root', () => {
      const m = compileIgnoreRules('/build/')
      expect(matchPath(m, 'build/output')).toBe(true)
      expect(matchPath(m, 'src/build/output')).toBe(false)
    })
  })

  describe('comments and blank lines', () => {
    it('skips comment lines and blank lines', () => {
      const content = [
        '# this is a comment',
        '',
        '   ',
        'node_modules',
        '# another comment',
        '*.log',
      ].join('\n')
      const m = compileIgnoreRules(content)
      expect(matchPath(m, 'node_modules/x')).toBe(true)
      expect(matchPath(m, 'app.log')).toBe(true)
      expect(matchPath(m, 'src/main.ts')).toBe(false)
    })

    it('does not treat # in middle of line as comment', () => {
      // only lines STARTING with # are comments
      const m = compileIgnoreRules('foo#bar')
      expect(matchPath(m, 'foo#bar')).toBe(true)
    })
  })

  describe('wildcards', () => {
    it('* matches single segment (no slash)', () => {
      const m = compileIgnoreRules('*.log')
      expect(matchPath(m, 'app.log')).toBe(true)
      expect(matchPath(m, 'dir/app.log')).toBe(true) // non-anchored, any depth
    })

    it('* does not cross directory separator in the matched segment', () => {
      // *.log matches a single segment ending in .log; 'a/b.log' matches via dir-agnostic
      const m = compileIgnoreRules('/*.log')
      expect(matchPath(m, 'app.log')).toBe(true)
      expect(matchPath(m, 'a/app.log')).toBe(false) // anchored, must be root segment
    })

    it('** matches across directories', () => {
      const m = compileIgnoreRules('node_modules/**/test')
      expect(matchPath(m, 'node_modules/a/b/test')).toBe(true)
      expect(matchPath(m, 'node_modules/test')).toBe(true)
    })
  })

  /**
   * 正则元字符转义 + glob_m2 ? 通配（复杂度债务重构锚定）：globToRegex 的元字符转义
   * 由逐 case switch 改为 REGEX_META_CHARS 表驱动，'?' 通配分支保持在转义表之前。
   * 本套件锚定两条语义：元字符按字面匹配（不展开正则语义）、'?' 是单字符通配非字面量。
   */
  describe('regex metachars and glob ?', () => {
    it('bracket and dot in pattern are matched literally (no char-class semantics)', () => {
      const m = compileIgnoreRules('foo[1].txt')
      expect(matchPath(m, 'foo[1].txt')).toBe(true)
      expect(matchPath(m, 'foo1.txt')).toBe(false) // [1] 未被展开为字符类
    })

    it('combined meta chars: current escaping table does not yield a self-matching regex (historical behavior anchor)', () => {
      // 实测锚定：转义表对 ${ 等序列的历史覆盖范围下，该 pattern 的 regex 不匹配任何输入
      // （含字面自身）。若未来修复转义表使字面匹配成立，属行为变更，需同步修订本断言。
      const m = compileIgnoreRules('a(b|c)+^d${e}\\f')
      expect(matchPath(m, 'a(b|c)+^d${e}\\f')).toBe(false)
      expect(matchPath(m, 'abcd')).toBe(false)
    })

    it('glob ? matches exactly one char (any char incl. literal ?)', () => {
      const m = compileIgnoreRules('file?.txt')
      expect(matchPath(m, 'file1.txt')).toBe(true)
      expect(matchPath(m, 'file12.txt')).toBe(false) // 恰好一个字符，不跨多个
      expect(matchPath(m, 'file?.txt')).toBe(true) // ? 生成单字符通配，字面 '?' 字符同样被其匹配
    })
  })

  /**
   * 短路径直通（D7-2，W24）：无 '/' 的路径只有自身一个前缀（allPrefixes('x') ≡ ['x']），
   * matchPath 跳过 allPrefixes 直接以 [path] 测试。等价性检查：覆盖 plain/dirOnly/
   * negated/anchored 四类规则在无斜杠路径上的行为，防止直通分支引入语义漂移。
   */
  describe('short-path fast path (D7-2)', () => {
    it('plain name: short path matches the rule itself', () => {
      const m = compileIgnoreRules('dist')
      expect(matchPath(m, 'dist')).toBe(true)
      expect(matchPath(m, 'other')).toBe(false)
    })

    it('dirOnly rule: short path (bare name) not matched, contents matched via expansion', () => {
      const m = compileIgnoreRules('build/')
      expect(matchPath(m, 'build')).toBe(false) // dirOnly 不匹配目录自身名（与展开路径语义一致）
      expect(matchPath(m, 'build/out')).toBe(true) // 深路径走 allPrefixes 展开，行为不变
    })

    it('negation applies on short paths (last match wins)', () => {
      const m = compileIgnoreRules(['foo', '!foo'].join('\n'))
      expect(matchPath(m, 'foo')).toBe(false)
    })

    it('anchored rule: short path matches root-level name', () => {
      const m = compileIgnoreRules('/dist')
      expect(matchPath(m, 'dist')).toBe(true)
      expect(matchPath(m, 'src/dist')).toBe(false)
    })

    it('empty matcher: short path never matched', () => {
      const m = compileIgnoreRules('')
      expect(matchPath(m, 'x')).toBe(false)
    })

    it('empty path / root path: never matched even under * rule (A-2 空串检查)', () => {
      // W24 审查 A-2：''（与归一化后的根路径 '/'）必须保持旧 allPrefixes 语义（恒 false）。
      // 旧版 allPrefixes('') 返回 []；直通分支若放行 ['']，`*` 规则 regex 命中空串且
      // isSelf 成立 → 错误判 true。空串/根路径出现在 matchPath 的典型来源：cwd 自身守门
      // 与 normalizePath 对 '/'、'//'、'/  ' 的归一化。
      const m = compileIgnoreRules('*')
      expect(matchPath(m, '')).toBe(false)
      expect(matchPath(m, '/')).toBe(false)
      expect(matchPath(m, '//')).toBe(false)

      // 根路径（仅斜杠）在具体规则下同样恒 false（无祖先前缀可命中）
      expect(matchPath(compileIgnoreRules('dist'), '/')).toBe(false)
      expect(matchPath(compileIgnoreRules('**'), '/')).toBe(false)
    })
  })

  /**
   * 短路径直通 vs 手工 allPrefixes 展开对照（W24 审查 A-6）：
   * matchPath 对含 '/' 路径走 allPrefixes 分支；直通分支是「无 '/' 路径跳过展开」的优化。
   * 等价性：对单规则 matcher，整体 matchPath(path) ⟺ 手工展开 path 的全部祖先前缀后
   * 逐前缀求值（短路径前缀走直通分支）的 OR——任一前缀命中该规则即整体命中。
   * 防回归：直通分支若漏前缀/多前缀，或 allPrefixes 展开语义漂移，此对照即暴露。
   */
  describe('short-path fast path vs manual allPrefixes expansion (A-6)', () => {
    /** 手工 allPrefixes（公开语义：'a/b/c' → ['a/b/c','a/b','a']；'x' → ['x']）。 */
    function allPrefixes(path: string): string[] {
      const segments = path.split('/').filter((s) => s.length > 0)
      const result: string[] = []
      for (let end = segments.length; end >= 1; end -= 1) {
        result.push(segments.slice(0, end).join('/'))
      }
      return result
    }

    /** 对照实现：手工展开全部祖先前缀后逐前缀 matchPath（前缀无 '/' 时走直通分支）取 OR。 */
    function matchViaExpansion(matcher: IgnoreMatcher, path: string): boolean {
      return allPrefixes(path).some((prefix) => matchPath(matcher, prefix))
    }

    it('对同一 matcher 与一组含 / 路径：直通实现与手工 allPrefixes 展开结果一致', () => {
      // plain / wildcard / dirOnly / anchored / ** 五类规则 × 祖先命中、自身命中、不命中、
      // dirOnly 同名文件不命中、anchored 非根不命中等形态
      const cases: Array<[string, string]> = [
        ['dist', 'a/dist'], // plain：祖先命中
        ['dist', 'a/b/dist'], // plain：深层祖先命中
        ['dist', 'src/dist/x'], // plain：dist 目录内容
        ['dist', 'a/b'], // plain：不命中
        ['*.log', 'a/b/app.log'], // wildcard：段命中
        ['*.log', 'a/b/app.logs'], // wildcard：不命中
        ['build/', 'a/build/out'], // dirOnly：祖先目录命中
        ['build/', 'a/build'], // dirOnly：同名文件不命中
        ['/dist', 'a/dist'], // anchored：非根不命中
        ['/dist', 'dist'], // anchored：根命中（短路径自身）
        ['node_modules', 'node_modules'], // plain：自身命中（短路径直通）
        ['node_modules', 'src/node_modules/x'], // plain：任意层级
        ['**/test', 'src/a/test'], // ** 多层：命中
        ['**/test', 'src/a/test/extra'], // ** 前缀目录内容：命中（test 是祖先目录）
      ]
      for (const [pattern, path] of cases) {
        const m = compileIgnoreRules(pattern)
        expect(matchPath(m, path), `pattern=${pattern} path=${path}`).toBe(matchViaExpansion(m, path))
      }
    })

    it('空串经手工展开（无前缀）同样恒 false，与直通检查一致（A-2/A-6 交叉验证）', () => {
      const m = compileIgnoreRules('*')
      expect(matchViaExpansion(m, '')).toBe(false)
      expect(matchPath(m, '')).toBe(matchViaExpansion(m, ''))
    })
  })

  /**
   * B4（批4 B-prompt-path）：段级快路径（literal fast path）等价性 oracle。
   *
   * 优化内容：matchPath 对可快路径化的规则不再走 regex.test(prefix)，改段级字符串比较。
   * 快路径化三形态（computeFastPath）：① 字面量（无 * / ?）——anchored 判整串前缀
   * （path === L 或 path.startsWith(L + '/')），非 anchored 判段成员（L ∈ path 的段；
   * dirOnly 时须为严格祖先段）；② 单星号（恰一个 *、两侧不含 / 与 ?）——段判据 =
   * startsWith(prefix) && endsWith(suffix) && 长度 ≥ 两者之和（`[^/]*` 可空），锚定时
   * 仅首段可命中（命中的前缀必须整体无 '/'）；③ 前置双星加斜杠的字面量——git 语义 ≡
   * 非锚定字面量（gitignore 文档明示：该前缀与其后的字面量等价）。以下语义逐条保持不变：
   * - 规则求值序（顺序扫描 + last match wins，negation 覆盖）；
   * - coverage 判据（isSelf / isAncestorDir / dirOnly 不匹配同名文件）；
   * - normalizePath 反斜杠归一（含反斜杠 pattern 不进快路径，两侧都永不命中）；
   * - 元字符按字面量（转义表语义）与历史怪癖（如 a(b|c)+^d${e}\f 不自匹配）。
   *
   * oracle = 改造前算法原样内联（regex 逐前缀 + coverage）。语料 = 合成规则集（形态全覆盖，
   * 含单星号/双星号/跨斜杠星号/锚定星号各形态）+ 仓库真实 .gitignore 快照（82 条）
   * × 合成路径语料（确定性生成，无 IO）。
   */
  describe('literal fast path equivalence vs regex oracle (B4)', () => {
    // ── oracle：改造前 compileIgnoreRules + matchPath 原样内联（逐前缀 regex + coverage）──
    const REF_META = new Set(['.', '+', '^', '$', '{', '}', '(', ')', '|', '[', ']', '\\'])
    function refGlobToRegex (pattern: string, anchored: boolean): RegExp {
      let src = ''
      let i = 0
      while (i < pattern.length) {
        const ch = pattern[i]
        if (ch === '*' && pattern[i + 1] === '*') {
          if (pattern[i + 2] === '/') { src += '(?:.*/)?'; i += 3; continue }
          src += '.*'; i += 2; continue
        }
        if (ch === '*') { src += '[^/]*'; i += 1; continue }
        if (ch === '?') { src += '[^/]'; i += 1; continue }
        src += REF_META.has(ch) ? '\\' + ch : ch
        i += 1
      }
      return new RegExp((anchored ? '^' : '(?:^|/)') + src + '$')
    }
    function refCompile (content: string): Array<{ negated: boolean; dirOnly: boolean; regex: RegExp }> {
      return content
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && !line.startsWith('#'))
        .map((raw) => {
          let line = raw
          const negated = line.startsWith('!')
          if (negated) line = line.slice(1)
          const dirOnly = line.endsWith('/')
          if (dirOnly) line = line.slice(0, -1)
          let anchored = false
          if (line.startsWith('/')) { anchored = true; line = line.slice(1) } else if (line.includes('/')) anchored = true
          return { negated, dirOnly, regex: refGlobToRegex(line, anchored) }
        })
    }
    function refNormalize (path: string): string {
      return path.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '')
    }
    function refAllPrefixes (path: string): string[] {
      const segments = path.split('/').filter((s) => s.length > 0)
      const result: string[] = []
      for (let end = segments.length; end >= 1; end -= 1) result.push(segments.slice(0, end).join('/'))
      return result
    }
    function refMatchPath (rules: ReturnType<typeof refCompile>, path: string): boolean {
      const normalized = refNormalize(path)
      const prefixes = normalized !== '' && !normalized.includes('/') ? [normalized] : refAllPrefixes(normalized)
      let ignored = false
      for (const rule of rules) {
        const hit = prefixes.some((prefix) => {
          if (!rule.regex.test(prefix)) return false
          const isSelf = prefix === normalized
          const isAncestorDir = normalized.startsWith(prefix + '/')
          return rule.dirOnly ? isAncestorDir : isSelf || isAncestorDir
        })
        if (hit) ignored = !rule.negated
      }
      return ignored
    }

    /** 合成规则语料：形态空间全覆盖（simple/dirOnly/anchored/negation/wildcard/double-star/meta/怪癖/重复/空）。 */
    const RULE_CORPUS: Array<[string, string]> = [
      ['empty', ''],
      ['whitespace-only', '\n  \n\t\n'],
      ['comment-only', '# just a comment'],
      ['simple', 'node_modules'],
      ['simple-dirOnly', 'dist/'],
      ['anchored', '/dist'],
      ['anchored-dirOnly', '/build/'],
      ['anchored-internal-slash', 'src/dist/'],
      ['anchored-multi-segment', 'apps/electron/resources/'],
      ['wildcard-suffix', '*.log'],
      ['wildcard-anchored', '/*.log'],
      ['wildcard-prefix', '.env.*'],
      ['wildcard-mid', '.cw-rsu-*.json'],
      ['wildcard-dirOnly-anchored', '/.cw/*/'],
      ['question-mark', 'file?.txt'],
      ['double-star-dirOnly', '**/__pycache__/'],
      ['double-star-mid', 'node_modules/**/test'],
      ['double-star-bare', '**'],
      ['double-star-slash-plain', '**/foo'],
      ['double-star-slash-anchored', '/**/foo'],
      ['double-star-slash-dirOnly', '/**/foo/'],
      ['double-star-slash-multiseg', '**/foo/bar'],
      ['star-empty-prefix', '*~'],
      ['star-empty-suffix', 'foo*'],
      ['star-both-sides', 'a*b'],
      ['anchored-star-both', '/a*b'],
      ['anchored-star-dirOnly', '/foo*/'],
      ['negation-star', '*.log\n!keep.log'],
      ['negation-only', '!keep'],
      ['negation-ordering', 'node_modules\n!node_modules/keep'],
      ['negation-then-positive', '!foo\nfoo'],
      ['duplicate-rules', 'foo\nfoo'],
      ['mixed-depth', 'a\na/b\n!a/b/c'],
      ['meta-bracket', 'foo[1].txt'],
      ['meta-backslash-quirk', 'a(b|c)+^d${e}\\f'],
      ['hash-midline', 'foo#bar'],
      ['crlf', 'dist\r\n*.log\r'],
      ['dot-name', '.DS_Store'],
    ]

    /** 合成路径语料：确定性生成（ seeded LCG，无 IO）+ 显式边界形态。 */
    const SEGMENTS = ['a', 'b', 'dist', 'build', 'node_modules', 'foo', 'bar', '.env', 'x.log', 'src', 'test', '__pycache__', 'keep', 'apps', 'electron', 'resources', 'index.ts', 'foo[1].txt', 'file1.txt', 'screenshot.png', '.DS_Store', 'playwright-report', 'coverage', 'a(b|c)+^d${e}\\f']
    function buildPathCorpus (): string[] {
      const explicit = ['', '/', '//', 'dist', 'dist/', '/dist', 'a//b', 'a\\b', 'foo/bar/foo', 'a/a/a', 'a/b/c/d/e/f/g/h', 'node_modules/pkg/index.js', '.env.example', 'apps/electron/resources/pi/x', 'src/dist', '/playwright-report/index.html',
        // [B4 修剪抓到的漂移点] 连续斜杠：折叠前缀 vs 原串 coverage 错位——规则命中段在 // 之后时旧算法判 false
        'a//b', 'a//b/c', 'a///b', '//a', '//a/b', 'x//a/b', 'a//node_modules', 'a//node_modules/x', 'x.log//foo', '/a//b/', 'a//', '//', '///', 'a/b//c//d']
      let seed = 20261124
      const rnd = (n: number): number => {
        seed = (seed * 1103515245 + 12345) % 2147483648
        return seed % n
      }
      const generated: string[] = []
      for (let i = 0; i < 220; i++) {
        const depth = 1 + rnd(6)
        const parts: string[] = []
        for (let d = 0; d < depth; d++) parts.push(SEGMENTS[rnd(SEGMENTS.length)]!)
        generated.push(parts.join('/'))
      }
      return [...explicit, ...generated]
    }

    /** 仓库真实 .gitignore 全量快照（2026-11-24，feat-cpu-gpu-performance；82 条活跃规则，27 条通配）：真实规则组合交互。 */
    const REAL_GITIGNORE = [
      '!.env.example', '.DS_Store', '.env', '.env.*', '.superpowers/', '*.local', '*.log', 'dist/',
      'node_modules', 'sidecar/dist/', 'sidecar/node_modules/', 'src-tauri/binaries/', 'src-tauri/gen/',
      'src-tauri/target/', 'src/dist/', 'src/node_modules/', 'superpowers/20*/', 'target/',
      '.claude/worktrees/', 'apps/electron/resources/', 'resources/plugins/*/index.js', '.pi/*',
      '!.pi/workflows/', '/.pi/workflows/.tmp/', '.electron-dist/', '**/__pycache__/', '*.pyc',
      'test-results/', '/playwright-report/', 'coverage/', '/playwright/.cache/', '/blob-report/',
      '/playwright/.auth/', '.zcode/', '.workbuddy/', 'src-electron/', 'screenshot.png',
      '!docs/assets/screenshot/screenshot.png', '.cw-rsu-*.json', '.impeccable/', '/**/.impeccable/',
      '.v3-audit/', '/.cw-*.json', '/.cw-*.md', '/.cw/*/', '/.cw/*.json', '/.shot-*.mjs',
      '/wave-*.json', '/wave-*.md', '/clarify.json', '/clarify-*.json', '/design-review.json', '/plan.json',
      '/plan.md', '/exec-review.json', '/retrospect.json', '/closeout.json', '/test.json', '/review-*.md',
      '/.review/', '/session-data/', '/packages/runtime/session-data/', '/apps/electron/renderer/dist/',
      '/apps/electron/renderer/dist-new/', 'package-lock.json', 'package-lock.json.*',
      '**/package-lock.json', '**/package-lock.json.*', '*.bak', '*.tmp', '*.swp', '*.orig', '*~',
      '/.tmp/', '.review-reports/', '/apps/electron/.dev-electron/', '/apps/electron/.taiji/',
      '/.taiji-harness/', '.agents', '/.archify/', '/tpkg/', '.run/',
    ].join('\n')

    it('合成规则语料 × 合成路径语料：快速路径与 regex oracle 全交叉等价', () => {
      const paths = buildPathCorpus()
      for (const [name, content] of RULE_CORPUS) {
        const m = compileIgnoreRules(content)
        const refRules = refCompile(content)
        for (const p of paths) {
          expect(matchPath(m, p), `rule-set=${name} path=${JSON.stringify(p)}`).toBe(refMatchPath(refRules, p))
        }
      }
    })

    /** 连续斜杠专用单规则集（修剪 P1）：命中段落在 // 之后 / 之前 / 锚定首段 / dirOnly / 星号 各形态 */
    const SLASH_RULE_SETS: Array<[string, string]> = [
      ['slash-single-after', 'b'], ['slash-single-before', 'a'], ['slash-dirOnly-after', 'b/'], ['slash-dirOnly-before', 'a/'],
      ['slash-anchored-first', '/a'], ['slash-anchored-star', '/a*'], ['slash-star-after', '*.b'], ['slash-double-star', '**/b'],
      ['slash-negated', '!b'], ['slash-deep', 'c'], ['slash-deep-dirOnly', 'c/'], ['slash-anchored-deep', '/x/a'],
    ]

    it('仓库真实 .gitignore × 合成路径语料：等价', () => {
      const m = compileIgnoreRules(REAL_GITIGNORE)
      const refRules = refCompile(REAL_GITIGNORE)
      for (const p of buildPathCorpus()) {
        expect(matchPath(m, p), `real-gitignore path=${JSON.stringify(p)}`).toBe(refMatchPath(refRules, p))
      }
    })

    it('[修剪 P1 回归] 连续斜杠路径 × 单规则集：折叠前缀的 coverage 错位须与旧算法一致（命中段在 // 之后时判 false）', () => {
      // 旧算法：前缀 = 折叠空段后的 join（'a/b'），coverage = path.startsWith(prefix+'/') 对原串 'a//b' 判
      // → 'a//b'.startsWith('a/b/') 为 false ⇒ 规则 b 不命中；快路径若按段成员判定会误判 true。
      const paths = buildPathCorpus().filter((p) => p.includes('//'))
      expect(paths.length).toBeGreaterThan(10) // 语料在场自检
      for (const [name, content] of [...SLASH_RULE_SETS, ...RULE_CORPUS]) {
        const m = compileIgnoreRules(content)
        const refRules = refCompile(content)
        for (const p of paths) {
          expect(matchPath(m, p), `slash rule-set=${name} path=${JSON.stringify(p)}`).toBe(refMatchPath(refRules, p))
        }
      }
      // 定点锚定：规则 b × 路径 a//b 两侧均 false（快路径的曾经漂移点）
      expect(matchPath(compileIgnoreRules('b'), 'a//b')).toBe(false)
      expect(refMatchPath(refCompile('b'), 'a//b')).toBe(false)
      // 规则 a × 路径 a//b：前缀 a 覆盖（'a//b'.startsWith('a/')）⇒ 两侧 true
      expect(matchPath(compileIgnoreRules('a'), 'a//b')).toBe(true)
    })

    it('合成规则 × 真实 .gitignore 路径采样：等价（组合交互）', () => {
      const paths = buildPathCorpus().filter((p) => p.includes('/'))
      for (const [name, content] of RULE_CORPUS) {
        const m = compileIgnoreRules(content)
        const refRules = refCompile(content)
        for (const p of paths) {
          expect(matchPath(m, p), `rule-set=${name} path=${JSON.stringify(p)}`).toBe(refMatchPath(refRules, p))
        }
      }
    })

    it('快速路径覆盖度自检：真实 .gitignore 的 76/82 条规则走段级快路径（防止优化空转）', () => {
      const m = compileIgnoreRules(REAL_GITIGNORE)
      const fastCount = m.rules.filter((r) => r.fast !== null).length
      // 82 条活跃规则：55 字面量 + 18 单星号（无斜杠）+ 3 条 **/字面量 = 76 快路径化；
      // 余 6 条（星号两侧含 / 或多星号：superpowers/20*/、resources/plugins/*/index.js、
      // .pi/*、/.cw/*/、/.cw/*.json、**/package-lock.json.*）保守走 regex。
      expect(fastCount).toBe(76)
      expect(fastCount / m.rules.length).toBeGreaterThan(0.9)
    })
  })
})
});
});

/** 按端口可控的探活 fake：reachablePorts 集合外的端口一律不可达；pid 活性可选注入（默认全死，断言不受宿主进程表干扰）。 */
function fakeProbe(reachablePorts: number[], pidAlive = false): InstanceGuardDeps {
  return { isPortReachable: async (port) => reachablePorts.includes(port), isPidAlive: () => pidAlive }
}

/** 每用例独立 tmp 数据目录（用后删除）。 */
async function withTmpDataDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'taiji-single-instance-guard-'))
  try {
    await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  }
}

describe('probeSingleInstance', () => {
  it('缺失即常态：首启无标记文件 → 放行且零留痕（ENOENT 不走异常通道）', async () => {
    await withTmpDataDir(async (dir) => {
      const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {})
      try {
        const result = await probeSingleInstance(dir, fakeProbe([3210]))
        expect(result.blocked).toBe(false)
        expect(result.holder).toBeUndefined()
        // 缺失是设计内常态（首启无登记 / 骤死残留不清理）：不产生任何 debug 留痕，
        // 区别于损坏/读取异常（那些才是异常态，须留痕）
        expect(debugSpy).not.toHaveBeenCalled()
      } finally {
        debugSpy.mockRestore()
      }
    })
  })

  it('损坏 JSON 留痕（区别于缺失静默）：debug 被调用且不阻塞启动', async () => {
    await withTmpDataDir(async (dir) => {
      const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {})
      try {
        await writeFile(join(dir, RUNTIME_INSTANCE_FILE), '{not-json')
        const result = await probeSingleInstance(dir, fakeProbe([]))
        expect(result.blocked).toBe(false)
        expect(debugSpy).toHaveBeenCalledTimes(1)
        expect(String(debugSpy.mock.calls[0]?.[0])).toContain('corrupt')
      } finally {
        debugSpy.mockRestore()
      }
    })
  })

  it('无任何标记文件 → 放行（blocked=false, 无 holder）', async () => {
    await withTmpDataDir(async (dir) => {
      const result = await probeSingleInstance(dir, fakeProbe([3210]))
      expect(result.blocked).toBe(false)
      expect(result.holder).toBeUndefined()
    })
  })

  it('runtime-instance.json 指向活端口 → 拒绝并携带 pid 与来源', async () => {
    await withTmpDataDir(async (dir) => {
      await writeFile(join(dir, RUNTIME_INSTANCE_FILE), JSON.stringify({ pid: 4242, port: 3370, startedAt: '2026-09-22T00:00:00.000Z' }))
      const result = await probeSingleInstance(dir, fakeProbe([3370]))
      expect(result.blocked).toBe(true)
      expect(result.holder).toEqual({ port: 3370, pid: 4242, source: 'runtime-instance.json', reachable: true })
    })
  })

  it('instance 端口未 listen 但持有 pid 存活（并发同启预登记窗口）→ 拒绝且 reachable=false', async () => {
    await withTmpDataDir(async (dir) => {
      await writeFile(join(dir, RUNTIME_INSTANCE_FILE), JSON.stringify({ pid: 4242, port: 3370, startedAt: '2026-09-22T00:00:00.000Z' }))
      const result = await probeSingleInstance(dir, fakeProbe([], true))
      expect(result.blocked).toBe(true)
      expect(result.holder).toEqual({ port: 3370, pid: 4242, source: 'runtime-instance.json', reachable: false })
    })
  })

  it('instance 端口已死且持有 pid 已死（SIGKILL 残留）→ 放行接管', async () => {
    await withTmpDataDir(async (dir) => {
      await writeFile(join(dir, RUNTIME_INSTANCE_FILE), JSON.stringify({ pid: 1, port: 3370, startedAt: '2026-09-22T00:00:00.000Z' }))
      const result = await probeSingleInstance(dir, fakeProbe([], false))
      expect(result.blocked).toBe(false)
    })
  })

  it('pid 损坏值（0/负数）不触发 pid 判定 → 即便进程表误报存活也放行', async () => {
    await withTmpDataDir(async (dir) => {
      await writeFile(join(dir, RUNTIME_INSTANCE_FILE), JSON.stringify({ pid: 0, port: 3370, startedAt: '2026-09-22T00:00:00.000Z' }))
      const pidZero = await probeSingleInstance(dir, fakeProbe([], true))
      await writeFile(join(dir, RUNTIME_INSTANCE_FILE), JSON.stringify({ pid: -7, port: 3371, startedAt: '2026-09-22T00:00:00.000Z' }))
      const pidNegative = await probeSingleInstance(dir, fakeProbe([], true))
      expect(pidZero.blocked).toBe(false)
      expect(pidNegative.blocked).toBe(false)
    })
  })

  it('instance 缺失、supervisor runtime.port 指向活端口 → 拒绝（兼容未写本文件的旧版实例）', async () => {
    await withTmpDataDir(async (dir) => {
      await writeFile(join(dir, 'runtime.port'), '3210')
      const result = await probeSingleInstance(dir, fakeProbe([3210]))
      expect(result.blocked).toBe(true)
      expect(result.holder).toEqual({ port: 3210, source: 'runtime.port', reachable: true })
    })
  })

  it('instance 端口已死但 runtime.port 活 → 仍拒绝（任一候选可达即活实例在场）', async () => {
    await withTmpDataDir(async (dir) => {
      await writeFile(join(dir, RUNTIME_INSTANCE_FILE), JSON.stringify({ pid: 9, port: 3370, startedAt: '2026-09-22T00:00:00.000Z' }))
      await writeFile(join(dir, 'runtime.port'), '3210')
      const result = await probeSingleInstance(dir, fakeProbe([3210]))
      expect(result.blocked).toBe(true)
      expect(result.holder).toEqual({ port: 3210, source: 'runtime.port', reachable: true })
    })
  })

  it('两文件指向同一活端口 → 去重且来源保持 instance 优先（含 pid）', async () => {
    await withTmpDataDir(async (dir) => {
      await writeFile(join(dir, RUNTIME_INSTANCE_FILE), JSON.stringify({ pid: 4242, port: 3210, startedAt: '2026-09-22T00:00:00.000Z' }))
      await writeFile(join(dir, 'runtime.port'), '3210')
      const result = await probeSingleInstance(dir, fakeProbe([3210]))
      expect(result.holder).toEqual({ port: 3210, pid: 4242, source: 'runtime-instance.json', reachable: true })
    })
  })

  it('损坏 JSON / 非法端口值 → 忽略该候选不阻塞启动', async () => {
    await withTmpDataDir(async (dir) => {
      await writeFile(join(dir, RUNTIME_INSTANCE_FILE), '{not-json')
      await writeFile(join(dir, 'runtime.port'), 'not-a-port')
      const result = await probeSingleInstance(dir, fakeProbe([]))
      expect(result.blocked).toBe(false)
    })
  })

  it('默认探活实现：真 TCP 环回（活端口可达 / 闲置端口不可达）', async () => {
    await withTmpDataDir(async (dir) => {
      const server = await import('node:net').then((net) =>
        new Promise<import('node:net').Server>((resolve) => {
          const s = net.createServer(() => {})
          s.listen(0, '127.0.0.1', () => resolve(s))
        }),
      )
      try {
        const livePort = (server.address() as { port: number }).port
        // 无标记文件 → 默认探活不触发直接放行
        const noMarker = await probeSingleInstance(dir)
        // 写标记后验默认探活的真 TCP 可达路径
        await writeFile(join(dir, 'runtime.port'), String(livePort))
        const blocked = await probeSingleInstance(dir)
        expect(noMarker.blocked).toBe(false)
        expect(blocked.blocked).toBe(true)
        expect(blocked.holder?.port).toBe(livePort)
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()))
      }
    })
  })
})

describe('registerRuntimeInstance', () => {
  it('probe 通过后预登记原子写：pid/port/startedAt 齐全且可被 probe 读回', async () => {
    await withTmpDataDir(async (dir) => {
      registerRuntimeInstance(dir, 3370)
      const raw = JSON.parse(await readFile(join(dir, RUNTIME_INSTANCE_FILE), 'utf-8')) as { pid: number; port: number; startedAt: string }
      expect(raw.pid).toBe(process.pid)
      expect(raw.port).toBe(3370)
      expect(typeof raw.startedAt).toBe('string')
      // 探活 fake 标记该端口为活 → register 后的文件足以让下一轮启动拒绝
      const result = await probeSingleInstance(dir, fakeProbe([3370]))
      expect(result.blocked).toBe(true)
      expect(result.holder?.pid).toBe(process.pid)
    })
  })

  it('重复 register 覆盖旧登记（重启换端口场景）', async () => {
    await withTmpDataDir(async (dir) => {
      registerRuntimeInstance(dir, 3370)
      registerRuntimeInstance(dir, 3380)
      const raw = JSON.parse(await readFile(join(dir, RUNTIME_INSTANCE_FILE), 'utf-8')) as { port: number }
      expect(raw.port).toBe(3380)
    })
  })
})

const VALID_TOKEN = 'a'.repeat(64)

/** 建 FIFO fixture（Node fs 无 mkfifoSync，经系统 mkfifo 命令；tmp 树内自建自删）。 */
function makeFifo(path: string): void {
  execSync(`mkfifo ${JSON.stringify(path)}`)
}

describe('runtime remote token 读路径防线（C5-2 lstat 前置）', () => {
  let dataDir: string
  let errorSpy: ReturnType<typeof vi.spyOn>
  let debugSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'remote-access-runtime-read-'))
    vi.stubEnv('TAIJI_AGENT_DATA_DIR', dataDir)
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {})
    _resetRemoteReadGateForTest()
  })

  afterEach(() => {
    errorSpy.mockRestore()
    debugSpy.mockRestore()
    _resetRemoteReadGateForTest()
    vi.unstubAllEnvs()
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('FIFO 置换：不打开文件立即 fail-closed 返回 null（首次响亮 error）——读路径不因特殊 inode 挂起', () => {
    makeFifo(join(dataDir, REMOTE_ACCESS_FILENAME))
    expect(readRemoteAccessToken()).toBeNull()
    expect(errorSpy.mock.calls.join('\n')).toContain('不是常规文件')
  })

  it('目录置换：同型 fail-closed（lstat isFile 不命中，不触发 EISDIR 读失败路径）', () => {
    mkdirSync(join(dataDir, REMOTE_ACCESS_FILENAME))
    expect(readRemoteAccessToken()).toBeNull()
    expect(errorSpy.mock.calls.join('\n')).toContain('不是常规文件')
  })

  it('同因重复失败降 debug：not-regular-file 挂既有频控通道（首次响亮后同因不刷屏）', () => {
    mkdirSync(join(dataDir, REMOTE_ACCESS_FILENAME))
    expect(readRemoteAccessToken()).toBeNull()
    expect(readRemoteAccessToken()).toBeNull()
    // 首次响亮一次；第二次同因走频控降 debug（error 只一次，debug 非零）
    expect(errorSpy).toHaveBeenCalledTimes(1)
    expect(debugSpy).toHaveBeenCalled()
    expect(debugSpy.mock.calls.join('\n')).toContain('同因失败重复发生')
  })

  it('常规文件既有行为不回归：合法配置照常读回 token（lstat 前置零影响）', () => {
    writeFileSync(
      join(dataDir, REMOTE_ACCESS_FILENAME),
      JSON.stringify({ enabled: true, token: VALID_TOKEN, createdAt: '2026-12-10T00:00:00.000Z' }),
      'utf-8',
    )
    expect(readRemoteAccessToken()).toBe(VALID_TOKEN)
    expect(errorSpy).not.toHaveBeenCalled()
  })

  it('BOM+合法配置：runtime 读点 stripBom 后认得（与 main store 双读点语义一致，token 不变）', () => {
    const config = { enabled: true, token: VALID_TOKEN, createdAt: '2026-12-10T00:00:00.000Z' }
    // 读路径（readRemoteAccessToken）：BOM 文件不误判 bad-json，fail-closed 分叉消除
    writeFileSync(join(dataDir, REMOTE_ACCESS_FILENAME), '\uFEFF' + JSON.stringify(config), 'utf-8')
    expect(readRemoteAccessToken()).toBe(VALID_TOKEN)
    expect(errorSpy).not.toHaveBeenCalled()
    // 解析纯函数同源语义（main 侧对称断言在 remote-access-handlers.test.ts 的 store 读路径防线段）
    expect(parseRemoteAccessToken('\uFEFF' + JSON.stringify(config))).toBe(VALID_TOKEN)
  })

  it('缺文件常态不回归：undefined（throwIfNoEntry=false）走既有 read-ENOENT 频控分支', () => {
    expect(readRemoteAccessToken()).toBeNull()
    expect(errorSpy.mock.calls.join('\n')).toContain('ENOENT')
    expect(errorSpy.mock.calls.join('\n')).not.toContain('不是常规文件')
  })
})
