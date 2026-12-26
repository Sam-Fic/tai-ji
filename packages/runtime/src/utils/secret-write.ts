import { chmodSync, writeFileSync } from 'node:fs'
import { atomicWrite, type AtomicWriteOptions } from './fs-utils.js'

/** 凭据文件默认权限：0600（仅属主可读写）。 */
export const SECRET_FILE_MODE = 0o600

export type SecretWriteOptions = Omit<AtomicWriteOptions, 'mode' | 'enforceModeAfterRename'> & {
  /** 权限位覆盖（缺省 0o600）。 */
  mode?: number
}

/**
 * 敏感文件（凭据 / secret / 0600 状态）写入统一入口：atomicWrite(mode) + rename 后 chmod
 * 兜底。
 *
 * 为什么封一层：散落各处的「写 secret + 0600 + 覆盖已存在文件需后置 chmod」样板
 * （quota-service / tts-service / auth-storage / provider-instances-store）——
 * mode 创建 tmp 即生效（无先 0644 落盘再补 chmod 的权限竞态窗口），rename 后
 * enforceModeAfterRename 再 chmod 一次使权限位不依赖实现细节；tmp+rename 同时消除
 * 原地写半截文件的撕裂面。
 */
export function writeSecretFile(filePath: string, data: string | Buffer, opts?: SecretWriteOptions): void {
  atomicWrite(filePath, data, {
    ...opts,
    mode: opts?.mode ?? SECRET_FILE_MODE,
    enforceModeAfterRename: true,
  })
}

/**
 * 就地写敏感文件（非原子，覆盖已存在文件时后置 chmod 收敛权限）。
 *
 * 与 writeSecretFile 的分工：需要原子替换（tmp+rename）的凭据状态写走 atomicWrite 版；
 * 对「目标文件只读应尊重写保护（写入失败保留旧值）」有语义契约的调用方（quota/tts 的
 * cookie/apiKey 文件）走就地写——rename 只依赖目录写权限，会绕过文件级只读保护。
 */
export function writeSecretFileInPlace(
  filePath: string,
  data: string | Buffer,
  mode: number = SECRET_FILE_MODE,
): void {
  writeFileSync(filePath, data, { encoding: 'utf-8', mode })
  chmodSync(filePath, mode)
}
