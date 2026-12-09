/**
 * remote-access 装配决策 helper（desktop-remote-connect M1/A22 / notify-once 邻接装配面）。
 *
 * 从组合根 index.ts 抽出的可测决策逻辑：index.ts 是 import 即执行 main() 的组合根
 *（coverage-file-gate-exempt 的豁免前提 = 决策逻辑在可直测模块、本文件只剩构造注入与
 * 回调接线），决策 helper 留在组合根内违反该前提且默认档不可测——按
 * utils/connection-hints 同款「组合根决策逻辑下沉可测模块」形态迁出，行为零变化。
 * 层位：infra（协作者 remote-access / mobile-static 同层；transport 仅 type-only
 * 依赖方向豁免；services 层不可达——services→infra value import 被分层检查拦截）。
 *
 * 本模块零进程副作用 import（不执行 main）：测试可安全 import。
 */
import { networkInterfaces } from 'node:os'

import type { RuntimeServerOptions } from '../transport/server.js'
import { readRemoteAccessToken } from '../infra/remote-access.js'
import { createMobileStaticHandler, resolveMobileStaticRoot } from '../infra/mobile-static.js'
import { formatConnectionHints } from '../utils/connection-hints.js'

/**
 * remote-access U0.1 装配（D1/D2/D3/D9；M2 E14 收口）——RuntimeServer 监听选项的远程访问三字段：
 * - host：开态绑 0.0.0.0（LAN 可达，桌面 localhost 天然被覆盖）；关态 undefined =
 *   ConnectionManager 默认 127.0.0.1（与现状逐字节一致）。开关切换的后续变化走
 *   runtime.remoteAccess 换绑帧，不经 argv。
 * - remoteTokenProvider：**恒装配**（M2：开关免重启后，关态启动的 runtime 被 UI 开启时
 *   必须立即接住 remote token 握手，等下次 spawn 补装 = 开关失效）。每次 auth 握手热读
 *   remote-access.json：enabled=false 返回 null（关态 remote 通道为空，fail-closed）——
 *   关态语义由文件事实承载，不再由装配时点决定；轮换文件即生效不变。
 * - mobileStaticHandler（S3 挂载裁决上移组合根；M2 E14 装配条件收口）：装配条件 =
 *   --mobile-dist 在场且探测通过——与 --remote-access flag 解耦（开关免重启后，关态
 *   启动的 runtime 也持有手机壳 handler，开关切开后手机端立即可用，无需重启补装）；
 *   remoteAccess flag 只决定 host 一条。dist 未传时 resolveMobileStaticRoot 首行短路
 *   （零探测副作用零日志；开态却未传才响亮 E5 告警）。静态实现/穿越防护（E4）在
 *   mobile-static.ts，ConnectionManager 只按「是否注入 handler」分派。
 */
export function buildRemoteAccessListenOptions(remoteAccess: boolean, mobileDist: string | undefined): RuntimeServerOptions {
  const mobileStaticRoot = resolveMobileStaticRoot({ remoteAccess, mobileDist })
  return {
    host: remoteAccess ? '0.0.0.0' : undefined,
    remoteTokenProvider: readRemoteAccessToken,
    mobileStaticHandler: mobileStaticRoot !== null ? createMobileStaticHandler(mobileStaticRoot) : undefined,
  }
}

/**
 * desktop-remote-connect A22（裁决 2026-12-02）：服务端「复制连接串」入口归 M2，M1 兜底 =
 * 启动时 stdout 输出可直连的连接串——headless / SSH 无图形界面时用户从终端复制即连。
 * token 读取失败时 readRemoteAccessToken 自身已响亮告警（fail-closed），此处无提示可打；
 * 每网卡 IPv4 一条，无常规网卡回退 hostname 一条（formatConnectionHints 契约）。
 */
export function printRemoteConnectionHints(port: number): void {
  const hintToken = readRemoteAccessToken()
  if (hintToken === null) return
  for (const hint of formatConnectionHints(port, hintToken, networkInterfaces())) {
    // 凭据不进持久化日志（业界惯例：Jenkins 初始密码 / Grafana / Postgres）：console.*
    // 被 initLogger patchConsole tee 进 <dataDir>/logs/runtime-*.log（0644 + 随诊断包外带），
    // 连接串内嵌 token 明文不能走该通道——process.stdout.write 直写绕过 tee（patchConsole
    // 只拦 console.*）。stdout 一次性输出：headless 终端直出可复制，错过重启可见。
    // 流写护栏：半关闭/destroyed 的 stdout 上 write 同步抛 EPIPE，启动横幅是 best-effort
    // 提示，失败静默跳过（绝不让提示行打穿启动路径）。
    try {
      process.stdout.write(`[remote-access] 连接串 ${hint}\n`)
    } catch {
      // stdout 不可写（管道对端已关）：放弃本条提示，连接串随下次启动重现。
      // warn 不含 token，tee 进日志无害
      console.warn('[remote-access] 连接串提示输出失败（stdout 不可写）')
    }
  }
}
