// src/__tests__/config-value-template.test.ts
//
// 配置值模板语法解析测试：`$VAR` / `${VAR}` 引用、`$$` / `$!` 转义、非法名与缺结束
// 花括号的字面量回落、引用名去重保序、command 形态零引用、展开的「任一缺失即整值
// undefined」语义。与 pi 实装的逐输入对拍在 runtime 侧（infra/pi/__tests__/
// config-value-template-parity.test.ts——pi 包不是本包依赖）；实例清单 → 引用名的派生
// 在 runtime（services/__tests__/provider-instance-read-side.test.ts），本包不读实例清单。

import { describe, expect, it } from 'vitest'

import {
  collectConfigValueEnvNames,
  isCommandConfigValue,
  parseConfigValueTemplate,
  resolveConfigValueTemplate,
} from '../config-value-template.ts'

describe('parseConfigValueTemplate / collectConfigValueEnvNames', () => {
  it('裸 $VAR 与 ${VAR} 引用：解析为 env 片段，字面量分段保留', () => {
    expect(parseConfigValueTemplate('sk-$TEAM_KEY-x${REGION}!')).toEqual([
      { type: 'literal', value: 'sk-' },
      { type: 'env', name: 'TEAM_KEY' },
      { type: 'literal', value: '-x' },
      { type: 'env', name: 'REGION' },
      { type: 'literal', value: '!' },
    ])
    expect(collectConfigValueEnvNames('Bearer $TOKEN/${TOKEN_2}')).toEqual(['TOKEN', 'TOKEN_2'])
  })

  it('变量名在首个非法字符处截止（前缀规则），纯字面量零引用', () => {
    expect(parseConfigValueTemplate('$A.B-C')).toEqual([
      { type: 'env', name: 'A' },
      { type: 'literal', value: '.B-C' },
    ])
    expect(collectConfigValueEnvNames('plain-key-no-dollar')).toEqual([])
    expect(collectConfigValueEnvNames('')).toEqual([])
  })

  it('$$ / $! 是转义的字面量，不产生引用', () => {
    expect(parseConfigValueTemplate('a$$b$!c')).toEqual([{ type: 'literal', value: 'a$b!c' }])
    expect(collectConfigValueEnvNames('$$HOME')).toEqual([])
  })

  it('${非法名} 与缺结束花括号按字面量处理，不产生引用', () => {
    expect(parseConfigValueTemplate('${1ABC} ${A-B} ${')).toEqual([{ type: 'literal', value: '${1ABC} ${A-B} ${' }])
    expect(collectConfigValueEnvNames('${1ABC}${A-B}${')).toEqual([])
  })

  it('相邻字面量合并为一个片段；尾部孤立的 $ 是字面量', () => {
    expect(parseConfigValueTemplate('ab$')).toEqual([{ type: 'literal', value: 'ab$' }])
    expect(parseConfigValueTemplate('$}')).toEqual([{ type: 'literal', value: '$}' }])
  })

  it('引用名去重并按首次出现顺序', () => {
    expect(collectConfigValueEnvNames('$B$A${B}$C$A')).toEqual(['B', 'A', 'C'])
  })

  it('command 形态（! 前缀）不是模板：不引用环境变量（pi 同语义）', () => {
    expect(collectConfigValueEnvNames('!cat $HOME/.key')).toEqual([])
    expect(collectConfigValueEnvNames('!vault read secret')).toEqual([])
    expect(isCommandConfigValue('!echo x')).toBe(true)
    expect(isCommandConfigValue('$HOME')).toBe(false)
    expect(isCommandConfigValue(7)).toBe(false)
  })
})

describe('resolveConfigValueTemplate', () => {
  const env: Record<string, string> = { TEAM_KEY: 'k1', REGION: 'eu' }

  it('全部引用有值 → 按片段顺序拼接', () => {
    expect(resolveConfigValueTemplate(parseConfigValueTemplate('sk-$TEAM_KEY@${REGION}'), n => env[n])).toBe('sk-k1@eu')
    expect(resolveConfigValueTemplate(parseConfigValueTemplate('a$$b'), n => env[n])).toBe('a$b')
  })

  it('任一引用取不到值 → 整值 undefined（凭据不可用，不产出半截值）', () => {
    expect(resolveConfigValueTemplate(parseConfigValueTemplate('$TEAM_KEY-$MISSING'), n => env[n])).toBeUndefined()
  })
})
