/**
 * 时长格式化纯函数（remote-link 状态条双时长行：服务端 uptime / 本次连接计时）。
 * 输入秒，输出用户可读中文时长串；分段截断到分钟精度（小时段不显示秒）。
 */
export function fmtDuration(totalSeconds: number): string {
  const SECONDS_PER_MINUTE = 60
  const SECONDS_PER_HOUR = 3600
  const s = Math.max(0, Math.floor(totalSeconds))
  if (s < SECONDS_PER_MINUTE) return `${s} 秒`
  if (s < SECONDS_PER_HOUR) return `${Math.floor(s / SECONDS_PER_MINUTE)} 分 ${s % SECONDS_PER_MINUTE} 秒`
  return `${Math.floor(s / SECONDS_PER_HOUR)} 小时 ${Math.floor((s % SECONDS_PER_HOUR) / SECONDS_PER_MINUTE)} 分`
}
