/**
 * 日志内插值压平（防换行注入伪造独立日志行）。
 *
 * 用户可控字符串（cwd / sessionId / taskId / 文件名等）进入 console 日志通道前必须经本
 * 函数：把换行与 C0 控制字符（含 U+2028/U+2029 行分隔符）替换为空格，使一条日志恒占
 * 一行。否则含 `\n[file:changed] ...` 的路径能把一行 warn 拆成两条外观合法的独立日志行
 * （prune-attacks card04 P4-2）。
 *
 * 单源：runtime 与 renderer 同口径消费（prune-attacks wave3 P5-6——renderer 已值依赖
 * @taiji/shared，两包各存一份会在任一侧单独改动时漂移）。
 */
const LOG_CONTROL_CHARS = /[\u0000-\u001f\u007f\u2028\u2029]/g

export function sanitizeLogValue(value: string): string {
  return value.replace(LOG_CONTROL_CHARS, ' ')
}
