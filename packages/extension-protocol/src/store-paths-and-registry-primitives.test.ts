// src/store-paths-and-registry-primitives.test.ts
//
// 两模块的 mock / 纯函数单测合于一文件（增长门 files +1 预算——两个小测试面并簇登记，
// 不各自开文件）：
// 1. background-task-registry-file：readRegistry 非常规文件前置拒绝（prune-attacks
//    card05 P6a）——默认档收集、fs 全 mock（2026-12-03 裁决「单测只留 mock 型」；
//    真实 fs 形态由 integration 组既有 background-task-registry-file.test.ts 承担）。
// 2. provider-store-paths：路径纯公式模块（零 fs / 零 env——模块本身零依赖，测试同样
//    零依赖），钉住四条路径公式的字节形态防漂移。
//
// 覆盖面 = lstat 形态分派（symlink / directory / FIFO / socket / 块 / 字符设备 / 兜底词）
// + stat 失败上抛 + 读失败上抛 + corrupt 隔离两条 warn（rename 成败）+ 合法直读。
// node:fs 全替身：lstatSync 返回可编程 stat 形状，readFileSync / renameSync 按用例注入。

import { describe, expect, it, vi, beforeEach } from 'vitest'

const fsMock = vi.hoisted(() => ({
  existsSync: vi.fn<(path: string) => boolean>(),
  lstatSync: vi.fn<(path: string) => StatsShape>(),
  statSync: vi.fn<(path: string) => StatsShape>(),
  readFileSync: vi.fn<(path: string, enc: string) => string>(),
  renameSync: vi.fn<() => void>(),
  mkdirSync: vi.fn<() => void>(),
  writeFileSync: vi.fn<() => void>(),
  unlinkSync: vi.fn<() => void>(),
}))

/** lstat 替身返回的最小形状（readRegistry 只消费 isFile 族判定）。 */
type StatsShape = {
  isFile: () => boolean
  isSymbolicLink: () => boolean
  isDirectory: () => boolean
  isFIFO: () => boolean
  isSocket: () => boolean
  isBlockDevice: () => boolean
  isCharacterDevice: () => boolean
}

vi.mock('node:fs', () => ({
  existsSync: fsMock.existsSync,
  lstatSync: fsMock.lstatSync,
  statSync: fsMock.statSync,
  readFileSync: fsMock.readFileSync,
  renameSync: fsMock.renameSync,
  mkdirSync: fsMock.mkdirSync,
  writeFileSync: fsMock.writeFileSync,
  unlinkSync: fsMock.unlinkSync,
}))

import { atomicWriteRegistry, readRegistry, serializeRegistryFile, trimTerminalEntries } from './background-task-registry-file'
import { isRegularFileSync, regularFileGate, specialFileKindOf } from './fs-guard.js'
import {
  PROVIDER_INSTANCES_FILENAME,
  PROVIDERS_EXTRAS_FILENAME,
  QUOTA_CACHE_FILENAME,
  QUOTA_WATCH_DIRNAME,
  QUOTA_WATCH_LOG_FILENAME,
  QUOTA_WATCH_RESULT_FILENAME,
  QUOTA_WATCH_STATE_FILENAME,
  REMOTE_CONFIG_DIRNAME,
  SESSION_STORE_DIRNAME,
  getProviderExtrasPath,
  getProviderInstancesPath,
  getQuotaCachePath,
  getQuotaSecretPath,
  getQuotaWatchDir,
  getQuotaWatchLogPath,
  getQuotaWatchResultPath,
  getQuotaWatchStatePath,
  getRemoteConfigCachePath,
} from './provider-store-paths'

const REGISTRY = '/data/agent/background/registry.json'

/** lstat 形状构造器：regular 默认，其余字段按需翻转。 */
const statShape = (over: Partial<Record<keyof StatsShape, boolean>> = {}): StatsShape => ({
  isFile: () => over.isFile ?? true,
  isSymbolicLink: () => over.isSymbolicLink ?? false,
  isDirectory: () => over.isDirectory ?? false,
  isFIFO: () => over.isFIFO ?? false,
  isSocket: () => over.isSocket ?? false,
  isBlockDevice: () => over.isBlockDevice ?? false,
  isCharacterDevice: () => over.isCharacterDevice ?? false,
})

/** warn/debug 收集器（onLog 回调替身）。 */
const logs = (): Array<{ level: string; event: string }> => {
  const collected: Array<{ level: string; event: string }> = []
  return collected
}

beforeEach(() => {
  for (const fn of Object.values(fsMock)) fn.mockReset()
})

describe('readRegistry：非常规文件前置拒绝（P6a）', () => {
  it('FIFO / symlink / 目录 / socket / 块设备 / 字符设备形态全部 fail-visible 上抛并 warn', () => {
    const shapes: Array<[StatsShape, string]> = [
      [statShape({ isFile: false, isFIFO: true }), 'FIFO'],
      [statShape({ isFile: false, isSymbolicLink: true }), 'symlink'],
      [statShape({ isFile: false, isDirectory: true }), 'directory'],
      [statShape({ isFile: false, isSocket: true }), 'socket'],
      [statShape({ isFile: false, isBlockDevice: true }), 'block device'],
      [statShape({ isFile: false, isCharacterDevice: true }), 'character device'],
      [statShape({ isFile: false }), 'non-regular file'],
    ]
    const collected: Array<{ level: string; event: string }> = []
    fsMock.existsSync.mockImplementation(() => true)
    for (const [shape, kind] of shapes) {
      fsMock.lstatSync.mockImplementation(() => shape)
      expect(() => readRegistry(REGISTRY, (level, event) => collected.push({ level, event })))
        .toThrow(/not a regular file/)
      expect(collected.at(-1)?.event).toBe('registry read blocked: non-regular file at registry path')
      expect(String(collected.at(-1)).length).toBeGreaterThan(0)
      void kind
    }
    expect(fsMock.readFileSync).not.toHaveBeenCalled()
  })

  it('stat 失败（lstat 抛错）→ warn 留痕后原样上抛', () => {
    fsMock.existsSync.mockImplementation(() => true)
    const statErr = Object.assign(new Error('EACCES'), { code: 'EACCES' })
    fsMock.lstatSync.mockImplementation(() => {
      throw statErr
    })
    const collected: Array<{ level: string; event: string }> = []
    expect(() => readRegistry(REGISTRY, (level, event) => collected.push({ level, event }))).toThrow(statErr)
    expect(collected[0]?.event).toBe('registry stat failed; propagating to caller')
  })

  it('常规文件 + readFileSync 失败 → warn（不当空表折叠）后上抛', () => {
    fsMock.existsSync.mockImplementation(() => true)
    fsMock.lstatSync.mockImplementation(() => statShape())
    const readErr = Object.assign(new Error('EIO'), { code: 'EIO' })
    fsMock.readFileSync.mockImplementation(() => {
      throw readErr
    })
    const collected: Array<{ level: string; event: string }> = []
    expect(() => readRegistry(REGISTRY, (level, event) => collected.push({ level, event }))).toThrow(readErr)
    expect(collected[0]?.event).toBe('registry read failed; propagating to caller (not treated as empty)')
  })

  it('损坏 JSON → 隔离 rename 到 .corrupt + warn + 空表 corrupted:true；固定名已存在时带时间戳不覆盖现场', () => {
    fsMock.lstatSync.mockImplementation(() => statShape())
    fsMock.readFileSync.mockImplementation(() => 'not-json{{{')
    const collected: Array<{ level: string; event: string; detail?: unknown }> = []
    // 固定名空缺 → 直落 registry.json.corrupt
    fsMock.existsSync.mockImplementation((path: string) => String(path) === REGISTRY)
    let r = readRegistry(REGISTRY, (level, event, detail) => collected.push({ level, event, detail }))
    expect(r).toEqual({ entries: [], corrupted: true })
    expect(fsMock.renameSync).toHaveBeenCalledWith(REGISTRY, `${REGISTRY}.corrupt`)
    expect(collected.at(-1)?.event).toBe('registry corrupted, quarantined and continuing with empty table')
    // 固定名已存在 → 时间戳名（不覆盖前一份现场）
    fsMock.renameSync.mockClear()
    fsMock.existsSync.mockImplementation((path: string) => String(path) === REGISTRY || String(path).endsWith('.corrupt'))
    r = readRegistry(REGISTRY, (level, event) => collected.push({ level, event }))
    const [, dest] = fsMock.renameSync.mock.calls[0] as unknown as [string, string]
    expect(String(dest).startsWith(`${REGISTRY}.corrupt-`)).toBe(true)
    expect(r.corrupted).toBe(true)
  })

  it('隔离 rename 失败 → best-effort warn + 原文件保留原位 + 空表 corrupted:true', () => {
    fsMock.existsSync.mockImplementation((path: string) => String(path) === REGISTRY)
    fsMock.lstatSync.mockImplementation(() => statShape())
    fsMock.readFileSync.mockImplementation(() => 'not-json{{{')
    fsMock.renameSync.mockImplementation(() => {
      throw Object.assign(new Error('EROFS'), { code: 'EROFS' })
    })
    const collected: Array<{ level: string; event: string }> = []
    const r = readRegistry(REGISTRY, (level, event) => collected.push({ level, event }))
    expect(r).toEqual({ entries: [], corrupted: true })
    expect(collected.at(-1)?.event).toBe('registry corrupted and quarantine rename failed, continuing with empty table in place')
  })

  it('合法内容直读 + 文件不存在 = 合法空态（corrupted:false）', () => {
    const okEntry = {
      taskId: 't-1',
      state: 'exited' as const,
      startedAt: 1,
      endedAt: 2,
      pid: 11,
      ownerPiPid: 22,
      sessionId: 'sess-1',
      command: 'echo hi',
      outputFile: '/tmp/t-1.out',
    }
    fsMock.existsSync.mockImplementation((path: string) => path === REGISTRY)
    fsMock.lstatSync.mockImplementation(() => statShape())
    fsMock.readFileSync.mockImplementation(() => JSON.stringify({ version: 1, entries: [okEntry] }))
    const r = readRegistry(REGISTRY, () => undefined)
    expect(r.corrupted).toBe(false)
    expect(r.entries).toHaveLength(1)
    // absent：合法空态
    fsMock.existsSync.mockImplementation(() => false)
    expect(readRegistry(REGISTRY, () => undefined)).toEqual({ entries: [], corrupted: false })
  })
})

describe('registry 原语其余出口（mock 面）', () => {
  it('atomicWriteRegistry：tmp + rename；写失败清理 tmp 后上抛原错误', () => {
    fsMock.existsSync.mockImplementation(() => false)
    atomicWriteRegistry(REGISTRY, '{}', () => undefined)
    expect(fsMock.writeFileSync).toHaveBeenCalledTimes(1)
    expect(fsMock.renameSync).toHaveBeenCalledTimes(1)
    const [tmpPath] = fsMock.writeFileSync.mock.calls[0] as unknown as [string, string]
    expect(String(tmpPath).includes('.tmp_')).toBe(true)
    // 写失败：tmp 清理（unlinkSync）+ 原错误上抛
    fsMock.existsSync.mockImplementation((path: string) => String(path).includes('.tmp_'))
    const writeErr = new Error('ENOSPC')
    fsMock.writeFileSync.mockImplementation(() => {
      throw writeErr
    })
    expect(() => atomicWriteRegistry(REGISTRY, '{}', () => undefined)).toThrow(writeErr)
    expect(fsMock.unlinkSync).toHaveBeenCalledTimes(1)
  })

  it('serializeRegistryFile：version 锁定 + indent 2 + 尾部换行（字节契约）', () => {
    const text = serializeRegistryFile([])
    expect(text.endsWith('\n')).toBe(true)
    expect(JSON.parse(text)).toEqual({ version: 1, entries: [] })
  })

  it('trimTerminalEntries：终态 LRU 裁剪 + 活跃条目永不淘汰 + 未超上限原样保留', () => {
    const entries = [
      { taskId: 'run-1', state: 'running' as const, startedAt: 1 },
      { taskId: 'old', state: 'exited' as const, startedAt: 2, endedAt: 3 },
      { taskId: 'new', state: 'orphaned' as const, startedAt: 5, endedAt: 6 },
    ]
    // 上限 1：终态最老（old）淘汰，running 保留
    const kept = trimTerminalEntries(entries, 1)
    expect(kept.map((e) => e.taskId)).toEqual(['run-1', 'new'])
    // 未超上限：原样保留（新数组）
    const untouched = trimTerminalEntries(entries, 5)
    expect(untouched).toEqual(entries)
    expect(untouched).not.toBe(entries)
  })
})

describe("provider-store-paths：路径公式（唯一权威源字节形态）", () => {
  it("providers.json = <agentDir>/config/providers.json（POSIX 基址）", () => {
    expect(getProviderExtrasPath("/home/u/.taiji/agent")).toBe("/home/u/.taiji/agent/config/providers.json")
    expect(PROVIDERS_EXTRAS_FILENAME).toBe("providers.json")
  })

  it("providers.json：win32 基址用反斜杠拼接（盘符路径含反斜杠）", () => {
    expect(getProviderExtrasPath("C:\\Users\\u\\.taiji\\agent")).toBe("C:\\Users\\u\\.taiji\\agent\\config\\providers.json")
  })

  it("quota-cache.json = <dataDir>/quota-cache.json", () => {
    expect(getQuotaCachePath("/data/taiji")).toBe("/data/taiji/quota-cache.json")
    expect(QUOTA_CACHE_FILENAME).toBe("quota-cache.json")
  })

  it("provider-instances.json = <dataDir>/provider-instances.json（唯一写方契约的路径面）", () => {
    expect(getProviderInstancesPath("/data/taiji")).toBe("/data/taiji/provider-instances.json")
    expect(PROVIDER_INSTANCES_FILENAME).toBe("provider-instances.json")
  })

  it("remote-config 域缓存 = <dataDir>/remote-config/<domain>.json", () => {
    expect(getRemoteConfigCachePath("/data/taiji", "provider-model-metadata")).toBe("/data/taiji/remote-config/provider-model-metadata.json")
    expect(REMOTE_CONFIG_DIRNAME).toBe("remote-config")
  })

  it("quota-watch 目录 = <dataDir>/ext-sessions/<sessionId>/quota-watch（session 树域，G13 取舍）", () => {
    expect(getQuotaWatchDir("/data/taiji", "sess-abc")).toBe("/data/taiji/ext-sessions/sess-abc/quota-watch")
    expect(SESSION_STORE_DIRNAME).toBe("ext-sessions")
    expect(QUOTA_WATCH_DIRNAME).toBe("quota-watch")
  })

  it("quota-watch 三个文件路径 = 目录下 watch.json / result.json / watch.log", () => {
    expect(getQuotaWatchStatePath("/data/taiji", "sess-abc")).toBe("/data/taiji/ext-sessions/sess-abc/quota-watch/watch.json")
    expect(getQuotaWatchResultPath("/data/taiji", "sess-abc")).toBe("/data/taiji/ext-sessions/sess-abc/quota-watch/result.json")
    expect(getQuotaWatchLogPath("/data/taiji", "sess-abc")).toBe("/data/taiji/ext-sessions/sess-abc/quota-watch/watch.log")
    expect(QUOTA_WATCH_STATE_FILENAME).toBe("watch.json")
    expect(QUOTA_WATCH_RESULT_FILENAME).toBe("result.json")
    expect(QUOTA_WATCH_LOG_FILENAME).toBe("watch.log")
  })

  it("quota-watch 路径公式：sessionId 非法形态直接抛（路径穿越防线的公式内闸）", () => {
    expect(() => getQuotaWatchDir("/data/taiji", "../escape")).toThrow(/invalid sessionId/)
    expect(() => getQuotaWatchStatePath("/data/taiji", "a/b")).toThrow(/invalid sessionId/)
    // 冒号形态（btw 虚拟 id）同拒——同域正则禁冒号
    expect(() => getQuotaWatchResultPath("/data/taiji", "btw:xyz")).toThrow(/invalid sessionId/)
  })

  it("quota 专属凭据文件 = <dataDir>/secrets/<providerId>-<apikey|cookie>.txt（与 runtime 写方同字面量）", () => {
    expect(getQuotaSecretPath("/data/taiji", "zai-coding-cn", "apikey")).toBe("/data/taiji/secrets/zai-coding-cn-apikey.txt")
    expect(getQuotaSecretPath("/data/taiji", "zai-coding-cn", "cookie")).toBe("/data/taiji/secrets/zai-coding-cn-cookie.txt")
  })

  it("quota 专属凭据文件：providerId 路径危险形态直接抛（穿越防线的公式内闸）", () => {
    // `..` 段（分隔符已禁，段只可能整串）
    expect(() => getQuotaSecretPath("/data/taiji", "..", "apikey")).toThrow(/invalid providerId/)
    // 绝对路径（POSIX）
    expect(() => getQuotaSecretPath("/data/taiji", "/etc/passwd", "apikey")).toThrow(/invalid providerId/)
    // UNC（win32 分隔符形态）
    expect(() => getQuotaSecretPath("/data/taiji", "\\\\host\\share", "cookie")).toThrow(/invalid providerId/)
    // Windows 盘符前缀（驱动器相对形态）
    expect(() => getQuotaSecretPath("/data/taiji", "C:escape", "apikey")).toThrow(/invalid providerId/)
    // 空串
    expect(() => getQuotaSecretPath("/data/taiji", "", "cookie")).toThrow(/invalid providerId/)
    // 含路径分隔符
    expect(() => getQuotaSecretPath("/data/taiji", "a/b", "apikey")).toThrow(/invalid providerId/)
    expect(() => getQuotaSecretPath("/data/taiji", "a\\b", "cookie")).toThrow(/invalid providerId/)
    // 控制字符（含换行）
    expect(() => getQuotaSecretPath("/data/taiji", "a\nb", "apikey")).toThrow(/invalid providerId/)
    expect(() => getQuotaSecretPath("/data/taiji", "a\tb", "cookie")).toThrow(/invalid providerId/)
  })

  it("quota 专属凭据文件：展示文法违规放行（card-07-1——穿越安全即路径可用，runtime 基线行为）", () => {
    // 自定义 provider id = 用户填的名称（provider-edit-form 只校验非空）：
    // 空格 / 中文 / 下划线开头不匹配 PROVIDER_ID_PATTERN，但 join 后仍在 secrets
    // 分区内——runtime 凭据四路径（fetch/写/清/删）按基线放行
    expect(getQuotaSecretPath("/data/taiji", "My Zhipu GLM", "apikey")).toBe("/data/taiji/secrets/My Zhipu GLM-apikey.txt")
    expect(getQuotaSecretPath("/data/taiji", "智谱GLM", "cookie")).toBe("/data/taiji/secrets/智谱GLM-cookie.txt")
    expect(getQuotaSecretPath("/data/taiji", "_backup", "apikey")).toBe("/data/taiji/secrets/_backup-apikey.txt")
    // 含空白（原守卫判抛的形态，改判放行）
    expect(getQuotaSecretPath("/data/taiji", "a b", "apikey")).toBe("/data/taiji/secrets/a b-apikey.txt")
    // `..` 出现在段中段（非整段）不构成穿越段
    expect(getQuotaSecretPath("/data/taiji", "a..b", "cookie")).toBe("/data/taiji/secrets/a..b-cookie.txt")
  })

  it("quota 专属凭据文件：合法 provider id 文法不受影响（回归——首字符字母数字 + 点/下划线/连字符）", () => {
    expect(getQuotaSecretPath("/data/taiji", "0leading-digit", "apikey")).toBe("/data/taiji/secrets/0leading-digit-apikey.txt")
    expect(getQuotaSecretPath("/data/taiji", "z.ai_coding-cn", "cookie")).toBe("/data/taiji/secrets/z.ai_coding-cn-cookie.txt")
  })

  it("基址已以分隔符收尾时不重复补（两侧形态一致）", () => {
    expect(getProviderInstancesPath("/data/taiji/")).toBe("/data/taiji/provider-instances.json")
    expect(getProviderExtrasPath("C:\\agent\\")).toBe("C:\\agent\\config\\providers.json")
    expect(getQuotaWatchDir("/data/taiji/", "sess-abc")).toBe("/data/taiji/ext-sessions/sess-abc/quota-watch")
  })
})

// ─── fs-guard：常规文件判别 + 非常规形态名词（[C05-3]/[DR-2]/[DR2-6]；lstat 替身复用上方 node:fs mock）───

describe('isRegularFileSync（打开前防线）', () => {
  it('常规文件 → true', () => {
    fsMock.lstatSync.mockReturnValue(statShape({ isFile: true }))
    expect(isRegularFileSync('/tmp/records.jsonl')).toBe(true)
  })

  it('目录 / FIFO / socket / 块设备 / 字符设备 → false（非常规一律不打开）', () => {
    for (const p of [
      { isFile: false, isDirectory: true },
      { isFile: false, isFIFO: true },
      { isFile: false, isSocket: true },
      { isFile: false, isBlockDevice: true },
      { isFile: false, isCharacterDevice: true },
    ] as Partial<Record<keyof StatsShape, boolean>>[]) {
      fsMock.lstatSync.mockReturnValue(statShape(p))
      expect(isRegularFileSync('/tmp/x')).toBe(false)
    }
  })

  it('lstat 抛错（不存在/权限）→ false——不存在由调用方经 existsSync 分流合法空态', () => {
    fsMock.lstatSync.mockImplementation(() => {
      throw new Error('ENOENT')
    })
    expect(isRegularFileSync('/tmp/missing')).toBe(false)
  })
})

describe('specialFileKindOf（非常规形态可读名词，全消费方同一词表）', () => {
  it.each([
    [{ isFile: false, isDirectory: true }, 'directory'],
    [{ isFile: false, isFIFO: true }, 'FIFO'],
    [{ isFile: false, isSocket: true }, 'socket'],
    [{ isFile: false, isBlockDevice: true }, 'block device'],
    [{ isFile: false, isCharacterDevice: true }, 'character device'],
    [{ isFile: false }, 'non-regular file'],
  ] as [Partial<Record<keyof StatsShape, boolean>>, string][])('形态 %j → %s', (predicates, expected) => {
    fsMock.lstatSync.mockReturnValue(statShape(predicates))
    expect(specialFileKindOf('/tmp/x')).toBe(expected)
  })

  it('lstat 抛错 → non-regular file（防御兜底名词）', () => {
    fsMock.lstatSync.mockImplementation(() => {
      throw new Error('ENOENT')
    })
    expect(specialFileKindOf('/tmp/missing')).toBe('non-regular file')
  })

  it('symlink → 名词报目标本体形态（与门分类一致）；跟随失败仍归笼统名词', () => {
    fsMock.lstatSync.mockReturnValue(statShape({ isFile: false, isSymbolicLink: true }))
    fsMock.statSync.mockReturnValue(statShape({ isFile: false, isFIFO: true }))
    expect(specialFileKindOf('/tmp/link-to-fifo')).toBe('FIFO')
    fsMock.statSync.mockImplementation(() => {
      throw new Error('ENOENT')
    })
    expect(specialFileKindOf('/tmp/dangling-link')).toBe('non-regular file')
  })
})

describe('regularFileGate（三态读前门；末级 symlink 跟随，C-6 symlink 三态）', () => {
  it('常规文件 → regular；ENOENT → missing；其他 lstat 失败 → error（存在性未知不当 missing）', () => {
    fsMock.lstatSync.mockReturnValue(statShape({ isFile: true }))
    expect(regularFileGate('/tmp/records.jsonl')).toEqual({ kind: 'regular' })
    fsMock.lstatSync.mockImplementation(() => {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    })
    expect(regularFileGate('/tmp/missing')).toEqual({ kind: 'missing' })
    fsMock.lstatSync.mockImplementation(() => {
      throw Object.assign(new Error('EACCES'), { code: 'EACCES' })
    })
    expect(regularFileGate('/tmp/locked')).toMatchObject({ kind: 'error' })
  })

  it('symlink 三态：目标常规文件 → regular；目标 FIFO → special(FIFO)；悬空 symlink → error 路径', () => {
    fsMock.lstatSync.mockReturnValue(statShape({ isFile: false, isSymbolicLink: true }))
    fsMock.statSync.mockReturnValue(statShape({ isFile: true }))
    expect(regularFileGate('/tmp/link-to-file')).toEqual({ kind: 'regular' })

    fsMock.statSync.mockReturnValue(statShape({ isFile: false, isFIFO: true }))
    expect(regularFileGate('/tmp/link-to-fifo')).toEqual({ kind: 'special', noun: 'FIFO' })

    fsMock.statSync.mockImplementation(() => {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    })
    const dangling = regularFileGate('/tmp/dangling-link')
    expect(dangling.kind).toBe('error')
    if (dangling.kind === 'error') expect(dangling.reason).toContain('ENOENT')
  })

  it('isRegularFileSync 与门同源派生：symlink→常规文件 true，symlink→FIFO false', () => {
    fsMock.lstatSync.mockReturnValue(statShape({ isFile: false, isSymbolicLink: true }))
    fsMock.statSync.mockReturnValue(statShape({ isFile: true }))
    expect(isRegularFileSync('/tmp/link-to-file')).toBe(true)
    fsMock.statSync.mockReturnValue(statShape({ isFile: false, isFIFO: true }))
    expect(isRegularFileSync('/tmp/link-to-fifo')).toBe(false)
  })
})
