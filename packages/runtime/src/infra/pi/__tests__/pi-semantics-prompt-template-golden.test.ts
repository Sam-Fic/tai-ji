/**
 * PS-119 探针：taiji 提示模板镜像（infra/pi/prompt-template.ts 的 parseCommandArgs /
 * substituteArgs）逐输入对拍 pi 实装 dist/core/prompt-templates.js（语义权威，node_modules
 * 实装版）。pi 升级改参数解析/占位符词表而镜像未跟 = 本探针红。
 *
 * pi dist 经 pi-semantics 探针 helper 定位（缺依赖即 fail，不静默跳过）。
 */
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { beforeAll, describe, expect, it } from 'vitest'
import { locatePiCodingAgentDist } from './helpers/pi-semantics-probe.js'
import { parseCommandArgs, substituteArgs } from '../prompt-template.js'

/** pi prompt-templates.js 的消费面（动态 import 的 dist 模块按结构声明）。 */
type PiPromptTemplatesModule = {
  parseCommandArgs(argsString: string): string[]
  substituteArgs(content: string, args: string[]): string
}

let pi: PiPromptTemplatesModule

beforeAll(async () => {
  const dist = locatePiCodingAgentDist()
  if (dist === null) throw new Error('pi-coding-agent dist not found — cannot run the prompt-template parity check')
  pi = (await import(pathToFileURL(join(dist, 'core', 'prompt-templates.js')).href)) as PiPromptTemplatesModule
})

/** 参数解析语料：引号成组 / 未闭合引号 / 转义引号 / 空引号 token / 混合空白。 */
const ARGS_CORPUS: readonly string[] = [
  '',
  '   ',
  'a b c',
  '"a b" c',
  "'a b' c",
  '"" \'\' x',
  'a "unclosed quote',
  '"say \\"hi\\"" tail',
  'a\'b c\'d e',
  'one\ttwo  three',
  '  leading and trailing  ',
  '"nested \'quote\'" z',
  '\\"escaped\\" plain',
]

/** 替换语料：位置 / 全参 / 缺省值 / 切片 / 未命中 / 边界索引。 */
const SUBSTITUTE_CORPUS: readonly string[] = [
  'Hello $1 and ${1:-fallback}',
  '[$ARGUMENTS] [${@:-none}]',
  'slice ${@:2} tail',
  'slice ${@:2:2} tail',
  'slice ${@:0} tail',
  '${2:-d2} / ${5:-d5}',
  'plain $1$2',
  '$0 $99',
  'no placeholders here',
  '${ARGUMENTS:-empty}',
]

const ARGS_CASES: readonly string[][] = [[], ['world'], ['x', 'y'], ['x', 'y', 'z'], ['a b', 'c']]

describe('提示模板镜像对拍 pi 实装 dist/core/prompt-templates.js', () => {
  it('parseCommandArgs：语料逐条与 pi 实装同输出', () => {
    for (const input of ARGS_CORPUS) {
      expect(parseCommandArgs(input), `parseCommandArgs(${JSON.stringify(input)})`).toEqual(
        pi.parseCommandArgs(input),
      )
    }
  })

  it('substituteArgs：模板 × 参数集逐条与 pi 实装同输出', () => {
    for (const template of SUBSTITUTE_CORPUS) {
      for (const args of ARGS_CASES) {
        expect(
          substituteArgs(template, args),
          `substituteArgs(${JSON.stringify(template)}, ${JSON.stringify(args)})`,
        ).toBe(pi.substituteArgs(template, args))
      }
    }
  })
})
