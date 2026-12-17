/**
 * FileError 错误类型（code-architecture §3，#2 F-2）。
 *
 * FileService 所有越界/权限/未实现失败抛 FileError(code)。§6 来源 B NFR-AC-S2/S5
 * 断言按 code 锚定；handler 按 code 转 error envelope。
 *
 * 与 GitService.GitError（git-service.ts，readonly code: string）范式对称，
 * 区别是 FileErrorCode 为联合字面量（穷举分类），handler 可据此做精确分支。
 */
export type FileErrorCode =
  | 'session_not_found'
  | 'btw_line_inactive' // [startup-readiness U4/D5] btw 线不在册（重启窗口）纯读「不支持」——与 session_not_found 可区分的分形（RL3 单测看守）
  | 'permission_denied'
  | 'out_of_cwd' // NFR-AC-S2 越界统一守门
  | 'not_found'
  | 'invalid_path' // file.listDir：相对/空路径拒绝（无 session 上下文，相对语义不成立）
  | 'not_a_directory' // file.listDir：目标存在但不是目录（stat 先行区分，readdir ENOTDIR 不再歧义）
  | 'out_of_scope' // file.readBinary：目标不在会话归属根内（session cwd 树 ∪ 存储树域，F18）
  | 'is_dir' // file.readBinary：目标是目录（二进制读只服务文件）
  | 'is_unsupported' // file.readBinary：目标是非常规文件（FIFO/socket/device——open 挂起或设备副作用，读前拒绝）
  | 'too_large' // file.readBinary：超过 FILE_READ_BINARY_MAX_BYTES（显式失败，不发超限帧）
  | 'invalid_hash' // file.readBinaryIfChanged：sha256 参数非 64 位小写 hex
  | 'read_failed'
  | 'not_implemented' // AC-14.4 file.write 骨架（#14 实现延后，handler 转 { implemented:false }）

/** 文件操作失败错误类型。handler 按 code 转 error envelope（D10/P0-B）。 */
export class FileError extends Error {
  readonly code: FileErrorCode
  constructor(code: FileErrorCode, message?: string) {
    super(message ?? code)
    this.name = 'FileError'
    this.code = code
  }
}
