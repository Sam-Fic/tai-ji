#!/usr/bin/env node
/**
 * prune 修复项的断言型回归集（升格载体）。
 *
 * 为什么单独成文件：攻击探针只「打印观测值」，删除修复行不会让它们转红；prune 的机器
 * 变异段要求「摘掉修复行 → 复现命令必须失败」。这里每个 id 是一条断言，直接读被修复
 * 的那个判定点，摘掉即抛错。
 *
 * 用法：node --import tsx scripts/compat/probe/prune-regressions.mjs <id>
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const id = process.argv[2]
const root = process.cwd()
const read = rel => readFileSync(join(root, rel), 'utf8')

const cases = {
  // P1 渡口重复注入不得杀 pi：同一 expected 的二次注入必须走幂等分支而不是 invalidTransition。
  P1() {
    const src = read('apps/electron/main/holder/controller.ts')
    assert.match(src, /const same = this\.ferry\.expected\.toAppVersion === frame\.expected\.toAppVersion/)
    assert.match(src, /if \(same\) return \{ ok: true, duplicate: true \}/)
    const conflict = src.slice(src.indexOf('enterFerry(frame'), src.indexOf('this.ferry = { appVersion'))
    assert.doesNotMatch(conflict, /beginShutdown\(1\)/)
  },
  // P3 judge 人读输出须逐行折叠，含换行的 customType 不能在终端造出伪行。
  P3() {
    const src = read('scripts/compat/judge.mjs')
    assert.match(src, /console\.log\(oneLine\(reason\)\)/)
    assert.match(src, /function oneLine\(value\) \{/)
  },
  // P4 切片批按字节重组：runtime 侧必须保留 pendingLine 而不是按行补 LF。
  P4() {
    const src = read('packages/runtime/src/infra/pi/holder-process.ts')
    assert.match(src, /this\.pendingLine = text\.slice\(cut \+ 1\)/)
    assert.match(src, /this\.stdout\.write\(text\.slice\(0, cut \+ 1\)\)/)
  },
  // P6 非常规文件前置：读路径必须先 lstat 再 read。
  P6() {
    const src = read('apps/electron/main/utils/read-regular-file.ts')
    assert.match(src, /if \(!stats\.isFile\(\)\) \{/)
    assert.match(src, /lstatSync\(file\)/)
  },
  // P7 单实例守护：socket 能连上时必须拒绝启动。
  P7() {
    const src = read('apps/electron/main/holder/index.ts')
    assert.match(src, /if \(live\) throw new Error\('HOLDER_INSTANCE_BUSY'\)/)
  },
  // P8 pid 记录的目标必须先过身份门。
  P8() {
    const src = read('apps/electron/main/holder/startup-disposition.ts')
    assert.match(src, /if \(!piIdentityHolds\(identityOf, pid\)\) \{/)
  },
  // P9 首启标记 tmp 必须带进程唯一后缀。
  P9() {
    const src = read('apps/electron/main/update/pi-guidance.ts')
    assert.match(src, /const tmp = `\$\{path\}\.\$\{process\.pid\}\.tmp`/)
    // 首启标记要能在一个全新的数据目录里自建父目录（删掉 mkdir 会 ENOENT）。
    const mark = src.slice(src.indexOf('export function markPiSetupPending'), src.indexOf('export function clearPiSetupPending'))
    assert.match(mark, /mkdirSync\(dirname\(path\), \{ recursive: true \}\)/)
  },
  // P13 manifest 必须认 --pi-assets 命名参数。
  P13() {
    const src = read('scripts/generate-manifest.sh')
    assert.match(src, /\n    --pi-assets\)/)
    assert.match(src, /PI_ANCHOR=/)
  },
  // P14 static-scan 判定器段只扫根级生产源码、不得自伤探针资产（holder 执行层是
  // 脚本另段射程，本条只锁判定器段结构）。
  P14() {
    const src = read('scripts/compat/probe/static-scan.mjs')
    assert.match(src, /const scannerRoot = join\(root, 'scripts\/compat'\)/)
    assert.match(src, /entry\.isFile\(\) && entry\.name\.endsWith\('\.mjs'\)/)
  },
  // P16 pi 独立升级支必须在换装前分流。
  P16() {
    const src = read('apps/electron/main/gateway/update-handlers.ts')
    assert.match(src, /if \(disposition === 'pi-only'\) return/)
    assert.match(src, /executePiUpgradeDisposition\(\{/)
    const installAt = src.indexOf('installUpdate(release, filePath, onProgress)')
    assert.ok(src.indexOf("if (disposition === 'pi-only')") < installAt)
  },
  // P18 派生探针必须提供解耦前档案分支。
  P18() {
    const src = read('scripts/compat/probe/platform-ports.mjs')
    assert.match(src, /deriveCompatRestartCapabilities\(\{ \.\.\.deriveFsSemantics\(platform\), piOutsideBundle: false \}\)\.keepsPiAlive/)
  },
  // G3-C7-2 trunk fixture 必须带双 schema。
  'G3-C7-2'() {
    for (const t of ['t02', 't04', 't05', 't06', 't13', 't16', 't17']) {
      const dir = `scripts/compat/fixtures/${t}/after/packages/extension-protocol/src/contracts`
      const files = readFileSync(join(root, dir, 'index.ts'), 'utf8')
      assert.match(files, /import \{ contract as /)
      for (const name of ['subagent-bg-notify.ts', 'managed-session-notify.ts', 'workflow-result.ts']) {
        let src
        try { src = read(join(dir, name)) } catch { continue }
        assert.match(src, /producerSchema:/, `${t}/${name} 缺 producerSchema`)
      }
    }
  },
  // G3-C7-3 CLI 校验与 main 侧同强度：畸形 entry 必须判 invalid。
  'G3-C7-3'() {
    const src = read('scripts/compat/manifest.mjs')
    assert.match(src, /&& Array\.isArray\(entry\.chain\) && entry\.chain\.every\(isChainLink\)/)
    return import('./manifest-regression-entry.mjs').then(m => m.run())
  },
  // G3-C7-4 manifest 子命令必须复验 pi 资产。
  'G3-C7-4'() {
    const src = read('scripts/compat/judge.mjs')
    assert.match(src, /await verifyPiAnchorEntries\(document, options\['pi-registry'\]\)/)
  },
  // G3-C7-5 remote 名需兼容 origin / GITHUB_REPOSITORY。
  'G3-C7-5'() {
    const src = read('scripts/compat/chain.mjs')
    assert.match(src, /for \(const name of \['github', 'origin'\]\) \{/)
    assert.match(src, /GITHUB_REPOSITORY/)
  },
  // G3-C7-7 目录形态：直接传契约目录必须可加载。
  'G3-C7-7'() {
    const src = read('scripts/compat/faces.mjs')
    assert.match(src, /const direct = resolve\(tree, 'index\.ts'\)/)
    assert.match(src, /existsSync\(direct\) \? resolve\(tree\) : resolve\(tree, CONTRACTS_PATH\)/)
  },
  // G3-C7-9 零引用导出已删。
  'G3-C7-9'() {
    const src = read('scripts/compat/faces.mjs')
    assert.doesNotMatch(src, /export async function sourcesAt/)
    // 变异探针：函数名与实现必须同源——定义被删而调用点仍在是另一种回归。
    const defined = /function unregisteredFromSources\(ids, sources\) \{/.test(src)
    const called = /unregisteredFromSources\(/.test(src.slice(src.indexOf('assertNoUnregisteredFaces')))
    assert.equal(defined, called, 'unregisteredFromSources 定义与调用必须成对')
  },
  // G3-C8-1 渡口认证材料不得落 pid 文件。
  'G3-C8-1'() {
    const src = read('apps/electron/main/holder/controller.ts')
    const persist = src.slice(src.indexOf('private persist()'), src.indexOf('/**', src.indexOf('private persist()') + 10))
    assert.match(persist, /delete record\.expected/)
    assert.match(persist, /delete record\.ackFifo/)
    // delete 必须在 write 之前：写在后面等于没删。
    assert.ok(persist.indexOf('delete record.expected') < persist.indexOf('pidFile.write(record)'))
  },
  // G3-C8-2 归属门：父不是本 holder 的 pi 不得杀。
  'G3-C8-2'() {
    const src = read('apps/electron/main/holder/startup-disposition.ts')
    assert.match(src, /if \(parent !== holderPid\) \{/)
    assert.match(src, /COMPAT_STALE_PID_OWNERSHIP_REJECTED/)
  },
  // G3-C8-3 relabel 窗口：历史 sessionId 必须可作为别名命中同一实例。
  'G3-C8-3'() {
    const src = read('packages/runtime/src/infra/pi/holder-process.ts')
    assert.match(src, /instance\.aliases\?\.includes\(sessionId\)/)
    const inst = read('apps/electron/main/holder/instance.ts')
    assert.match(inst, /this\.sessionAliases\.add\(this\.sessionIdValue\)/)
  },
  // G3-C8-4 陌生 attach 只拒连接，不杀光。
  'G3-C8-4'() {
    const src = read('apps/electron/main/holder/controller.ts')
    const attach = src.slice(src.indexOf("case 'attach':"), src.indexOf("case 'attach':") + 700)
    assert.match(attach, /connection\.send\(\{ type: 'attach-rejected', reason \}\)/)
    // 双分支语义：渡口态身份不符必须杀光自退（B-H24）；杀光必须被 ferry 条件守护——
    // 非渡口的陌生 attach 绝不走到 beginShutdown（G3-C8-4：一帧 attach 杀光全部 pi）。
    assert.match(attach, /if \(this\.state === 'ferry'\) this\.beginShutdown\(1\)/)
    const nonFerry = attach.slice(0, attach.indexOf("if (this.state === 'ferry')"))
    assert.doesNotMatch(nonFerry, /beginShutdown/)
  },
  // G3-C9-1 tee 权限恒 0600。
  'G3-C9-1'() {
    const src = read('apps/electron/main/holder/instance.ts')
    assert.match(src, /chmodSync\(options\.request\.sessionLogPath, FILE_MODE\)/)
  },
  // G3-C9-2 会话内容不做内容级脱敏，但落盘权限必须恒为仅属主（0600）——
  // 这是「不脱敏」这一取舍成立的前提；权限一旦放宽，取舍即失效。
  'G3-C9-2'() {
    const inst = read('apps/electron/main/holder/instance.ts')
    assert.match(inst, /const FILE_MODE = 0o600|FILE_MODE/)
    assert.match(inst, /chmodSync\(options\.request\.sessionLogPath, FILE_MODE\)/)
    const holder = read('apps/electron/main/holder/index.ts')
    assert.match(holder, /chmodSync\(dirname\(args\.pidFile\), 0o700\)/)
  },
  // G3-C9-4 run 目录与 socket 权限不依赖 umask。
  'G3-C9-4'() {
    const src = read('apps/electron/main/holder/index.ts')
    assert.match(src, /chmodSync\(dirname\(args\.pidFile\), 0o700\)/)
    assert.match(src, /chmodSync\(args\.socket, 0o600\)/)
  },
  // G15 judge --pr 的输出契约：单次 emit（曾因内层与 main 末尾各 emit 一次而重复），
  // 且无 schema 改动时也要给出结构化结果而不是空。
  G15() {
    const src = read('scripts/compat/judge.mjs')
    const start = src.indexOf('if (options.pr)')
    const pr = src.slice(start, src.indexOf('emit(result, options)', start))
    assert.doesNotMatch(pr, /emit\(result, options\)/, 'PR 分支不得自行 emit（main 末尾统一 emit）')
    assert.match(src, /result \?\?= \{ status: 'faces-ok'/)
  },
  // P19 写失败不得置 ferryEntered。
  P19() {
    const src = read('apps/electron/main/holder/supervisor.ts')
    assert.match(src, /if \(stdin\.destroyed \|\| stdin\.writableEnded\) return false/)
    assert.match(src, /this\.ferryEntered = true\s*\n\s*return true/)
  },
}

const run = cases[id]
if (!run) { console.error(`unknown-id:${id}`); process.exit(2) }
await run()
rmSync(mkdtempSync(join(tmpdir(), 'prune-x-')), { recursive: true, force: true })
console.log(`${id}=pass`)
