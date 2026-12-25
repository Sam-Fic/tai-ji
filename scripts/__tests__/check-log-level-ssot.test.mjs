/**
 * check-log-level-ssot.mjs 单测（branch-review G5：对拍脚本自身零回归护栏）。
 *
 * 检查的四条判据（唯一声明源 / reverse-channels 引用 / core re-export / extension 副本同集）
 * 全靠正则提取 + 集合比较，无单测时正则改坏会静默恒绿——「四处各自手改漏一处」的漂移
 * 正是该检查要拦的形态，因此每个比对面各自一例漂移红 + 缺声明红 + 顺序无关绿。
 *
 * 组织方式照同辈 check-thinking-levels.test.mjs 惯例：tmpdir fixture + spawnSync 直跑脚本
 * 本体（脚本支持 --root 指向 fixture 根，无需 mirror 复制）。fixture 全部 mkdtemp 自建自删。
 *
 * 运行：cd <repo-root> && pnpm exec vitest run scripts/__tests__/check-log-level-ssot.test.mjs
 */
import { describe, it, expect } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'check-log-level-ssot.mjs')
const REPO_ROOT = join(dirname(SCRIPT), '..')

const SDK_LOGGER_REL = 'packages/subagent-engine-sdk/src/logger.ts'
const SDK_REVERSE_REL = 'packages/subagent-engine-sdk/src/protocol/reverse-channels.ts'
const CORE_LOGGER_REL = 'packages/subagent-core/src/core/logger.ts'
const EXT_LOGGER_REL = 'extensions/shared/extension-logger/src/index.ts'

/** 测试夹具用的 interface 声明头（拼接构造：避免新增文件里的字面量被 oe-assert 单实现检查误判为真实接口声明）。 */
const HOST_LOG_PARAMS_IFACE = 'export interface ' + 'HostLogParams'

/** 与真实仓库同形的四处文件（成员集可覆盖：漂移注入点；缺省 = 一致态）。 */
function fixtureFiles({ sdk, reverse, core, ext } = {}) {
  return {
    [SDK_LOGGER_REL]: `export type LogLevel = ${sdk ?? '"debug" | "info" | "warn" | "error"'};\n`,
    [SDK_REVERSE_REL]:
      reverse ??
      `import type { LogLevel } from "../logger.ts";\n${HOST_LOG_PARAMS_IFACE} {\n  level: LogLevel;\n}\n`,
    [CORE_LOGGER_REL]:
      core ??
      'import type { LogLevel } from "@zhushanwen/subagent-engine-sdk";\nexport type { LogLevel };\n',
    [EXT_LOGGER_REL]:
      ext ??
      `type LogLevel = ${'"debug" | "info" | "warn" | "error"'};\nfunction fileLog(level: LogLevel): void {}\n`,
  }
}

/** 建 tmp fixture 根并落盘（overrides 覆盖对应文件内容）；返回 run()/cleanup()。 */
function makeFixture(overrides = {}) {
  const root = mkdtempSync(join(tmpdir(), 'log-level-ssot-fx-'))
  for (const [rel, content] of Object.entries(fixtureFiles(overrides))) {
    const abs = join(root, rel)
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, content)
  }
  const run = () =>
    spawnSync(process.execPath, [SCRIPT, '--root', root], { cwd: REPO_ROOT, encoding: 'utf-8' })
  const cleanup = () => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  return { root, run, cleanup }
}

describe('CLI 集成（check-log-level-ssot × tmp fixture）', () => {
  it('四处一致 → exit 0，逐条报一致', () => {
    const fx = makeFixture()
    try {
      const r = fx.run()
      expect(r.status).toBe(0)
      expect(r.stdout).toContain(`${SDK_LOGGER_REL}：LogLevel = debug | info | warn | error（唯一声明源）`)
      expect(r.stdout).toContain(`${SDK_REVERSE_REL}：HostLogParams.level 引用 LogLevel`)
      expect(r.stdout).toContain(`${CORE_LOGGER_REL}：re-export SDK LogLevel`)
      expect(r.stdout).toContain(`${EXT_LOGGER_REL}：本地副本与 SDK 声明同集（4 值）`)
      expect(r.stdout).toContain('log-level SSOT 检查通过')
    } finally {
      fx.cleanup()
    }
  })

  it('① 唯一声明源缺 LogLevel 声明 → exit 1，报缺失与恢复动作', () => {
    const fx = makeFixture({ sdk: '' })
    try {
      const r = fx.run()
      expect(r.status).toBe(1)
      expect(r.stderr).toContain(`${SDK_LOGGER_REL}：未找到 LogLevel 联合声明`)
      expect(r.stderr).toContain('export type LogLevel')
    } finally {
      fx.cleanup()
    }
  })

  it('② reverse-channels 手写不一致的本地 LogLevel 字面量联合 → exit 1', () => {
    const fx = makeFixture({
      reverse:
        'import type { LogLevel } from "../logger.ts";\n' +
        'type LogLevel = "debug" | "warn" | "error";\n' +
        `${HOST_LOG_PARAMS_IFACE} {\n  level: LogLevel;\n}\n`,
    })
    try {
      const r = fx.run()
      expect(r.status).toBe(1)
      expect(r.stderr).toContain(`${SDK_REVERSE_REL}：出现本地 LogLevel 字面量联合`)
    } finally {
      fx.cleanup()
    }
  })

  it('② HostLogParams.level 未引用 LogLevel 类型（手写联合字段）→ exit 1', () => {
    const fx = makeFixture({
      reverse: `${HOST_LOG_PARAMS_IFACE} {\n  level: "debug" | "info";\n}\n`,
    })
    try {
      const r = fx.run()
      expect(r.status).toBe(1)
      expect(r.stderr).toContain(`${SDK_REVERSE_REL}：HostLogParams.level 未引用 LogLevel 类型`)
    } finally {
      fx.cleanup()
    }
  })

  it('③ core logger 自持字面量联合 → exit 1，报重复声明与恢复动作', () => {
    const fx = makeFixture({
      core:
        'import type { LogLevel } from "@zhushanwen/subagent-engine-sdk";\n' +
        'export type { LogLevel };\n' +
        'type LogLevel = "debug" | "info" | "warn" | "error";\n',
    })
    try {
      const r = fx.run()
      expect(r.status).toBe(1)
      expect(r.stderr).toContain(`${CORE_LOGGER_REL}：自持 LogLevel 字面量联合`)
    } finally {
      fx.cleanup()
    }
  })

  it('③ core logger 未从 SDK re-export（缺 export type { LogLevel }）→ exit 1', () => {
    const fx = makeFixture({
      core: 'import type { LogLevel } from "@zhushanwen/subagent-engine-sdk";\nexport function f(l: LogLevel): void {}\n',
    })
    try {
      const r = fx.run()
      expect(r.status).toBe(1)
      expect(r.stderr).toContain(`${CORE_LOGGER_REL}：未从 @zhushanwen/subagent-engine-sdk re-export LogLevel`)
    } finally {
      fx.cleanup()
    }
  })

  it('④ extension-logger 副本缺值（少 info）→ exit 1，报双侧成员集与依赖分层恢复指引', () => {
    const fx = makeFixture({ ext: 'type LogLevel = "debug" | "warn" | "error";\n' })
    try {
      const r = fx.run()
      expect(r.status).toBe(1)
      expect(r.stderr).toContain(`${EXT_LOGGER_REL}：LogLevel 副本与 SDK 唯一声明源漂移`)
      expect(r.stderr).toContain('副本 = debug | warn | error')
      expect(r.stderr).toContain('SDK = debug | info | warn | error')
      expect(r.stderr).toContain('C-ext-04')
    } finally {
      fx.cleanup()
    }
  })

  it('④ extension-logger 副本多值 → exit 1（集合比较双向）', () => {
    const fx = makeFixture({ ext: 'type LogLevel = "debug" | "info" | "warn" | "error" | "trace";\n' })
    try {
      const r = fx.run()
      expect(r.status).toBe(1)
      expect(r.stderr).toContain(`${EXT_LOGGER_REL}：LogLevel 副本与 SDK 唯一声明源漂移`)
    } finally {
      fx.cleanup()
    }
  })

  it('④ extension-logger 缺本地副本声明 → exit 1，报缺失与同集恢复指引', () => {
    const fx = makeFixture({ ext: 'const x = 1;\n' })
    try {
      const r = fx.run()
      expect(r.status).toBe(1)
      expect(r.stderr).toContain(`${EXT_LOGGER_REL}：未找到 LogLevel 本地副本声明`)
    } finally {
      fx.cleanup()
    }
  })

  it('成员顺序无关（集合比较）→ exit 0', () => {
    const fx = makeFixture({ ext: 'type LogLevel = "error" | "warn" | "info" | "debug";\n' })
    try {
      const r = fx.run()
      expect(r.status).toBe(0)
      expect(r.stdout).toContain(`${EXT_LOGGER_REL}：本地副本与 SDK 声明同集（4 值）`)
    } finally {
      fx.cleanup()
    }
  })
})

describe('真实仓库直跑（回归冒烟）', () => {
  it('node scripts/check-log-level-ssot.mjs → exit 0', () => {
    const r = spawnSync(process.execPath, [SCRIPT], { cwd: REPO_ROOT, encoding: 'utf-8' })
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('log-level SSOT 检查通过')
  })
})
