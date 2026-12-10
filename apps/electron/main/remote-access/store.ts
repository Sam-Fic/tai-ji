/**
 * remote-access.json 配置存储（main 写侧 SSOT）。
 *
 * remote-access D2：main 是该文件的唯一写入方（生成/轮换 token、开关状态落盘），
 * runtime 是热读方（每次 WS auth 握手读 remote token 入鉴权集合）——因此本模块的
 * 写入形态（原子写 + 0600 + 字段契约）直接构成 runtime 读侧行为的前置：
 * - 原子写：经 main/utils/atomic-write-json（fsync 档：rename 前对 tmp 强制刷盘，
 *   掉电不留内容为空的「完整」文件；rename 原子替换，runtime 热读永不撕裂）；
 * - 0600：token 等同远程控制凭据，禁 group/other 读取（与 runtime-token 同级）；
 * - 字段契约：@taiji/shared 的 RemoteAccessConfig + REMOTE_ACCESS_FILENAME，
 *   shape 判据（对象 + enabled boolean + token string）复用 shared 的
 *   isRemoteAccessConfigShape 单源（与 runtime 读侧 parseRemoteAccessToken
 *   import 同一谓词）；本侧从严策略层（token 64 位 hex 小写 + createdAt 非空
 *   字符串恒校验）叠加其上——从严 vs runtime 读侧 fail-closed 条件校验的
 *   不对称是刻意的双侧策略差异，不上收。
 *
 * E10 main 侧：读取时发现文件损坏（非法 JSON / 字段不合法）→ 重建默认配置写回 +
 * 响亮日志（含恢复指引）；重建写回失败（如 dataDir 只读）→ 降级内存关态继续启动，
 * 不拒启。读失败 / 重建写回失败两类降级的内存配置 token 均为空串（缺失形态）——
 * 不产磁盘上不存在的假 token 误导面板；用户回面板重新开启时 setRemoteAccessEnabled
 * 对缺失形态自愈补发新 token（轮换亦天然自愈），即恢复通道。轮换是现成的人工恢复
 * 通道（重写文件）。
 *
 * 依赖方向：store → node:crypto/fs/path + @taiji/shared（契约与 getDataDir）。
 * dataDir 参数注入（测试用），缺省 getDataDir() 动态推导——禁硬编码数据目录。
 */
import { randomBytes } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isRemoteAccessConfigShape, REMOTE_ACCESS_FILENAME, REMOTE_TOKEN_HEX64, type RemoteAccessConfig } from '@taiji/shared'
import { getDataDir } from '@taiji/shared/paths'
import { atomicWriteJsonFile } from '../utils/atomic-write-json.js'

/** remote token 熵：32 字节 = 256 bit（hex 编码后 64 字符），对齐 runtime-token 量级。 */
const REMOTE_TOKEN_BYTES = 32

/** UTF-8 BOM 首字符（stripBom 判据）：JSON.parse 不接受这个首字符。 */
const UTF8_BOM = 0xfeff

/** 去 UTF-8 BOM：编辑器「UTF-8 with BOM」常态产物，不剥会把合法存档误判成非法 JSON。 */
function stripBom(text: string): string {
  return text.charCodeAt(0) === UTF8_BOM ? text.slice(1) : text
}

/**
 * remote-access.json 文件权限：owner 读写（0600）。文件承载 remote token（LAN 上
 * 完全控制 taiji 的凭据），禁 group/other 读取（D2：与 dataDir 内其他凭据同级）。
 */
const REMOTE_ACCESS_FILE_MODE = 0o600

/** 生成 remote token：32 字节随机值的 hex 编码（64 位小写 hex）。 */
export function generateRemoteAccessToken(): string {
  return randomBytes(REMOTE_TOKEN_BYTES).toString('hex')
}

/** 默认配置工厂：关态 + 新 token + 当前时刻（缺文件/E10 重建共用）。 */
function createDefaultRemoteAccessConfig(): RemoteAccessConfig {
  return { enabled: false, token: generateRemoteAccessToken(), createdAt: new Date().toISOString() }
}

/**
 * 降级配置工厂：关态 + 空 token（缺失形态）+ 当前时刻。
 *
 * 适用磁盘态不可信的降级路径（读失败 / 损坏重建写回失败）：此类降级的内存配置若带
 * 随机新 token，面板会展示一个磁盘上不存在的 token，误导用户拿它去连（必然被拒）。
 * 空 token 是显式缺失形态——上游连接入口对空 token 有真值检查（fullUrl 拼 URL 前
 * 校验 token，空值渲染空链接 + 空占位二维码），不产出假可用链接；且关态下入口卡
 * 整体隐藏。恢复通道：用户回面板重新开启时，setRemoteAccessEnabled 对缺失形态
 * 自愈补发新 token 并落盘，一步回到可用态。
 */
function createDegradedRemoteAccessConfig(): RemoteAccessConfig {
  return { enabled: false, token: '', createdAt: new Date().toISOString() }
}

/**
 * 结构检查（禁 any 红线：unknown 经 shape 收窄后才按契约消费）。
 * shape 判据（对象 + enabled boolean + token string）复用 shared 的
 * isRemoteAccessConfigShape 单源（runtime 读侧 import 同一谓词，判据不可能分叉）；
 * 本侧在其上叠加写侧从严策略：token 恒须 64 位 hex 小写（REMOTE_TOKEN_HEX64）+
 * createdAt 恒须非空字符串——不合法的配置不会被本模块写出。runtime 读侧只强校验
 * enabled/token（hex 校验在 enabled=true 分支），从严差是刻意的双侧策略差异。
 */
export function isValidRemoteAccessConfig(value: unknown): value is RemoteAccessConfig {
  if (!isRemoteAccessConfigShape(value)) return false
  const record = value as Record<string, unknown>
  return (
    REMOTE_TOKEN_HEX64.test(value.token) &&
    typeof record.createdAt === 'string' &&
    record.createdAt.length > 0
  )
}

/** 配置文件绝对路径（dataDir 注入优先，缺省 getDataDir() 动态推导）。 */
function resolveRemoteAccessFilePath(dataDir?: string): string {
  return join(dataDir ?? getDataDir(), REMOTE_ACCESS_FILENAME)
}

/** Node 错误形态收窄（unknown → ErrnoException：携带 string code 的 Error，运行时检查替代 any）。 */
function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && typeof (error as { code?: unknown }).code === 'string'
}

/**
 * 读取当前配置。
 *
 * - 读前 lstat isFile 前置（对齐 remote-link host-store 防线）：路径不是常规文件
 *   （FIFO / 设备 / 目录 / 指向它们的符号链接——lstat 不跟随）时不打开文件，fail-closed
 *   告警 + 降级关态配置（开 FIFO 会阻塞到有写入方为止，本函数在 IPC handler 与每次
 *   spawn 路径上被调用，阻塞即 main 事件循环冻结——宁可没有配置，不能冻结 main）；
 * - 缺文件（ENOENT）→ 默认关态配置（内存返回，不落盘——首次开启/轮换时才产生文件）；
 * - 其他读失败（EACCES/EISDIR 等路径异常）→ 响亮日志照记（降级 ≠ 吞错，对齐 E10 处理
 *   强度）+ 按缺文件同形态降级为默认关态（fail-closed 不变，文件未被改动，不写回）；
 * - 内容读入后先 stripBom 再解析（BOM 形态的合法存档不触发 E10 静默轮换 token——
 *   重建副作用是所有已配对客户端旧 token 失效，能避免的误判必须避免）；
 * - 文件损坏 → E10 重建：写回默认配置 + 响亮日志（ensureRemoteAccessIntegrity）。
 *
 * @param dataDir 可选数据根目录（测试注入）；缺省读 getDataDir()
 */
export function readRemoteAccessConfig(dataDir?: string): RemoteAccessConfig {
  const filePath = resolveRemoteAccessFilePath(dataDir)
  let raw: string
  try {
    // lstat 不跟随符号链接：指向 FIFO/设备的符号链接在这里同样按「不是常规文件」拦下。
    // throwIfNoEntry=false 让「缺文件」（常态）返回 undefined 照常走 readFileSync 的既有
    // ENOENT 分支（单一出口）；lstat 的其他失败（EACCES 等）由下方既有错误分支同型处置。
    const st = lstatSync(filePath, { throwIfNoEntry: false })
    if (st !== undefined && !st.isFile()) {
      console.error(
        `[remote-access] ${REMOTE_ACCESS_FILENAME} 不是常规文件 — 不读取，降级为关态配置（token 空 = 缺失形态，本进程内生效，原文件未被改动）。` +
          '恢复：删除或移走该文件后重启应用；或回桌面端 设置 → 远程连接 重新开启（重写文件即生效，runtime 每次握手热读）',
      )
      return createDegradedRemoteAccessConfig()
    }
    raw = readFileSync(filePath, 'utf-8')
  } catch (error) {
    // 缺文件是首次启动的正常形态：静默降级，不报错不落盘
    if (isErrnoException(error) && error.code === 'ENOENT') {
      return createDefaultRemoteAccessConfig()
    }
    const detail = isErrnoException(error) ? `${error.code}: ${error.message}` : String(error)
    console.error(
      `[remote-access] ${REMOTE_ACCESS_FILENAME} 读取失败（${detail}）— 降级为关态配置（token 空 = 缺失形态，本进程内生效，原文件未被改动）。` +
        '恢复：检查文件权限/占用（权限异常时 chmod 600 归位）后重启应用；或回桌面端 设置 → 远程连接 重新开启（补发新 token 重写文件即生效，runtime 每次握手热读）',
    )
    return createDegradedRemoteAccessConfig()
  }
  return ensureRemoteAccessIntegrity(raw, dataDir)
}

/**
 * E10 main 侧：损坏配置重建。
 *
 * JSON.parse 失败或字段不合法（含 token 非 64 位 hex）→ 重建默认配置（关态 + 新 token）
 * 写回文件 + console.error 响亮日志（含恢复指引）。开态下损坏被重建为关态是刻意的
 * fail-closed：宁可让用户回面板重新开启，不可默认带着未知来源的 token 绑 LAN。
 *
 * 重建写回失败（如 dataDir 只读）不裸抛拒启：降级为内存关态（token 空 = 缺失形态）
 * 继续启动（fail-safe——损坏文件保持原样未被改动，runtime 热读到损坏内容走读侧
 * fail-closed，不形成开放面），响亮日志含恢复指引（检查数据目录权限），重启后重试
 * 重建或回面板重新开启（缺失形态自愈补发新 token）。
 *
 * @param raw 文件原始内容
 * @param dataDir 可选数据根目录（测试注入）
 */
function ensureRemoteAccessIntegrity(raw: string, dataDir?: string): RemoteAccessConfig {
  let parsed: unknown
  try {
    parsed = JSON.parse(stripBom(raw))
  } catch {
    parsed = undefined // 非法 JSON 走统一重建分支
  }
  if (isValidRemoteAccessConfig(parsed)) return parsed
  console.error(
    `[remote-access] ${REMOTE_ACCESS_FILENAME} 内容损坏（非法 JSON 或字段不合法）— 已重建为默认关态配置（新 token）。` +
      '恢复：回桌面端 设置 → 远程连接 重新开启（按新 token 重写文件即生效，runtime 每次握手热读）',
  )
  const rebuilt = createDefaultRemoteAccessConfig()
  try {
    writeRemoteAccessConfig(rebuilt, dataDir)
  } catch (error) {
    const detail = isErrnoException(error) ? `${error.code}: ${error.message}` : String(error)
    const dir = dataDir ?? getDataDir()
    console.error(
      `[remote-access] ${REMOTE_ACCESS_FILENAME} 损坏重建写回失败（${detail}）— 降级为内存关态配置（token 空 = 缺失形态）继续启动，损坏文件未被改动。` +
        `恢复：检查数据目录写权限（chmod u+w 归位目录 ${dir} 或修正属主）后重启应用重试重建；或回桌面端 设置 → 远程连接 重新开启（补发新 token 重写文件即生效，runtime 每次握手热读）`,
    )
    return createDegradedRemoteAccessConfig()
  }
  return rebuilt
}

/**
 * 原子写配置：走 main/utils/atomic-write-json 单一助手，加强档 mode 0600 + fsync。
 *
 * - 原子性 + 掉电半写防护（fsync 档）：rename 的目标 inode 要么是完整旧内容要么是
 *   完整新内容，runtime 热读永不撕裂；fsync 保证 rename 落定时刻数据已在盘上
 *   （防掉电留下内容为空的「完整」文件），fsync 失败即中止写入不 rename；
 * - 0600：token 等同远程控制凭据，禁 group/other 读取（与 runtime-token 同级）。
 * 助手内纪律的机制细节见 atomic-write-json.ts 模块注释。
 *
 * @param config 待写配置（调用方保证字段合法；本模块产出的配置均经结构检查）
 * @param dataDir 可选数据根目录（测试注入）；缺省读 getDataDir()
 */
export function writeRemoteAccessConfig(config: RemoteAccessConfig, dataDir?: string): void {
  const filePath = join(dataDir ?? getDataDir(), REMOTE_ACCESS_FILENAME)
  atomicWriteJsonFile(filePath, config, { mode: REMOTE_ACCESS_FILE_MODE, fsync: true })
}

/**
 * 轮换 remote token：保留 enabled 与 createdAt，仅替换 token 并重写文件。
 *
 * 写文件即生效（D2）：runtime 每次握手热读，下一次新握手起旧 token 失效——
 * 不触发 runtime 重启、不中断在途 turn。存量已认证连接不随轮换踢除（D2 显式判定：
 * 轮换后旧 token 对新握手立即失效，已认证连接保留；需踢除存量连接时关开开关（不重启））。
 *
 * @param dataDir 可选数据根目录（测试注入）
 * @returns 轮换后的完整配置
 */
export function rotateRemoteAccessToken(dataDir?: string): RemoteAccessConfig {
  const current = readRemoteAccessConfig(dataDir)
  const rotated: RemoteAccessConfig = { ...current, token: generateRemoteAccessToken() }
  writeRemoteAccessConfig(rotated, dataDir)
  return rotated
}

/**
 * 切换开关状态：保留 token 与 createdAt，仅改 enabled 并重写文件。
 *
 * listen host（127.0.0.1 ↔ 0.0.0.0）的切换归 runtime（换绑帧）：本函数只落盘——
 * 调用方（IPC handler）写文件后向 runtime 发换绑帧等 ack，不重启 runtime。
 * 关态后文件留存（D2 配套规格③），再开启复活原 token。
 *
 * 降级缺失形态自愈：读侧降级产出的配置 token 为空（磁盘态不可信），直接落盘会写出
 * 开态 + 空 token 的半合法文件（runtime 读侧 fail-closed 全拒，面板却显示已开启）。
 * 本函数在 token 不合法时补发新 token，保证写出的配置恒经结构检查，同时构成降级
 * 后的恢复通道——用户回面板重新开启即获得新 token。
 *
 * @param enabled 目标开关状态
 * @param dataDir 可选数据根目录（测试注入）
 * @returns 更新后的完整配置
 */
export function setRemoteAccessEnabled(enabled: boolean, dataDir?: string): RemoteAccessConfig {
  const current = readRemoteAccessConfig(dataDir)
  const token = REMOTE_TOKEN_HEX64.test(current.token) ? current.token : generateRemoteAccessToken()
  const updated: RemoteAccessConfig = { ...current, enabled, token }
  writeRemoteAccessConfig(updated, dataDir)
  return updated
}
