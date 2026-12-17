// src/shared/regular-file.ts
//
// 常规文件读前置原语（open(O_NONBLOCK) + 同 fd fstat 确认 isFile）。
//
// 为什么存在：FIFO/socket/设备文件上 readFileSync 会永久阻塞（无写端时），而
// ADR-0190 禁一切看门狗与时间窗判死——一次挂死即整条读链（status / 投影 / 对账 /
// 留存清扫）不可用，只能强退。「existsSync + readFileSync」或「statSync 后再
// readFileSync」都有 TOCTOU 窗口（stat 时是普通文件、读时被换成 FIFO）；open 带
// O_NONBLOCK 让 FIFO 的 open 本身也不阻塞，fstat 在同一个 fd 上判定，窗口从结构上
// 消失（O_NONBLOCK 对普通文件读无副作用）。
//
// 错误契约（计算器/裁判分层：本模块只产事实，语义归调用方）：
// - open 失败（ENOENT / EACCES / EISDIR…）：裸 fs 错误原样上抛，调用方按各自领域
//   语义映射（journal-store → 领域三段式错误；event-tail → 空流缺省或上抛）；
// - 非常规文件：NotRegularFileError（携带文件类型描述，fd 已在本函数内关闭）——
//   journal-store 判 stream_corrupted，event-tail 按「不可作为事件流」缺省降级，
//   runtime 读面归各自的无锚 / 结构化错误臂。
//
// 消费方：workflow2/storage/journal-store.ts（journal 与 spill 读面）、
// execution/persistence/event-tail.ts（offset 续读）、runtime 模型网关 / 覆盖查询
// （journal 头窗口与尾窗口读）。生产依赖不引本仓生产码的消费面（session-reader）
// 以同式镜像，一致性靠镜像侧「镜像 core 存储层读前置契约」注释锚定。

import { closeSync, constants as fsConstants, fstatSync, openSync } from "node:fs";

/** 文件类型的人类可读描述（错误文案用）。 */
function describeFileType(stats: ReturnType<typeof fstatSync>): string {
  if (stats.isFIFO()) return "FIFO";
  if (stats.isSocket()) return "socket";
  if (stats.isDirectory()) return "directory";
  if (stats.isCharacterDevice()) return "character device";
  if (stats.isBlockDevice()) return "block device";
  return "special file";
}

/** 路径不是常规文件（FIFO/socket/目录/设备——不可作为普通文件读取，读即挂死/报错）。 */
export class NotRegularFileError extends Error {
  readonly fileType: string;

  constructor(fileType: string, filePath: string) {
    super(`path is not a regular file (${fileType}): ${filePath}`);
    this.name = "NotRegularFileError";
    this.fileType = fileType;
  }
}

/**
 * 只读打开常规文件：open(O_RDONLY | O_NONBLOCK) + 同 fd fstat 确认 isFile。
 *
 * 返回 { fd, size }（fd + 打开时点 size；后续读取与关闭由调用方执行，异常路径都要
 * 关）；非常规文件抛 NotRegularFileError（fd 已关闭），裸 fs 错误（ENOENT 等）原样
 * 上抛。
 */
export function openRegularFileSync(filePath: string): { fd: number; size: number } {
  const fd = openSync(filePath, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile()) {
      throw new NotRegularFileError(describeFileType(stats), filePath);
    }
    return { fd, size: stats.size };
  } catch (err) {
    closeSync(fd);
    throw err;
  }
}
