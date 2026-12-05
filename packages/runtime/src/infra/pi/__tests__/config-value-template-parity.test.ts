/**
 * 配置值模板语法的对拍：taiji 侧单源解析器（@zhushanwen/pi-rpc config-value-template）
 * 逐输入比对 pi 实装 dist/core/resolve-config-value.js（resolveConfigValue /
 * getConfigValueEnvVarNames）——后者是语义权威，前者是它的镜像。
 *
 * 为什么钉这一条：runtime 凭据 resolver（判「实例凭据是否已配置」）与 pi 出站 env 组装
 * （收集实例凭据引用的环境变量名）共用这份解析；pi 升级改语法而镜像未跟，两侧会同时
 * 漂移且无红灯——「resolver 判已配置、pi 子进程鉴权失败」正是本对拍要拦的断链形态。
 *
 * pi dist 经 pi-semantics 探针 helper 定位（缺依赖即 fail，不静默跳过）。
 */
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { beforeAll, describe, expect, it } from 'vitest'
import {
  collectConfigValueEnvNames,
  parseConfigValueTemplate,
  resolveConfigValueTemplate,
} from '@zhushanwen/pi-rpc'
import { locatePiCodingAgentDist } from './helpers/pi-semantics-probe.js'

/** pi resolve-config-value.js 的消费面（动态 import 的 dist 模块按结构声明）。 */
type PiConfigValueModule = {
  getConfigValueEnvVarNames(config: string): string[]
  resolveConfigValue(config: string, env?: Record<string, string>): string | undefined
}

let pi: PiConfigValueModule

beforeAll(async () => {
  const dist = locatePiCodingAgentDist()
  if (dist === null) throw new Error('pi-coding-agent dist not found — cannot run the config-value parity check')
  pi = (await import(pathToFileURL(join(dist, 'core', 'resolve-config-value.js')).href)) as PiConfigValueModule
})

/** 语料覆盖 pi parseConfigValueTemplate 的每条分支：裸引用 / 花括号 / 合法与非法名 / 转义对 / 缺结束花括号 / 孤立 $。 */
const CORPUS: readonly string[] = [
  'sk-plain-key',
  '',
  '$PINST_PARITY_A',
  'prefix-$PINST_PARITY_A-suffix',
  '${PINST_PARITY_A}',
  'a${PINST_PARITY_A}b$PINST_PARITY_B',
  '$PINST_PARITY_A$PINST_PARITY_A',
  '$PINST_PARITY_A$!',
  '$$PINST_PARITY_A',
  'a$$b$!c',
  '${1BAD}',
  '${A-B}',
  '${PINST_PARITY_A',
  'tail$',
  '$}',
  '$PINST_PARITY_A.B-C',
  '!cat $PINST_PARITY_A',
  '${ PINST_PARITY_A }',
  '$pinst_parity_lower',
]

const ENV: Record<string, string> = {
  PINST_PARITY_A: 'va',
  PINST_PARITY_B: 'vb',
  pinst_parity_lower: 'vl',
}

describe('配置值模板语法：taiji 解析器对拍 pi resolve-config-value.js', () => {
  it('引用名集合逐输入一致（getConfigValueEnvVarNames）', () => {
    for (const template of CORPUS) {
      expect(collectConfigValueEnvNames(template), template).toEqual(pi.getConfigValueEnvVarNames(template))
    }
  })

  it('展开结果逐输入一致（全部引用有值 / 全部引用缺失两轮）', () => {
    // command 形态不进展开对拍：pi 的 resolveConfigValue 对它会真的执行 shell 命令
    for (const template of CORPUS.filter(t => !t.startsWith('!'))) {
      const ours = (env: Record<string, string>) => resolveConfigValueTemplate(parseConfigValueTemplate(template), n => env[n])
      expect(ours(ENV), template).toBe(pi.resolveConfigValue(template, ENV))
      // 空环境下 pi 会回落 process.env；语料里的变量名带专有前缀，进程环境里必然没有
      expect(ours({}), template).toBe(pi.resolveConfigValue(template, {}))
    }
  })

  it('command 形态：两侧都不产出引用名，taiji 侧不执行命令', () => {
    expect(collectConfigValueEnvNames('!echo should-not-run')).toEqual([])
    expect(pi.getConfigValueEnvVarNames('!echo should-not-run')).toEqual([])
  })
})
