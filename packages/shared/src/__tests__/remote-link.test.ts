import { describe, it, expect, expectTypeOf } from 'vitest'
import {
  REMOTE_PROTOCOL_VERSION,
  REMOTE_RESTART_EXIT_CODE,
  REMOTE_RESTART_ACK_FRAME_TYPE,
  REMOTE_RESTART_FRAME_TYPE,
  formatConnectionString,
  parseConnectionString,
  type RemoteConnectParts,
  type RemoteHostRecord,
  type RemoteHostView,
} from '../remote-link'
import type { ClientMessageType, ServerMessageType } from '../protocol'
import { REMOTE_TOKEN_HEX64 } from '../remote-access'

const TOKEN = 'a1b2c3d4e5f6a7b8a1b2c3d4e5f6a7b8a1b2c3d4e5f6a7b8a1b2c3d4e5f6a7b8'

const VALID_PARTS: RemoteConnectParts = { host: 'mac-mini.local', port: 8931, token: TOKEN }

describe('常量契约', () => {
  it('REMOTE_PROTOCOL_VERSION = 1，类型为字面量（非宽化 number）', () => {
    expect(REMOTE_PROTOCOL_VERSION).toBe(1)
    expectTypeOf<typeof REMOTE_PROTOCOL_VERSION>().toEqualTypeOf<1>()
  })

  it('REMOTE_RESTART_EXIT_CODE = 193，类型为字面量', () => {
    expect(REMOTE_RESTART_EXIT_CODE).toBe(193)
    expectTypeOf<typeof REMOTE_RESTART_EXIT_CODE>().toEqualTypeOf<193>()
  })

  it('restart 帧 type 字面量与设计文档 §3 协议增量一致', () => {
    expect(REMOTE_RESTART_FRAME_TYPE).toBe('runtime.restart')
    expect(REMOTE_RESTART_ACK_FRAME_TYPE).toBe('runtime.restart.ack')
    expectTypeOf<typeof REMOTE_RESTART_FRAME_TYPE>().toEqualTypeOf<'runtime.restart'>()
    expectTypeOf<typeof REMOTE_RESTART_ACK_FRAME_TYPE>().toEqualTypeOf<'runtime.restart.ack'>()
  })

  it('restart 帧 type 是协议联合成员（协议侧删改成员名时本断言与 satisfies 双断裂）', () => {
    expectTypeOf<typeof REMOTE_RESTART_FRAME_TYPE>().toMatchTypeOf<ClientMessageType>()
    expectTypeOf<typeof REMOTE_RESTART_ACK_FRAME_TYPE>().toMatchTypeOf<ServerMessageType>()
  })

  it('RemoteHostView 是 RemoteHostRecord 剥离 token 的视图加 A21 连接态装饰（token 不离开 main 进程）', () => {
    expectTypeOf<RemoteHostView>().toEqualTypeOf<Omit<RemoteHostRecord, 'token'> & { connected?: boolean }>()
    expectTypeOf<RemoteHostView>().not.toHaveProperty('token')
  })
})

describe('parseConnectionString → formatConnectionString 往返', () => {
  it('format → parse 还原等值（域名字）', () => {
    expect(parseConnectionString(formatConnectionString(VALID_PARTS))).toEqual(VALID_PARTS)
  })

  it('format → parse 还原等值（IPv4 字）', () => {
    const parts: RemoteConnectParts = { host: '192.168.1.20', port: 8973, token: TOKEN }
    expect(parseConnectionString(formatConnectionString(parts))).toEqual(parts)
  })

  it('parse → format 再生恒等（合法输入无规范化形变）', () => {
    const s = formatConnectionString(VALID_PARTS)
    const parsed = parseConnectionString(s)
    if (!parsed) throw new Error('合法连接串拆解必须成功')
    expect(formatConnectionString(parsed)).toBe(s)
  })

  it('边界端口 1 与 65535 均合法', () => {
    expect(parseConnectionString(formatConnectionString({ ...VALID_PARTS, port: 1 }))?.port).toBe(1)
    expect(parseConnectionString(formatConnectionString({ ...VALID_PARTS, port: 65535 }))?.port).toBe(65535)
  })

  it('formatConnectionString 输出形态 = taiji-connect://<host>:<port>/<token>', () => {
    expect(formatConnectionString(VALID_PARTS)).toBe(`taiji-connect://${VALID_PARTS.host}:${VALID_PARTS.port}/${TOKEN}`)
  })

  it('拆解结果的 token 满足 REMOTE_TOKEN_HEX64 判据（与 server 侧生成判据同源）', () => {
    const parsed = parseConnectionString(formatConnectionString(VALID_PARTS))
    expect(parsed?.token).toMatch(REMOTE_TOKEN_HEX64)
  })
})

describe('parseConnectionString 非法输入 → null', () => {
  it.each([
    ['坏前缀（https）', 'https://host.example:8931/' + TOKEN],
    ['坏前缀（大小写不豁免）', 'TAIJI-CONNECT://host.example:8931/' + TOKEN],
    ['无 scheme', 'host.example:8931/' + TOKEN],
    ['缺 token 段（无斜杠）', 'taiji-connect://host.example:8931'],
    ['token 空', 'taiji-connect://host.example:8931/'],
    ['token 长度不足（63 位）', 'taiji-connect://host.example:8931/' + TOKEN.slice(1)],
    ['token 非十六进制', `taiji-connect://host.example:8931/${'g'.repeat(64)}`],
    ['token 大写 hex', `taiji-connect://host.example:8931/${'A'.repeat(64)}`],
    ['端口 0', `taiji-connect://host.example:0/${TOKEN}`],
    ['端口 65536', `taiji-connect://host.example:65536/${TOKEN}`],
    ['端口非纯数字', `taiji-connect://host.example:89a1/${TOKEN}`],
    ['端口缺失', `taiji-connect://host.example:/${TOKEN}`],
    ['host 空', `taiji-connect://:8931/${TOKEN}`],
    ['host 含空白', `taiji-connect://host example:8931/${TOKEN}`],
    ['host 含斜杠（多段）', `taiji-connect://host.example/x:8931/${TOKEN}`],
    ['IPv6 裸地址（冒号形态，刻意不支持）', `taiji-connect://fe80::1:8931/${TOKEN}`],
  ])('%s → null', (_name, s) => {
    expect(parseConnectionString(s)).toBeNull()
  })
})
