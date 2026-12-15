/**
 * readOutputTail 非常规文件前置拒绝单测（prune-attacks card05 P2-3）。
 *
 * mock 型 / 零临时目录：用字符设备 `/dev/null` 作非常规文件占位——lstat().isFile() 为
 * false。无守卫时 statSync(size=0) + openSync 成功 → 返回 { text: '', truncated: false }；
 * 守卫命中后按「输出不可用」返回 undefined + onLog warn，调用方落 lost 态。
 * （FIFO 置换回归由 integration-fs-bundle.test.ts 的 mkfifo 用例覆盖，挂 fs-pool 门控。）
 *
 * 运行：cd packages/extension-protocol && npx vitest run src/output-tail-regular.test.ts
 */
import { describe, it, expect } from 'vitest'
import { readOutputTail, type OutputTailLogFn } from './output-tail'

describe('readOutputTail 非常规文件前置拒绝（P2-3）', () => {
  it('非普通文件（字符设备 /dev/null）→ undefined + warn 日志，不 open', () => {
    if (process.platform === 'win32') return // Windows 无 /dev/null（FIFO/设备形态由门控集成用例覆盖）
    const events: Array<{ level: string; event: string; detail?: unknown }> = []
    const logger: OutputTailLogFn = (level, event, detail) => events.push({ level, event, detail })
    // 守卫缺失时 openSync('/dev/null') 成功返回 { text: '', truncated: false } → toBeUndefined 失败
    const result = readOutputTail('/dev/null', { maxBytes: 1024, maxLines: 10 }, logger)
    expect(result).toBeUndefined()
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ level: 'warn', event: 'output tail refused: non-regular output file' })
  })
})
