/**
 * 连接串候选格式化（desktop-remote-connect A22）：远程访问开态的服务端在启动输出里
 * 打印可直连的 taiji-connect:// 串，用户从 stdout / 日志文件复制即可发起连接——
 * 替代「到服务器图形界面远程访问页手工抄地址与 token」的发现路径（headless /
 * SSH 场景无图形界面可用）。
 *
 * 归属：utils/ 叶子层（ADR 0004）——确定性纯拼接（地址 × 端口 × token），零 IO、
 * 零网络探测；interfaces 由调用方注入 os.networkInterfaces() 快照。
 */
import { hostname } from 'node:os'
import type { NetworkInterfaceInfo } from 'node:os'
import { formatConnectionString } from '@taiji/shared'

/**
 * 遍历网卡快照，每个非 internal 的 IPv4 地址产出一条
 * `taiji-connect://<address>:<port>/<token>`（IPv6 括号形态不受连接串解析支持，
 * 见 shared parseConnectionString，故不产出）；候选为空（容器 / 无常规网卡）回退
 * 一条 os.hostname() 兜底串——调用方日志恒有至少一条可试串。
 *
 * 串拼接 SSOT = shared formatConnectionString（与 parseConnectionString 互逆运算），
 * 本模块只负责候选发现（网卡过滤 + 兜底），不再本地手拼形状。
 */
export function formatConnectionHints(port: number, token: string, interfaces: NodeJS.Dict<NetworkInterfaceInfo[]>): string[] {
  const hints: string[] = []
  for (const infos of Object.values(interfaces)) {
    for (const info of infos ?? []) {
      if (info.internal || info.family !== 'IPv4') continue
      hints.push(formatConnectionString({ host: info.address, port, token }))
    }
  }
  if (hints.length === 0) hints.push(formatConnectionString({ host: hostname(), port, token }))
  return hints
}
