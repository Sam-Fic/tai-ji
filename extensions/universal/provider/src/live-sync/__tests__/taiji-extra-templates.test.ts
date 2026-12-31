/**
 * taiji-extra-templates 镜像对账（纯读，零 mkdtemp——默认单测组常跑）。
 *
 * 被测面 = `src/taiji-extra-templates.ts`（编译期快照 taijiExtra 段的字面量镜像）。镜像的
 * 一致性不靠注释互指：本文件把镜像与权威源（builtin-providers.json）逐字段比对，快照段
 * 变化而镜像未重生成即红灯。另钉一条注册期前提：模板 api 必须在 pi-ai compat 注册表内
 * ——pi 注册扩展 provider 时不校验 api，缺协议到请求期才抛「No API provider registered」，
 * 那时用户看到的是一次失败的对话而不是一条可见的注册错误。
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { getApiProvider } from '@earendil-works/pi-ai/compat'

import { TAIJI_EXTRA_TEMPLATES } from '../taiji-extra-templates.ts'

/** 权威源：runtime 包的编译期快照（gen-builtin-providers.mjs 落盘）。 */
const SNAPSHOT_URL = new URL('../../../../../../packages/runtime/src/generated/builtin-providers.json', import.meta.url)

type SnapshotProvider = {
  id: string
  name: string
  api?: string
  baseUrl?: string
  models?: unknown[]
  taijiExtra?: boolean
}

/** 快照 taijiExtra 段按镜像的消费面投影（与生成脚本 pickTemplate 同口径）。 */
function snapshotProjection(): unknown[] {
  const snapshot = JSON.parse(readFileSync(SNAPSHOT_URL, 'utf8')) as { providers?: SnapshotProvider[] }
  return (snapshot.providers ?? [])
    .filter((p) => p.taijiExtra === true)
    .map((p) => ({ id: p.id, name: p.name, api: p.api, baseUrl: p.baseUrl, models: p.models }))
}

describe('taiji-extra-templates 镜像对账', () => {
  it('镜像 = 快照 taijiExtra 段的注册消费面投影（逐字段深相等，条目不多不少）', () => {
    const expected = snapshotProjection()
    expect(expected.length).toBeGreaterThan(0)
    expect(TAIJI_EXTRA_TEMPLATES).toEqual(expected)
  })

  it('模板 provider 级 api 与每条模型的 api 都在 pi-ai compat 注册表内', () => {
    for (const template of TAIJI_EXTRA_TEMPLATES) {
      expect(getApiProvider(template.api), `template ${template.id} api`).toEqual(expect.anything())
      for (const model of template.models) {
        expect(getApiProvider(model.api ?? template.api), `${template.id}/${model.id} api`).toEqual(expect.anything())
      }
    }
  })
})
