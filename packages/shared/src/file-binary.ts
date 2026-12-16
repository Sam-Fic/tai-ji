/**
 * file.readBinary / file.readBinaryIfChanged 领域 DTO（remote-host-parity F18/F19/E14）。
 *
 * 与 file-tree.ts（DirListResult）同型的领域文件就近归属：protocol.ts 只保留 type→payload
 * 映射 SSOT，领域形状按领域下沉。契约要点：
 * - sha256 是 runtime 对**原始字节**计算的内容哈希（非 base64 串哈希，也非客户端缓存
 *   文件名哈希——main image-cache 的 CAS 文件名以 base64 串为哈希输入，两者口径不同、
 *   各自闭环，互不比较）。
 * - base64 = 原始字节的 base64 编码（膨胀 4/3，受 FILE_READ_BINARY_MAX_BYTES 上限约束，
 *   超限在 runtime 显式 too_large 失败，不发超限帧）。
 * - IfChanged 短路：客户端持已知 sha256 请求，内容未变 → `unchanged:true` 无字节返回
 *   （ETag/304 同构语义，F19：虚拟滚动重渲染免同图全量重传）；非法哈希 → invalid_hash。
 */

/** file.readBinary reply：完整字节载荷（base64）+ 内容哈希 + 字节大小。 */
export interface FileReadBinaryResult { // oe-exempt:20261216:framework:wire 契约 DTO（协议形状单源，声明即契约，无第二实现语义）
  ok: true
  /** 归一后的绝对路径（~ 已展开、相对路径已按 session cwd resolve） */
  path: string
  /** 原始字节的 sha256（64 位小写 hex） */
  sha256: string
  /** 原始字节数（= base64 解码后长度） */
  size: number
  /** 原始字节的 base64 编码 */
  base64: string
}

/** file.readBinaryIfChanged reply：短路（unchanged）或完整载荷二选一。 */
export type FileReadBinaryIfChangedResult =
  | { ok: true; unchanged: true; sha256: string }
  | { ok: true; unchanged: false; path: string; sha256: string; size: number; base64: string }

/**
 * file.readBinary / readBinaryIfChanged 错误码（error envelope code 字段值域）。
 * - not_found / permission_denied / read_failed：与 file.read 同族映射
 * - out_of_scope：目标不在会话归属根内（session cwd 树 ∪ 该 session 的存储树域，F18）
 * - is_dir：目标是目录（二进制读只服务文件）
 * - is_unsupported：目标是非常规文件（FIFO/socket/device——open 挂起或设备副作用，读前拒绝；
 *   消费侧不折成 read_failed，给精确文案）
 * - too_large：超过 FILE_READ_BINARY_MAX_BYTES（显式失败，不发超限帧）
 * - invalid_hash：IfChanged 的 sha256 参数非 64 位小写 hex
 */
export type FileBinaryErrorCode =
  | 'not_found'
  | 'is_dir'
  | 'out_of_scope'
  | 'is_unsupported'
  | 'too_large'
  | 'invalid_hash'
  | 'permission_denied'
  | 'read_failed'
