/**
 * orphan-process-scan.mjs 判定矩阵验证（纯函数注入 ps 文本，零真进程零真 IO）。
 *
 * 覆盖任务定稿的 8 条判定语义：PPID=1 dev 实例 → 孤儿；在册 GUI 主进程 / 在册 pi
 * runtime → 不报；父死子进程 → 孤儿且弃管树后代连带列入；域外进程 → 忽略；prod /
 * dev crashpad → PPID=1 形态白名单不报；pi-holder.json 缺失降级 → 父活不误报。
 */
import { describe, expect, it } from 'vitest'
import {
  buildDescendants,
  classifyOrphans,
  isPpid1ShapeWhitelisted,
  isInDomain,
  parsePiHolderRegistry,
  parsePsLines,
} from '../orphan-process-scan.mjs'

// lstart 经 parsePsLines 的 token 归一，多位日前的双空格折叠为单空格（显示元数据，语义不变）
const LSTART = 'Mon Dec 7 10:44:26 2026'

function psLine(pid, ppid, command, pgid = pid) {
  return `${String(pid).padStart(7)} ${String(ppid).padStart(7)} ${String(pgid).padStart(7)} ${LSTART} ${command}`
}

function psText(...lines) {
  return ['  PID    PPID    PGID                  STARTED COMMAND', ...lines].join('\n')
}

const PROD_REGISTRY = parsePiHolderRegistry(
  JSON.stringify({ holderPid: 100, mainPid: 200, instances: [{ instanceId: 2, pid: 300, attached: true }, { instanceId: 3, attached: false }] }),
)

describe('parsePsLines', () => {
  it('解析进程行并跳过表头与畸形行', () => {
    const procs = parsePsLines(psText(psLine(1, 0, '/sbin/launchd'), '', 'garbage-line-no-number'))
    expect(procs).toEqual([{ pid: 1, ppid: 0, pgid: 1, lstart: LSTART, command: '/sbin/launchd' }])
  })
})

describe('parsePiHolderRegistry', () => {
  it('提取 holderPid / mainPid / instances[].pid，无 pid 条目缺席', () => {
    expect(PROD_REGISTRY).toEqual({ holderPid: 100, mainPid: 200, seedPids: [100, 200, 300] })
  })

  it('JSON 解析失败返回 null（调用方降级）', () => {
    expect(parsePiHolderRegistry('{broken')).toBe(null)
    expect(parsePiHolderRegistry(undefined)).toBe(null)
  })
})

describe('buildDescendants', () => {
  it('沿 ppid 闭包收集后代并含种子自身', () => {
    const procs = parsePsLines(psText(psLine(500, 999, 'root'), psLine(501, 500, 'child'), psLine(502, 501, 'grandchild'), psLine(600, 1, 'unrelated')))
    expect([...buildDescendants([500], procs)].sort((a, b) => a - b)).toEqual([500, 501, 502])
  })
})

describe('classifyOrphans 判定矩阵', () => {
  it('1. PPID=1 的 dev-instance.mjs（域内）→ 孤儿', () => {
    const procs = parsePsLines(
      psText(
        psLine(1, 0, '/sbin/launchd'),
        psLine(500, 1, 'node /Users/me/Code/tai-ji-workspace/dev-0.11.16/apps/electron/scripts/dev-instance.mjs'),
      ),
    )
    const { orphans } = classifyOrphans({ procs, registry: PROD_REGISTRY })
    expect(orphans.map((p) => p.pid)).toEqual([500])
    expect(orphans[0].orphanRoot).toBe(true)
  })

  it('2. PPID=1 的 /Applications/TaiJi.app/Contents/MacOS/TaiJi（在册 mainPid）→ 不报', () => {
    const procs = parsePsLines(psText(psLine(200, 1, '/Applications/TaiJi.app/Contents/MacOS/TaiJi')))
    const { orphans } = classifyOrphans({ procs, registry: PROD_REGISTRY })
    expect(orphans).toEqual([])
  })

  it('3. pi runtime（ppid=holderPid，在册）→ 不报', () => {
    const procs = parsePsLines(
      psText(
        psLine(100, 200, '/Applications/TaiJi.app/Contents/MacOS/TaiJi /Applications/TaiJi.app/Contents/Resources/app.asar.unpacked/dist/pi-holder/index.cjs --socket /Users/me/.taiji/run/pi-holder.sock'),
        psLine(300, 100, '/Users/me/.taiji/runtime-cache/pi-1.8.0/pi-darwin-arm64 --mode rpc'),
      ),
    )
    const { orphans } = classifyOrphans({ procs, registry: PROD_REGISTRY })
    expect(orphans).toEqual([])
  })

  it('4. 父死子进程 → 孤儿，其存活后代连带列入（闭包）', () => {
    const procs = parsePsLines(
      psText(
        psLine(1, 0, '/sbin/launchd'),
        psLine(500, 999, 'node /Users/me/Code/tai-ji-workspace/dev-0.11.16/node_modules/.bin/vite --port 5173'),
        psLine(501, 500, '/Users/me/Code/tai-ji-workspace/dev-0.11.16/node_modules/.bin/esbuild --service'),
        psLine(502, 501, 'sh -c tail -f /Users/me/Code/tai-ji-workspace/dev-0.11.16/apps/electron/vite.log'),
      ),
    )
    const { orphans } = classifyOrphans({ procs, registry: PROD_REGISTRY })
    expect(orphans.map((p) => p.pid).sort((a, b) => a - b)).toEqual([500, 501, 502])
    expect(orphans.filter((p) => p.orphanRoot).map((p) => p.pid)).toEqual([500])
  })

  it('5. 域外进程（VSCode electron，PPID=1）→ 忽略', () => {
    const procs = parsePsLines(
      psText(
        psLine(700, 1, '/Applications/Visual Studio Code.app/Contents/MacOS/Electron --type=renderer'),
        psLine(701, 700, '/Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper.app/Contents/MacOS/Code Helper (Plugin)'),
      ),
    )
    const { orphans } = classifyOrphans({ procs, registry: PROD_REGISTRY })
    expect(orphans).toEqual([])
    expect(isInDomain('/Applications/Visual Studio Code.app/Contents/MacOS/Electron')).toBe(false)
  })

  it('6. prod crashpad（PPID=1）→ 形态白名单不报', () => {
    const command = '/Applications/TaiJi.app/Contents/Frameworks/Electron Framework.framework/Helpers/chrome_crashpad_handler --database=/Users/me/.taiji/crash-dumps'
    const procs = parsePsLines(psText(psLine(800, 1, command)))
    expect(isPpid1ShapeWhitelisted(procs[0])).toBe(true)
    const { orphans } = classifyOrphans({ procs, registry: PROD_REGISTRY })
    expect(orphans).toEqual([])
  })

  it('7. dev crashpad（worktree / .taiji-dev 路径，PPID=1）→ 同上不报', () => {
    const command = '/Users/me/Code/tai-ji-workspace/dev-0.11.16/apps/electron/node_modules/electron/dist/Electron.app/Contents/Frameworks/Electron Framework.framework/Helpers/chrome_crashpad_handler --database=/Users/me/.taiji-dev/crash-dumps'
    const procs = parsePsLines(psText(psLine(801, 1, command)))
    expect(isPpid1ShapeWhitelisted(procs[0])).toBe(true)
    const { orphans } = classifyOrphans({ procs, registry: PROD_REGISTRY })
    expect(orphans).toEqual([])
  })

  it('8. pi-holder.json 缺失（registry=null 降级）→ prod pi runtime 父活着不误报', () => {
    const procs = parsePsLines(
      psText(
        psLine(100, 200, '/Applications/TaiJi.app/Contents/MacOS/TaiJi /Applications/TaiJi.app/Contents/Resources/app.asar.unpacked/dist/pi-holder/index.cjs --socket /Users/me/.taiji/run/pi-holder.sock'),
        psLine(300, 100, '/Users/me/.taiji/runtime-cache/pi-1.8.0/pi-darwin-arm64 --mode rpc'),
      ),
    )
    const { orphans } = classifyOrphans({ procs, registry: null })
    expect(orphans).toEqual([])
  })

  it('9. 在册集缺失时 PPID=1 域内进程仍报（降级不吞真孤儿）；后代连带不限域；scannedCount = 全表行数', () => {
    const procs = parsePsLines(
      psText(
        psLine(1, 0, '/sbin/launchd'),
        psLine(500, 1, 'node /Users/me/Code/tai-ji-workspace/dev-0.11.16/apps/electron/scripts/dev-instance.mjs'),
        psLine(900, 500, 'sleep 0'),
      ),
    )
    const result = classifyOrphans({ procs, registry: null })
    expect(result.orphans.map((p) => p.pid).sort((a, b) => a - b)).toEqual([500, 900])
    expect(result.scannedCount).toBe(3)
  })
})
