/**
 * formatConnectionHints 单测（desktop-remote-connect A22 启动连接串输出）：
 * - 网卡候选过滤：internal 回环与 IPv6 排除，只留非 internal IPv4
 * - 串格式：taiji-connect://<address>:<port>/<token>（端口与 token 逐条在场）
 * - 空候选回退：全 internal / 空快照时产出一条 hostname 兜底串
 * 运行：cd packages/runtime && npx vitest run src/utils/__tests__/connection-hints.test.ts
 */
import { hostname } from 'node:os'
import { describe, expect, it } from 'vitest'
import type { NetworkInterfaceInfo } from 'node:os'
import { formatConnectionString } from '@taiji/shared'
import { formatConnectionHints } from '../connection-hints.js'

const PORT = 8718
const TOKEN = 'f'.repeat(64)

function iface(address: string, family: 'IPv4' | 'IPv6', internal: boolean): NetworkInterfaceInfo {
  const mac = 'aa:bb:cc:dd:ee:ff'
  if (family === 'IPv4') {
    return { address, netmask: '255.255.255.0', family, mac, internal, cidr: `${address}/24` }
  }
  return { address, netmask: 'ffff:ffff:ffff:ffff::', family, mac, internal, cidr: `${address}/64`, scopeid: 0 }
}

describe('formatConnectionHints（启动连接串候选）', () => {
  it('过滤 internal 回环与 IPv6，只产出非 internal IPv4 串，格式含端口与 token', () => {
    const hints = formatConnectionHints(PORT, TOKEN, {
      eth0: [iface('127.0.0.1', 'IPv4', true), iface('192.168.1.5', 'IPv4', false), iface('fe80::1', 'IPv6', false)],
      lo: [iface('127.0.0.1', 'IPv4', true)],
    })

    expect(hints).toEqual([`taiji-connect://192.168.1.5:${PORT}/${TOKEN}`])
    for (const hint of hints) {
      expect(hint).toContain(`:${PORT}/`)
      expect(hint).toContain(`/${TOKEN}`)
      expect(hint.startsWith('taiji-connect://')).toBe(true)
    }
  })

  it('多网卡各产出一条（保序）', () => {
    const hints = formatConnectionHints(PORT, TOKEN, {
      eth0: [iface('192.168.1.5', 'IPv4', false)],
      en0: [iface('10.0.0.7', 'IPv4', false)],
    })
    expect(hints).toEqual([
      `taiji-connect://192.168.1.5:${PORT}/${TOKEN}`,
      `taiji-connect://10.0.0.7:${PORT}/${TOKEN}`,
    ])
  })

  it('产出与 shared formatConnectionString 逐字一致（串形状 SSOT 归 shared，消双轨）', () => {
    const addresses = ['192.168.1.5', '10.0.0.7']
    const hints = formatConnectionHints(PORT, TOKEN, {
      eth0: addresses.map((address) => iface(address, 'IPv4', false)),
    })
    expect(hints).toEqual(addresses.map((address) => formatConnectionString({ host: address, port: PORT, token: TOKEN })))
  })

  it('候选为空（全 internal / 空快照）回退 hostname 兜底串', () => {
    const loopbackOnly = formatConnectionHints(PORT, TOKEN, { lo: [iface('127.0.0.1', 'IPv4', true)] })
    expect(loopbackOnly).toEqual([`taiji-connect://${hostname()}:${PORT}/${TOKEN}`])

    const empty = formatConnectionHints(PORT, TOKEN, {})
    expect(empty).toEqual([`taiji-connect://${hostname()}:${PORT}/${TOKEN}`])
  })
})
