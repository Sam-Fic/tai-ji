/**
 * API 门面入口 —— 壳层 env 装配（tc-transport-consolidation 终态）。
 *
 * 调用方（composables/features）：`import { session, chat, config, model, extension, plugin, settings } from '@/api'`
 *
 * real 侧直接聚合 @taiji/core/transport/api/domains/* 真源（中间件已下沉 core，
 * 壳不再持有域实现；settings 域的 Electron IPC 5 函数在 ./domains/settings 平台门面，
 * 不在本门面聚合范围）。按 VITE_MOCK 切换：true → core mock（不走 transport）；
 * false → core transport + ws-client。两套实现签名一致（core domains 与 mock/index
 * 同接口，门面三元要求两侧同构）。
 *
 * 三类契约（见 contract.md）：
 * - 请求-响应：session 列表、chat.getHistory、config.listProviders、config.scanSkills / scanAgents
 * - 订阅-推送：model.onModels、config.on[Providers|Skills|Agents|Defaults]、extension.onExtensions、plugin.onPlugins、chat.streamSubscribe
 * - 动作-ack：chat.send、model.switchModel、config.set / delete 系列、extension.toggle
 */
import * as realSession from '@taiji/core/transport/api/domains/session'
import * as realChat from '@taiji/core/transport/api/domains/chat'
import * as realConfig from '@taiji/core/transport/api/domains/config'
import * as realModel from '@taiji/core/transport/api/domains/model'
import * as realExtension from '@taiji/core/transport/api/domains/extension'
import * as realPlugin from '@taiji/core/transport/api/domains/plugin'
import * as realSettings from '@taiji/core/transport/api/domains/settings'
import * as realGit from '@taiji/core/transport/api/domains/git'
import * as realFile from '@taiji/core/transport/api/domains/file'
import * as realComposer from '@taiji/core/transport/api/domains/composer'
import * as realWorkspace from '@taiji/core/transport/api/domains/workspace'
import * as realQuota from '@taiji/core/transport/api/domains/quota'
import * as realPreset from '@taiji/core/transport/api/domains/preset'
import * as realProject from '@taiji/core/transport/api/domains/project'
import * as realBtw from '@taiji/core/transport/api/domains/btw'

import * as realUsage from '@taiji/core/transport/api/domains/usage'

import * as realTts from '@taiji/core/transport/api/domains/tts'
import * as realSubagent from '@taiji/core/transport/api/domains/subagent'

import * as mockApi from '@taiji/core/transport/mock'

const isMock = import.meta.env.VITE_MOCK === 'true'

// [tc-transport-consolidation] core mock 不读 import.meta.env——VITE_E2E 构建期值在此注入。
// isMock 构建期常量分支包裹：生产构建下整句随死分支 DCE，mock 模块链整体摇除（A7 探针门）。
if (isMock) {
  mockApi.setMockE2E(import.meta.env.VITE_E2E === 'true')
}

export const session = isMock ? mockApi.session : realSession
export const chat = isMock ? mockApi.chat : realChat
export const config = isMock ? mockApi.config : realConfig
export const model = isMock ? mockApi.model : realModel
export const extension = isMock ? mockApi.extension : realExtension
export const plugin = isMock ? mockApi.plugin : realPlugin
export const settings = isMock ? mockApi.settings : realSettings
export const git = isMock ? mockApi.git : realGit
export const file = isMock ? mockApi.file : realFile

// composer：`#` 文件候选已接 real domain（file.search）；`@` 候选 real 返回空（已废弃）。
// mock 模式仍走 mockApi.composer（fixture 演示）。
export const composer = isMock ? mockApi.composer : realComposer
export const workspace = isMock ? mockApi.workspace : realWorkspace
export const quota = isMock ? mockApi.quota : realQuota
export const project = isMock ? mockApi.project : realProject
// preset：pi 启动预设域（pi-launch-presets wave1）。mock 层走 mockApi.preset 占位（空列表 + 默认 id），
// 真实进程层走真实 RPC（preset.list/getDefault/setDefault）。
export const preset = isMock ? mockApi.preset : realPreset
// btw：旁路提问 3 控制帧（btw-question D6，M2-a 残留接线点①——主 agent 授权 M3-a 补线）。
// mock 层走 mockApi.btw（in-memory 线注册表，G4 类型锚定签名全等）；真实进程层走 core
// transport 域（运行时 handler 注册归 M2-b，接线前真实 RPC 不可达）。
export const btw = isMock ? mockApi.btw : realBtw

// usage（Settings · 用量统计页）：mock 层走 mockApi.usage（账本分析 fixture），真实进程层走账本聚合。
// [C3] settings 域 transport 收编后由 SettingsTransport seam 的 getUsageAnalysis 消费。
export const usage = isMock ? mockApi.usage : realUsage

// tts：语音合成朗读域（ai-voice-tts，M0）。mock 层走 mockApi.tts（内存态配置 + 静态演示
// 派生视图，G4 类型锚定签名全等）；真实进程层走 core transport 域（runtime 接线归 u3b）。
export const tts = isMock ? mockApi.tts : realTts
// subagent 域（subagent-model-switch §7.1 入口层）：setModel（chat 域 / run 级全切共用）。
export const subagent = isMock ? mockApi.subagent : realSubagent
// wool 域（wool-provider D6）：羊毛 provider 宿主编排随插件化迁移整体退役（provider-plugin-access
// D6/U7）——管理动作在插件进程内执行，宿主通道 = providers.write/delete/credential（插件 RPC
// 线协议，不经 renderer 门面）。本门面不再导出 wool 域。

// search（⌘K 全局搜索）编排归 useSearchModalDeps（packages/renderer/src/composables/features/search/useSearchModalDeps.ts，D-026，#5）：
// 该处判 VITE_MOCK 决定 mock 层走 mockApi.search fixture / 真实进程层走真实 3 源聚合（命令/file/session domain）。
// 本门面不再导出 search（renderer 版 useSearch.ts 已随域迁移删除，2026-09-11）。
// ModelInfo re-export 已删（消费方全部 import @taiji/shared，fallow unused_types 零消费方）。

// [W4] SystemSettings 类型已迁 @taiji/core；此处保留 re-export 路径兼容（消费方主要已改 import core）。
export type { SystemSettings } from '@taiji/core'
// D-028：SearchItem SSOT 归 lib/search-types，门面 re-export 改指领域层（非 mock）
export type { SearchItem } from '@taiji/core'
