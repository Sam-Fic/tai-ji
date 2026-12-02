/**
 * rl:* 输入校验单测（validators 纯函数）。
 *
 * 覆盖：parseRlConnectInput（record / direct 两形态 + 非法形态拒绝）、
 * parseRlHostsSaveInput（新建 token 必填在校验层拒绝；token 形态 64-hex 判据）、
 * parseRlHostsRemoveInput、host/port/token 判据函数与长度上界。
 *
 * 运行：cd apps/electron/main && npx vitest run test/remote-link-validators.test.ts
 */
import { describe, it, expect } from 'vitest'
import {
  parseRlConnectInput,
  parseRlHostsSaveInput,
  parseRlHostsRemoveInput,
  isValidRemoteHost,
  isValidRemotePort,
  isValidRemoteToken,
} from '../remote-link/validators.js'

const VALID_TOKEN = 'a'.repeat(64)

describe('isValidRemoteHost', () => {
  it('放行域名 / IPv4 / .local mDNS 名', () => {
    expect(isValidRemoteHost('my-mac.local')).toBe(true)
    expect(isValidRemoteHost('192.168.1.5')).toBe(true)
    expect(isValidRemoteHost('example.tailscale.net')).toBe(true)
  })

  it('拒绝空值与非字符串', () => {
    expect(isValidRemoteHost('')).toBe(false)
    expect(isValidRemoteHost(null)).toBe(false)
    expect(isValidRemoteHost(42)).toBe(false)
  })

  it('拒绝含冒号 / 斜杠 / 空白（与连接串判据一致，IPv6 括号形态不支持）', () => {
    expect(isValidRemoteHost('host:5760')).toBe(false)
    expect(isValidRemoteHost('host/path')).toBe(false)
    expect(isValidRemoteHost('my host')).toBe(false)
  })

  it('长度上界 253（RFC 1035）：上界内放行，超界拒绝（超长 host 的失败 detail 会整串回显错误面板）', () => {
    expect(isValidRemoteHost(`${'a'.repeat(61)}.local`)).toBe(true)
    expect(isValidRemoteHost('a'.repeat(253))).toBe(true)
    expect(isValidRemoteHost('a'.repeat(254))).toBe(false)
    expect(isValidRemoteHost('a'.repeat(100_000))).toBe(false)
    expect(parseRlConnectInput({ host: 'a'.repeat(100_000), port: 5760, token: VALID_TOKEN })).toBeNull()
  })
})

describe('isValidRemotePort', () => {
  it('放行 1..65535 整数', () => {
    expect(isValidRemotePort(1)).toBe(true)
    expect(isValidRemotePort(5760)).toBe(true)
    expect(isValidRemotePort(65535)).toBe(true)
  })

  it('拒绝 0 / 65536 / 非整数 / 非数字', () => {
    expect(isValidRemotePort(0)).toBe(false)
    expect(isValidRemotePort(65536)).toBe(false)
    expect(isValidRemotePort(5760.5)).toBe(false)
    expect(isValidRemotePort('5760')).toBe(false)
  })
})

describe('isValidRemoteToken', () => {
  it('放行 64 位 hex 小写', () => {
    expect(isValidRemoteToken(VALID_TOKEN)).toBe(true)
  })
  it('拒绝短串 / 大写 / 非 hex', () => {
    expect(isValidRemoteToken('a'.repeat(63))).toBe(false)
    expect(isValidRemoteToken('A'.repeat(64))).toBe(false)
    expect(isValidRemoteToken(`${'g'.repeat(64)}`)).toBe(false)
  })
})

describe('parseRlConnectInput', () => {
  it('recordId 形态收窄', () => {
    expect(parseRlConnectInput({ recordId: 'rec-1' })).toEqual({ kind: 'record', recordId: 'rec-1' })
  })

  it('直连形态收窄（save 缺省 false，name 缺省 undefined）', () => {
    expect(parseRlConnectInput({ host: 'h.local', port: 5760, token: VALID_TOKEN })).toEqual({
      kind: 'direct',
      host: 'h.local',
      port: 5760,
      token: VALID_TOKEN,
      name: undefined,
      save: false,
    })
    expect(parseRlConnectInput({ host: 'h.local', port: 5760, token: VALID_TOKEN, name: '家', save: true })).toEqual({
      kind: 'direct',
      host: 'h.local',
      port: 5760,
      token: VALID_TOKEN,
      name: '家',
      save: true,
    })
  })

  it('非法形态拒绝', () => {
    expect(parseRlConnectInput(null)).toBeNull()
    expect(parseRlConnectInput('connect')).toBeNull()
    expect(parseRlConnectInput({})).toBeNull()
    expect(parseRlConnectInput({ recordId: '' })).toBeNull()
    expect(parseRlConnectInput({ host: 'h', port: 5760 })).toBeNull() // 直连缺 token
    expect(parseRlConnectInput({ host: 'bad host', port: 5760, token: VALID_TOKEN })).toBeNull()
    expect(parseRlConnectInput({ host: 'h', port: 0, token: VALID_TOKEN })).toBeNull()
    expect(parseRlConnectInput({ host: 'h', port: 5760, token: 'short' })).toBeNull()
    expect(parseRlConnectInput({ host: 'h', port: 5760, token: VALID_TOKEN, save: 'yes' })).toBeNull()
  })
})

describe('parseRlHostsSaveInput', () => {
  it('新建（无 id）与编辑（有 id）形态收窄，token 可缺省', () => {
    expect(parseRlHostsSaveInput({ name: 'n', host: 'h', port: 1, token: VALID_TOKEN })).toEqual({
      id: undefined, name: 'n', host: 'h', port: 1, token: VALID_TOKEN,
    })
    expect(parseRlHostsSaveInput({ id: 'rec-1', name: 'n', host: 'h', port: 1 })).toEqual({
      id: 'rec-1', name: 'n', host: 'h', port: 1, token: undefined,
    })
  })

  it('非法形态拒绝（name 空 / token 非 64-hex / 非对象）', () => {
    expect(parseRlHostsSaveInput(null)).toBeNull()
    expect(parseRlHostsSaveInput({ name: '', host: 'h', port: 1 })).toBeNull()
    expect(parseRlHostsSaveInput({ id: 'rec-1', name: 'n', host: 'h', port: 1, token: 'nope' })).toBeNull()
    expect(parseRlHostsSaveInput({ id: '', name: 'n', host: 'h', port: 1 })).toBeNull()
  })

  it('新建（无 id）token 必填在校验层拒绝；编辑（有 id）token 可缺省', () => {
    expect(parseRlHostsSaveInput({ name: 'n', host: '127.0.0.1', port: 8080 })).toBeNull()
    expect(parseRlHostsSaveInput({ id: 'rec-1', name: 'n', host: 'h', port: 1 })).not.toBeNull()
  })

  it('长度上界 100：超长 name / id 拒绝（MiB 级串不落存档、不整串回 renderer），100 整放行', () => {
    expect(parseRlHostsSaveInput({ name: 'x'.repeat(1_048_576), host: 'h', port: 1, token: VALID_TOKEN })).toBeNull()
    expect(parseRlHostsSaveInput({ name: 'x'.repeat(101), host: 'h', port: 1, token: VALID_TOKEN })).toBeNull()
    expect(parseRlHostsSaveInput({ name: 'x'.repeat(100), host: 'h', port: 1, token: VALID_TOKEN })).not.toBeNull()
    expect(parseRlConnectInput({ recordId: 'x'.repeat(101) })).toBeNull()
    expect(parseRlConnectInput({ host: 'h.local', port: 5760, token: VALID_TOKEN, name: 'x'.repeat(101) })).toBeNull()
  })
})

describe('parseRlHostsRemoveInput', () => {
  it('{ id } 收窄；非法拒绝', () => {
    expect(parseRlHostsRemoveInput({ id: 'rec-1' })).toEqual({ id: 'rec-1' })
    expect(parseRlHostsRemoveInput({ id: '' })).toBeNull()
    expect(parseRlHostsRemoveInput({})).toBeNull()
    expect(parseRlHostsRemoveInput(null)).toBeNull()
  })
})
