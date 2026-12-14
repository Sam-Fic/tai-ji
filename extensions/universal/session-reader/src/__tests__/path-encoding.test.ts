// path-encoding.test.ts —— session-reader C06+G2 簇合并产物（round5-G + integration-merge G2 barrel 族）。
// 共同被测业务模块：`core:@zhushanwen/subagent-core`（barrel 真载 + vitest alias 深路径，三源共享同一张 barrel 模块图）。
// mock 相容：全簇零 vi.mock。顶层正文按来源包 describe 纯前缀分节，it 层名零改动。
//
// 来源：
//   - src/__tests__/cross-package-subagent-core.test.ts（2 用例，skip 0）
//   - src/__tests__/rebuild-manifest-dual-write.test.ts（2 用例，skip 0）
//   - src/__tests__/entry-anchor.test.ts（36 用例，skip 0）【G2 并入】
//   - src/__tests__/workflow.test.ts（20 用例，skip 0）【G2 并入】
//
// G2 约束：vitest.config.ts 的 subagent-core 深路径 alias 必须保留（本文件消费，config 注释已载明）。

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { handleSessionRead } from '../tool-handler.js'
// barrel 符号走包根；ManifestStore / ModelRegistryLike / path-encoding 函数未进 barrel
// （D3 判定不进），按 subagent-workflow 测试同款包名 .ts 深路径消费，vitest alias 解析。
import { ModelConfigService, SubagentRecordStore, SUBAGENT_RECORD_CUSTOM_TYPE, SUBAGENT_RECORD_ENTRY_VERSION, SubagentService, type SubagentRecordView } from '@zhushanwen/subagent-core'
import { ManifestStore } from '@zhushanwen/subagent-core/execution/persistence/manifest-store.ts'
import { type ModelRegistryLike } from '@zhushanwen/subagent-core/execution/assembly/model-resolver.ts'
import { getSubagentRecordsDir, getSubagentSessionDir } from '@zhushanwen/subagent-core/execution/assembly/path-encoding.ts'
// barrel 外符号按包名 .ts 深路径消费（vitest alias 重写，同 cross-package 先例）
import { createSubagentSession } from '@zhushanwen/subagent-core/execution/persistence/execution-record.ts'
import { listRecordManifests, type RecordManifest } from '../discovery/subagents.js'
import { findZcodeEntryAnchor, type ZcodeAnchor } from '../discovery/entry-anchor.js'
import { readZcodeManifest, listZcodeManifests } from '../discovery/zcode-manifest.js'
import { WORKFLOW_RECORD_CUSTOM_TYPE, WORKFLOW_RECORD_ENTRY_VERSION } from '@zhushanwen/subagent-core'
import { parseRunSnapshot, renderWorkflowOverview } from '../core/workflow.js'
import { extractRecordStreamSessionFiles, readRunSnapshot, resolveWorkflows, RUN_RECORD_STREAM_SUFFIX } from '../discovery/workflows.js'


// ======== 来源：cross-package-subagent-core.test.ts ========
describe("cross-package-subagent-core", () => {
  /**
 * W4 跨包集成测试（[collect 退役] 改造保留：原「E1 落标出口产出 manifest」驱动侧
 * 随 sync 批机制删除，现行真实派生视图出口 = store 重建通道 rebuildIndexes——manifest
 * 是可丢缓存，boot 全量路径按磁盘子文件锚幂等补缺）。「subagent-core 真实 tmpdir
 * 产出磁盘状态 → session-reader result action sa- id 反查，不 mock manifest 写入」
 * 的跨包契约保持不变。
 *
 * 与 result.test.ts 的分工：result.test.ts 的 fixture **手工预写** manifest；本文件
 * manifest 内容必须来自派生视图代码路径——subagent-core 侧真实驱动（真实 SubagentRecordStore
 * 落盘 register/轮终 entry → initSession 内 orphan 覆写真实跑 → rebuildIndexes
 * derivedManifestRecord 派生视图真写 records/<sa-id>.json），session-reader 侧零 mock
 * 读同一 tmpdir 断言反查闭环。
 *
 * 构造形态取自 subagent-core sync-collect-recovery.test.ts 的 kill -9 同构主用例
 * （形态同构是 v1 教训「种子绕过真实链路 = 假绿」的执行）：子 session 文件在其
 * 基础上补 message entries（result action 的正文提取源）。
 *
 * mock 面最小：仅构造 SubagentService 所需的最小 pi 形状（appendEntry 真写主文件，
 * 其余 no-op stub）——零 vi.mock、notifier/store/config 全真实实现，agentDir 全部
 * mkdtemp(tmpdir) 自建自删（红线：零真实数据目录触碰）。
 */

  /** 剥身份 env（subagent-core 测试纪律同款）：身份 env 会让 service 误判自己是
 *  子进程跳过恢复扫描。 */
  const ENV_KEYS_TO_STRIP = [
    'PI_SUBAGENT_ROOT_SESSION_ID',
    'PI_SUBAGENT_SELF_RECORD_ID',
    'PI_SUBAGENT_DEPTH',
    'PI_SUBAGENT_ROOT_CWD',
    'PI_SUBAGENT_FORK_DEPTH',
  ] as const

  const ROOT_SESSION = 'root-cross-pkg'

  /** 驱动 SubagentService 的最小 pi 形状：appendEntry 真写主 session JSONL（pi 落盘
 *  形态同构），其余面 no-op（本链路 E1 全终态直达补发，settled 重扫不注册）。 */
  function makeWritingPi(mainFile: string) {
    return {
      appendEntry(customType: string, data: unknown): void {
        fs.appendFileSync(
          mainFile,
          `${JSON.stringify({
          type: 'custom',
          id: `seed-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          parentId: null,
          timestamp: new Date().toISOString(),
          customType,
          data,
        })}\n`,
        'utf-8',
      )
    },
    events: { emit(): void {} },
    sendMessage(): void {},
    on(): void {},
  }
}

/** 种子成员 record（真实 SubagentRecordStore.reportSubagentRecord 入参——序列化/落盘/扫描
 *  三层真实；字段形状同 subagent-core sync-collect-recovery.test.ts memberRecord）。 */
function memberRecord(overrides: Partial<SubagentRecordView> & { id: string }): SubagentRecordView {
  return {
    agent: '/agents/worker.md',
    task: 'cross-package task',
    slug: 'cross',
    status: 'running',
    mode: 'background',
    startedAt: 1000,
    rootSessionId: ROOT_SESSION,
    parentRecordId: undefined,
    depth: 0,
    endedAt: undefined,
    turns: 0,
    totalTokens: 0,
    model: 'prov/m1',
    thinkingLevel: undefined,
    eventLog: [],
    displayItems: [],
    result: undefined,
    error: undefined,
    sessionFile: undefined,
    ...overrides,
  }
}

interface MemberSeed {
  id: string
  /** 子 session 最终 assistant 正文（跨 message 以 "\n\n" join 后的整体——record.result
   *  与 result action 提取的同源基线，逐字节一致断言锚点）。 */
  resultText: string
  /** 子文件 assistant message 正文分段（跨 message join "\n\n"）。 */
  assistantParts: string[]
  model: string
}

describe('跨包集成：subagent-core 重建 manifest → session-reader result 反查（W4）', () => {
  let dataDir: string
  let agentDir: string
  let mainFile: string
  let services: SubagentService[]

  beforeEach(() => {
    for (const k of ENV_KEYS_TO_STRIP) delete process.env[k]
    // 生产拓扑复刻（[session-store-layout-inversion 域 9]）：agentDir = <dataDir>/agent
    //（session-reader 的 agentDir 语义），subagent-core 写侧经新公式落存储树
    // <dataDir>/ext-sessions/<rootSid>/subagents/——listRecordManifests 双根扫描的新根
    //（dirname(agentDir)/ext-sessions）与写侧落点相遇
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cross-pkg-subagent-core-'))
    agentDir = path.join(dataDir, 'agent')
    fs.mkdirSync(agentDir, { recursive: true })
    fs.mkdirSync(getSubagentSessionDir(ROOT_SESSION, dataDir), { recursive: true })
    // 恢复 service 的内部 store 经 getSubagentRecordsDir(resolveStoreRootSessionId())
    //（env dataDir 兜底）解析——钉 env 把写删目标收进本 mkdtemp 树（自建自删红线，
    // subagent-core 同族测试先例 subagent-service-model-switch.test.ts）
    process.env['TAIJI_AGENT_DATA_DIR'] = dataDir
    mainFile = path.join(agentDir, 'main-session.jsonl')
    services = []
  })

  afterEach(() => {
    for (const s of services) s.dispose()
    delete process.env['TAIJI_AGENT_DATA_DIR']
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  /** 真实 SubagentRecordStore（写文件 pi：种子经真实 register 通路 + v2 条目构造器
   *  （toRegisteredEntryData，[v1 兼容层删除] v1 快照写点 toSubagentRecordEntry 已删）
   *  落主文件）。[u-subagent dir 晚绑定] store/manifest 构造 = 目录取值函数。 */
  function makeSeedStore(): SubagentRecordStore {
    return new SubagentRecordStore(
      () => getSubagentSessionDir(ROOT_SESSION, dataDir),
      new ManifestStore(() => getSubagentRecordsDir(ROOT_SESSION, dataDir)),
      makeWritingPi(mainFile),
    )
  }

  /** 恢复侧真实 SubagentService：initSession 内 orphan 覆写真实跑（覆写 entry 落盘
   *  保留批标记/result），返回 service 供显式驱动 E1。 */
  function makeRecoveryService(): SubagentService {
    const modelService = new ModelConfigService({ agentDir, cwd: agentDir })
    const modelRegistry: ModelRegistryLike = {
      getAvailable: () => [],
      find: () => undefined,
      hasConfiguredAuth: () => false,
    }
    modelService.initModel({
      sessionId: ROOT_SESSION,
      ctxModel: { id: 'm', name: 'M', provider: 'p', reasoning: false },
      modelRegistry,
    })
    const service = new SubagentService({ cwd: agentDir, modelService })
    service.initSession({ pi: makeWritingPi(mainFile), sessionId: ROOT_SESSION, mainSessionFile: mainFile })
    services.push(service)
    return service
  }

  /** 子 session 文件：header + user 任务 + assistant 正文（message entries 是
   *  result action 的提取源）+ identity/record entry（orphan 覆写重建的数据锚，
   *  形态同 subagent-core W1 用例）——**不写**三 sidecar，保证恢复走
   *  finalizeOrphanRecord 真实路径。 */
  function writeChildSessionFile(m: MemberSeed): string {
    const childFile = path.join(getSubagentSessionDir(ROOT_SESSION, dataDir), `${m.id}.jsonl`)
    const ts = new Date(1000).toISOString()
    const lines: string[] = [
      JSON.stringify({ type: 'session', version: 3, id: `sess-${m.id}`, timestamp: ts, cwd: agentDir }),
      JSON.stringify({
        type: 'message', id: `${m.id}-u1`, parentId: `sess-${m.id}`, timestamp: ts,
        message: { role: 'user', content: [{ type: 'text', text: 'do the cross-package task' }] },
      }),
    ]
    m.assistantParts.forEach((text, i) => {
      lines.push(
        JSON.stringify({
          type: 'message', id: `${m.id}-a${i + 1}`, parentId: `${m.id}-u1`, timestamp: ts,
          message: {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: 'internal reasoning must be excluded' },
              { type: 'text', text },
            ],
          },
        }),
      )
    })
    lines.push(
      JSON.stringify({
        type: 'custom', id: `cid-${m.id}-1`, parentId: null, timestamp: ts,
        customType: 'subagent-identity',
        data: { id: m.id, agent: '/agents/worker.md', mode: 'background', task: 'cross-package task', startedAt: 1000, rootSessionId: ROOT_SESSION, depth: 0 },
      }),
      JSON.stringify({
        // 登记 §3.3：主/子文件条目范围 = v2 注册条（身份域；运行态事实源在 record 事件文件）。
        type: 'custom', id: `cid-${m.id}-2`, parentId: `cid-${m.id}-1`, timestamp: ts,
        customType: 'subagent-record',
        data: {
          v: 2, kind: 'registered', id: m.id, agent: '/agents/worker.md', task: 'cross-package task',
          slug: 'cross', origin: 'tool', rootSessionId: ROOT_SESSION, depth: 0, startedAt: 1000,
        },
      }),
    )
    fs.writeFileSync(childFile, lines.join('\n') + '\n', 'utf-8')
    return childFile
  }

  /** 种「崩溃前主文件末条序列」：register（running+sync）→ 轮终（idle + result
   *  全文 + sessionFile）——[U4/D4] 翻边后成功成员崩溃时的真实末条形态（U5 前的
   *  running+resumable 桥接形态已随字段退役消亡）。 */
  function seedRoundTerminalEntries(m: MemberSeed, childFile: string): void {
    // 登记 §3.3：v1 快照写点已删——经写入型 pi 落 v2 条目族（注册 + 终态）。
    const pi = makeWritingPi(mainFile)
    const seed = (record: SubagentRecordView): void => {
      for (const entry of v2Entries(record)) pi.appendEntry(SUBAGENT_RECORD_CUSTOM_TYPE, entry)
    }
    seed(memberRecord({ id: m.id, sessionFile: childFile, model: m.model }))
    seed(memberRecord({ id: m.id, sessionFile: childFile, model: m.model, status: 'idle', result: m.resultText }))
  }

  /** record → v2 条目族（注册恒在场；非 running 再补终态条）。 */
  function v2Entries(record: SubagentRecordView): Array<Record<string, unknown>> {
    const registered = {
      v: 2, kind: 'registered', id: record.id, agent: record.agent, task: record.task, slug: record.slug,
      origin: record.origin ?? 'tool', rootSessionId: record.rootSessionId, depth: record.depth,
      startedAt: record.startedAt,
    }
    if (record.status === 'running') return [registered]
    return [registered, {
      v: 2, kind: 'settled', id: record.id, status: 'idle',
      stopReason: record.stopReason ?? 'end_turn', endedAt: record.endedAt ?? record.startedAt,
      turns: record.turns, totalTokens: record.totalTokens, model: record.model,
      thinkingLevel: record.thinkingLevel,
      ...(record.sessionFile !== undefined ? { sessionFile: record.sessionFile } : {}),
      ...(record.result !== undefined ? { result: record.result } : {}),
    }]
  }

  /** 全链路驱动：种子 → 恢复 service（orphan 覆写）→ rebuildIndexes（现行 boot
   *  全量重建通道——derivedManifestRecord 派生视图真写 manifest）。返回子 session 文件
   *  路径表。[collect 退役] 原 E1 落标出口（recoverSyncCollectBatch →
   *  appendBatchFinalizedEntry）随 sync 批机制删除。 */
  async function driveManifestRebuild(members: MemberSeed[]): Promise<Map<string, string>> {
    const childFiles = new Map<string, string>()
    for (const m of members) {
      const childFile = writeChildSessionFile(m)
      childFiles.set(m.id, childFile)
      seedRoundTerminalEntries(m, childFile)
    }
    const service = makeRecoveryService()
    service.rebuildIndexes()
    // derivedManifestRecord 派生视图为同步落盘——全成员 manifest 即刻可见（W3 派生视图
    // 代码路径的产物，非手工预写）。
    for (const m of members) {
      expect(
        fs.existsSync(path.join(getSubagentRecordsDir(ROOT_SESSION, dataDir), `${m.id}.json`)),
        `manifest of ${m.id}`,
      ).toBe(true)
    }
    return childFiles
  }

  it('1. 单 sa- id：E1 落标 manifest 真实产出 → result 反查命中，正文与 record.result 逐字节一致', async () => {
    const resultText = 'part one\n\npart two'
    const m: MemberSeed = {
      id: 'sa-cross-1',
      resultText,
      assistantParts: ['part one', 'part two'],
      model: 'prov/round-m',
    }
    const childFiles = await driveManifestRebuild([m])

    // manifest 内容断言（rebuildIndexes → derivedManifestRecord 派生视图路径的产物，
    // 非手工预写）：sessionFile 来自 W1 派生视图扩展。[U2/U3 两态桥接] 恢复链覆写后成员
    // 处于 idle（重建单规则）、无旧终态遗留位 → legacy status 如实派生 "running"
    //（legacyManifestStatusFields 单点派生，session-reader 视角的活跃成员）。
    const manifest = JSON.parse(
      fs.readFileSync(path.join(getSubagentRecordsDir(ROOT_SESSION, dataDir), 'sa-cross-1.json'), 'utf-8'),
    ) as Record<string, unknown>
    expect(manifest).toMatchObject({
      id: 'sa-cross-1',
      rootSessionId: ROOT_SESSION,
      agentName: '/agents/worker.md',
      status: 'running',
      sessionFile: childFiles.get('sa-cross-1'),
    })

    // session-reader 侧：sa- id 反查（v1 此处报「无匹配 record」——manifest 惰性不落盘）
    const r = await handleSessionRead({ action: 'result', session: 'sa-cross-1' }, { agentDir })
    // 同源语义：跨 assistant message "\n\n" join、thinking 块排除——与 record.result 逐字节一致
    expect(r.content[0]?.text).toBe(resultText)
    const d = r.details as {
      session: string
      sessionId: string
      sessionFile: string
      totalChars: number
      truncated: boolean
    }
    expect(d.session).toBe('sa-cross-1')
    expect(d.sessionId).toBe('sess-sa-cross-1') // header 真实 id，非 sa- 占位
    expect(d.sessionFile).toBe(childFiles.get('sa-cross-1'))
    expect(d.totalChars).toBe(resultText.length)
    expect(d.truncated).toBe(false)
  })

  it('2. 双成员批（逗号串批量）：全部 sa- id 反查命中，头行/分隔/顺序与正文一致', async () => {
    const members: MemberSeed[] = [
      { id: 'sa-cross-a', resultText: 'alpha final answer', assistantParts: ['alpha final answer'], model: 'prov/ma' },
      { id: 'sa-cross-b', resultText: 'beta final answer', assistantParts: ['beta final answer'], model: 'prov/mb' },
    ]
    await driveManifestRebuild(members)

    const r = await handleSessionRead({ action: 'result', session: 'sa-cross-a,sa-cross-b' }, { agentDir })
    const text = r.content[0]?.text ?? ''
    expect(text).toContain('[1/2] sa-cross-a')
    expect(text).toContain('[2/2] sa-cross-b')
    expect(text.indexOf('[1/2]')).toBeLessThan(text.indexOf('[2/2]'))
    expect(text).toContain('\n\n---\n\n')
    // 每成员正文与 record.result 一致（批量形态下同样逐字节）
    expect(text).toContain('alpha final answer')
    expect(text).toContain('beta final answer')
    const d = r.details as { count: number; items: Array<{ session: string; text: string; truncated: boolean }> }
    expect(d.count).toBe(2)
    expect(d.items.map((i) => i.session)).toEqual(['sa-cross-a', 'sa-cross-b'])
    expect(d.items[0]?.text).toBe('alpha final answer')
    expect(d.items[1]?.text).toBe('beta final answer')
    expect(d.items.every((i) => !i.truncated)).toBe(true)
  })
})
});

// ======== 来源：rebuild-manifest-dual-write.test.ts ========
describe("rebuild-manifest-dual-write", () => {
  const ROOT_SESSION = 'root-dual-write'

  /** session-reader identity 派生视图（manifestIdentityData）消费的字段集——重建窗口
 *  前后必须逐字段一致（降级 = 任一字段缺失/漂移）。 */
  function identityView(m: RecordManifest) {
    return {
      id: m.id,
      rootSessionId: m.rootSessionId,
      agentName: m.agentName,
      task: m.task,
      slug: m.slug,
      model: m.model,
      status: m.status,
      sessionFile: m.sessionFile,
      parentRecordId: m.parentRecordId,
    }
  }

  describe('跨包集成：subagent-core rebuildIndexes 重建 manifest → session-reader 投影不降级', () => {
    let dataDir: string
    let agentDir: string
    let sessionsDir: string
    let recordsDir: string
    let childFile: string

    beforeEach(() => {
      // 生产拓扑复刻（[session-store-layout-inversion 域 9]）：agentDir = <dataDir>/agent
      //（session-reader 的 agentDir 语义），subagent-core 写侧经新公式落存储树
      // <dataDir>/ext-sessions/<rootSid>/subagents/——listRecordManifests 双根扫描的新根
      //（dirname(agentDir)/ext-sessions）与写侧落点相遇
      dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-rebuild-dualwrite-'))
      agentDir = path.join(dataDir, 'agent')
      sessionsDir = getSubagentSessionDir(ROOT_SESSION, dataDir)
      recordsDir = getSubagentRecordsDir(ROOT_SESSION, dataDir)
      fs.mkdirSync(sessionsDir, { recursive: true })
      fs.mkdirSync(recordsDir, { recursive: true })

      // 子 session 文件：session header + model_change（light 重建的 model 源——
      // identity 前途经 entry best-effort 提取）+ identity entry（session-reader
      // 步骤 2 首行 header 探测 + manifest 主路径的数据锚）
      childFile = path.join(sessionsDir, '20260912T000000_sa-dw.jsonl')
      const ts = new Date(1000).toISOString()
      fs.writeFileSync(
        childFile,
        [
          JSON.stringify({ type: 'session', version: 3, id: 'sess-sa-dw', timestamp: ts, cwd: agentDir }),
          JSON.stringify({ type: 'model_change', id: 'mc-1', parentId: null, timestamp: ts, provider: 'prov', modelId: 'm1' }),
          JSON.stringify({
            type: 'custom',
            id: 'id-1',
            parentId: null,
            timestamp: ts,
            customType: 'subagent-identity',
            data: {
              id: 'sa-dw',
              agent: 'worker',
              mode: 'background',
              task: 'dual write task',
              slug: 'dual',
              startedAt: 1000,
              rootSessionId: ROOT_SESSION,
              parentRecordId: 'sa-parent',
              depth: 1,
            },
          }),
        ].join('\n') + '\n',
        'utf-8',
      )
    })

    afterEach(() => {
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    })

    it('S5③: manifest 删除 → rebuildIndexes 重建 → identity 派生视图字段集前后一致（双写字段在场）', async () => {
      // ── 初始 manifest：subagent-core 终态写侧（markFinalized）真实产出 ──
      const record = createSubagentSession('sa-dw', {
        agent: 'worker',
        model: 'prov/m1',
        mode: 'background',
        task: 'dual write task',
        slug: 'dual',
        startedAt: 1000,
        rootSessionId: ROOT_SESSION,
        parentRecordId: 'sa-parent',
        depth: 1,
        chatMode: false,
        controller: new AbortController(),
      })
      Object.assign(record, {
        sessionFile: childFile,
        status: 'closed' as const,
        closedReason: 'gc' as const,
        endedAt: 2000,
      })
      // [u-subagent dir 晚绑定] SubagentRecordStore 构造 = 目录取值函数（非目录字符串）
      const writer = new SubagentRecordStore(() => sessionsDir, undefined, undefined, () => recordsDir)
      expect(writer.markFinalized(record, 'gc')).toBe(true)
      writer.dispose()

      const before = (await listRecordManifests(agentDir)).find((m) => m.id === 'sa-dw')
      expect(before).toBeDefined()
      const viewBefore = identityView(before!)

      // 双写过渡字段在写侧就位（本包不消费，但前向兼容锚要求其在场）。
      // [U2 两态] executionStatus 是内部权威词汇（running|idle 两态，终态概念删除）
      // → 终态化后恒 'idle'；status 旧三态是 session-reader 直读派生视图（永久保留）→ 'closed'。
      const rawBefore = JSON.parse(fs.readFileSync(path.join(recordsDir, 'sa-dw.json'), 'utf-8')) as Record<string, unknown>
      expect(rawBefore.executionStatus).toBe('idle')
      expect(rawBefore.status).toBe('closed')

      // ── S5 场景：人为删除全部 manifest（缓存可丢）→ 全量重建 ──
      for (const f of fs.readdirSync(recordsDir)) fs.rmSync(path.join(recordsDir, f))
      expect((await listRecordManifests(agentDir)).filter((m) => m.id === 'sa-dw')).toHaveLength(0)

      const rebuilder = new SubagentRecordStore(() => sessionsDir, undefined, undefined, () => recordsDir)
      expect(rebuilder.rebuildIndexes()).toBe(1)
      rebuilder.dispose()

      // ── session-reader 视角：重建后 identity 派生视图不降级 ──
      const after = (await listRecordManifests(agentDir)).find((m) => m.id === 'sa-dw')
      expect(after).toBeDefined()
      // 字段集保真（身份/富字段逐字段一致）；仅 legacy status 按 ③ 后重建语义如实
      // 派生 running（终态权威 = 事件流 record-settled 帧，磁盘重建无 closedReason 载体）。
      expect(identityView(after!)).toEqual({ ...viewBefore, status: 'running' })

      const rawAfter = JSON.parse(fs.readFileSync(path.join(recordsDir, 'sa-dw.json'), 'utf-8')) as Record<string, unknown>
      expect(rawAfter.status).toBe('running')
      expect(rawAfter.executionStatus).toBe('idle')
      // closedReason 无重建载体（`.state` 退场）→ 如实缺席。
      expect(rawAfter.closedReason).toBeUndefined()
    })

    it('惰性通道：查询结果（collectRecords）补建的 manifest 同样可被本包读取派生视图', async () => {
      // 不经终态写侧（无 manifest 初始形态）：磁盘 record 只有 identity + 无 sidecar
      // → 查询触发惰性补建。
      const store = new SubagentRecordStore(() => sessionsDir, undefined, undefined, () => recordsDir)
      expect(store.collectRecords(10).map((r) => r.id)).toContain('sa-dw')
      store.dispose()

      const manifests = await listRecordManifests(agentDir)
      const found = manifests.find((m) => m.id === 'sa-dw')
      expect(found).toBeDefined()
      expect(found!.status).toBe('running')
      expect(found!.task).toBe('dual write task')
      expect(found!.agentName).toBe('worker')
      expect(found!.sessionFile).toBe(childFile)
      expect(found!.parentRecordId).toBe('sa-parent')
      // 双写过渡字段（[U3 重建单规则] 无 sidecar 重建一律 idle：executionStatus 如实
      // 派生两态词汇；legacy status 经桥接判据派生——无 closedReason 遗留位的 idle
      // 派生 "running"（session-reader 视角的活跃成员，§3.2.8 下行映射）。
      const raw = JSON.parse(fs.readFileSync(path.join(recordsDir, 'sa-dw.json'), 'utf-8')) as Record<string, unknown>
      expect(raw.executionStatus).toBe('idle')
      expect(raw.status).toBe('running')
    })
  })
});

// ======== 来源：entry-anchor.test.ts（G2 并入）========
// ======== 来源：entry-anchor.test.ts ========
describe("entry-anchor", () => {
  // ============================================================
  // 变体 E（设计 §4 场景 1a）：manifest 缺席时 entry 兜底定位（F16 每轮覆写 → 取文件
  // 顺序末条，collectLastRecordEntries 同构）。
  //
  // 单元边界：本文件只测「定位」（sa-id → sessionRef 锚）；「读到 sess-B 行集内容」的
  // 库读取断言属 U9 集成测试（场景 1a 变体 E 全量断言），此处不引入 sqlite 依赖。
  // sess-A / sess-B 本身即两个可区分的锚值——取首条或合并的实现会直接失败。
  // ============================================================

  const DB_PATH = '/data/agent/engines/zcode/session-db/db.sqlite'

  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'entry-anchor-test-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  /** subagent-record custom entry 行（顶层 id = entry id；data.id = record id 即 sa-id）。 */
  function recordLine(
    entryId: string,
    saId: string,
    sessionRef: Record<string, string>,
    v = 2,
  ): string {
    // 登记 §3.3：v1 全量快照形态已删——锚源 = v2 终态条（settled 携带 engine/engineHandle）。
    return JSON.stringify({
      type: 'custom',
      customType: 'subagent-record',
      id: entryId,
      parentId: null,
      data: {
        v,
        kind: 'settled',
        id: saId,
        status: 'idle',
        stopReason: 'completed',
        endedAt: 2,
        turns: 1,
        totalTokens: 1,
        engine: 'zcode',
        engineHandle: { sessionRef, poolKey: 'shared' },
      },
    })
  }

  /** pi 形态 message 行（真实感填充）。 */
  function messageLine(entryId: string, text: string): string {
    return JSON.stringify({
      type: 'message',
      id: entryId,
      parentId: null,
      message: { role: 'user', content: text },
    })
  }

  /**
 * v2 终态条行（W1 D1：`{v:2, kind:"settled", id, engine?, engineHandle?, ...}`——
 * 载荷形态对齐 subagent-core SubagentRecordSettledEntryData，锚取 engineHandle.sessionRef）。
 */
  function v2SettledLine(
    entryId: string,
    saId: string,
    opts: {
      sessionRef?: Record<string, string>
      engine?: string
    } = {},
  ): string {
    const data: Record<string, unknown> = {
      v: 2,
      kind: 'settled',
      id: saId,
      status: 'idle',
      stopReason: 'end_turn',
      endedAt: 123,
      turns: 1,
      totalTokens: 10,
      model: undefined,
      thinkingLevel: undefined,
    }
    if (opts.engine !== undefined) data.engine = opts.engine
    if (opts.sessionRef !== undefined) {
      data.engineHandle = { sessionRef: opts.sessionRef, poolKey: 'shared' }
    }
    return JSON.stringify({
      type: 'custom',
      customType: 'subagent-record',
      id: entryId,
      parentId: null,
      data,
    })
  }

  /**
 * v2 注册条行（`{v:2, kind:"registered", id, agent, task, ...}`——身份域字段，不携带
 * engineHandle；设计 D1 裁决「sessionRef 双键取自终态条」，注册条目不是锚源）。
 */
  function v2RegisteredLine(entryId: string, saId: string): string {
    return JSON.stringify({
      type: 'custom',
      customType: 'subagent-record',
      id: entryId,
      parentId: null,
      data: {
        v: 2,
        kind: 'registered',
        id: saId,
        agent: 'dev',
        task: 't',
        slug: 's',
        origin: 'tool',
        rootSessionId: 'root-1',
        depth: 0,
        startedAt: 1,
      },
    })
  }

  /** 缺 dbPath 的 sessionRef（pi record 形态：只有 sessionId 单键）。 */
  const REF_NO_DBPATH = { sessionId: 'sess-pi-x' }

  /** 缺 sessionId 的 sessionRef（半键）。 */
  const REF_NO_SESSION_ID = { dbPath: DB_PATH }

  function writeMainSession(name: string, lines: string[]): string {
    mkdirSync(dir, { recursive: true })
    const file = join(dir, name)
    writeFileSync(file, lines.join('\n') + '\n', 'utf8')
    return file
  }

  describe('变体 E：同 sa-id 多条 entry 取文件顺序末条（F16 覆写）', () => {
    it('首条 sess-A / 末条 sess-B → 命中 sess-B 且 ≠ sess-A（取首条/合并必失败）', async () => {
      const file = writeMainSession('main.jsonl', [
        JSON.stringify({ type: 'session', id: 'main-1', cwd: '/tmp/proj' }),
        messageLine('m1', 'dispatch subagent'),
        recordLine('e1', 'sa-1', { sessionId: 'sess-A', dbPath: DB_PATH }),
        messageLine('m2', 'round 1 done'),
        recordLine('e2', 'sa-1', { sessionId: 'sess-B', dbPath: DB_PATH }),
      ])

      const anchor = await findZcodeEntryAnchor([file], 'sa-1')

      // 非平凡断言：两个不同锚值使「末条 vs 首条」结果可区分
      expect(anchor).toBeDefined()
      expect(anchor?.sessionId).toBe('sess-B')
      expect(anchor?.sessionId).not.toBe('sess-A')
      expect(anchor?.dbPath).toBe(DB_PATH)
    })

    it('多条不同 sa-id 交错：只命中目标 id 的末条，不串锚', async () => {
      const file = writeMainSession('main.jsonl', [
        JSON.stringify({ type: 'session', id: 'main-1' }),
        recordLine('e1', 'sa-1', { sessionId: 'sa1-r1', dbPath: DB_PATH }),
        recordLine('e2', 'sa-2', { sessionId: 'sa2-r1', dbPath: DB_PATH }),
        recordLine('e3', 'sa-1', { sessionId: 'sa1-r2', dbPath: DB_PATH }),
        recordLine('e4', 'sa-2', { sessionId: 'sa2-r2', dbPath: DB_PATH }),
        recordLine('e5', 'sa-1', { sessionId: 'sa1-r3', dbPath: DB_PATH }),
      ])

      expect((await findZcodeEntryAnchor([file], 'sa-1'))?.sessionId).toBe('sa1-r3')
      expect((await findZcodeEntryAnchor([file], 'sa-2'))?.sessionId).toBe('sa2-r2')
    })
  })

  describe('行级容错（best-effort，不因一行坏 JSON 失败整文件）', () => {
    it('坏行穿插 + 末行半行：正常命中末条完整条目', async () => {
      const file = writeMainSession('main.jsonl', [
        JSON.stringify({ type: 'session', id: 'main-1' }),
        'not-json-at-all{{{',
        recordLine('e1', 'sa-1', { sessionId: 'sess-A', dbPath: DB_PATH }),
        '{"type":"custom","customType":"subagent-record","data":{"broken"',
      ])

      const anchor = await findZcodeEntryAnchor([file], 'sa-1')
      expect(anchor?.sessionId).toBe('sess-A')
    })
  })

  describe('形状校验窄而严：缺键条目不算命中，继续找更早条目', () => {
    it('末条 sessionRef 缺 dbPath → 命中更早的完整条目', async () => {
      const file = writeMainSession('main.jsonl', [
        JSON.stringify({ type: 'session', id: 'main-1' }),
        recordLine('e1', 'sa-1', { sessionId: 'sess-EARLY', dbPath: DB_PATH }),
        recordLine('e2', 'sa-1', REF_NO_DBPATH),
      ])

      const anchor = await findZcodeEntryAnchor([file], 'sa-1')
      expect(anchor?.sessionId).toBe('sess-EARLY')
    })

    it('全部条目缺双键 → not-found（undefined）', async () => {
      const file = writeMainSession('main.jsonl', [
        JSON.stringify({ type: 'session', id: 'main-1' }),
        recordLine('e1', 'sa-1', REF_NO_DBPATH),
        recordLine('e2', 'sa-1', REF_NO_SESSION_ID),
      ])

      expect(await findZcodeEntryAnchor([file], 'sa-1')).toBeUndefined()
    })

    it('sessionRef 键为空串 → 不算命中（非空 string 才算锚）', async () => {
      const file = writeMainSession('main.jsonl', [
        JSON.stringify({ type: 'session', id: 'main-1' }),
        recordLine('e1', 'sa-1', { sessionId: '', dbPath: DB_PATH }),
        recordLine('e2', 'sa-1', { sessionId: 'sess-A', dbPath: '' }),
      ])

      expect(await findZcodeEntryAnchor([file], 'sa-1')).toBeUndefined()
    })

    it('data.v 非当前版本（future-v，如 3）不算命中，更早 v=2 条目仍可命中', async () => {
      const file = writeMainSession('main.jsonl', [
        JSON.stringify({ type: 'session', id: 'main-1' }),
        recordLine('e1', 'sa-1', { sessionId: 'sess-A', dbPath: DB_PATH }),
        recordLine('e2', 'sa-1', { sessionId: 'sess-V3', dbPath: DB_PATH }, 3),
      ])

      const anchor = await findZcodeEntryAnchor([file], 'sa-1')
      expect(anchor?.sessionId).toBe('sess-A')
      expect(anchor?.sessionId).not.toBe('sess-V3')
    })
  })

  // ============================================================
  // v2 终态条锚定（W1 D1 版本门补齐：sessionRef 双键取自终态条）
  // ============================================================

  describe('v2 终态条锚定：kind="settled" + engineHandle.sessionRef 双键', () => {
    it('v2 终态条完整锚（sessionRef 双键齐）→ 命中', async () => {
      const file = writeMainSession('main.jsonl', [
        JSON.stringify({ type: 'session', id: 'main-1' }),
        messageLine('m1', 'dispatch'),
        v2SettledLine('e1', 'sa-1', {
          engine: 'zcode',
          sessionRef: { sessionId: 'sess-V2A', dbPath: DB_PATH },
        }),
      ])

      const anchor = await findZcodeEntryAnchor([file], 'sa-1')
      expect(anchor).toBeDefined()
      expect(anchor?.sessionId).toBe('sess-V2A')
      expect(anchor?.dbPath).toBe(DB_PATH)
    })

    it('v2 注册条（kind="registered"，不携带 engineHandle）→ 不命中（锚只取自终态条）', async () => {
      const file = writeMainSession('main.jsonl', [
        JSON.stringify({ type: 'session', id: 'main-1' }),
        v2RegisteredLine('e-reg', 'sa-1'),
      ])

      expect(await findZcodeEntryAnchor([file], 'sa-1')).toBeUndefined()
    })

    it('同 id 两条 v2 终态条（早/晚）→ 末条胜（末条锚定语义）', async () => {
      const file = writeMainSession('main.jsonl', [
        JSON.stringify({ type: 'session', id: 'main-1' }),
        recordLine('e1', 'sa-1', { sessionId: 'sess-OLD', dbPath: DB_PATH }),
        v2SettledLine('e2', 'sa-1', {
          engine: 'zcode',
          sessionRef: { sessionId: 'sess-NEW', dbPath: DB_PATH },
        }),
      ])

      const anchor = await findZcodeEntryAnchor([file], 'sa-1')
      expect(anchor?.sessionId).toBe('sess-NEW')
      expect(anchor?.sessionId).not.toBe('sess-OLD')
    })

    it('v2 终态条锚残缺（缺 engineHandle）→ 不命中，更早完整条目仍可命中（缺键不遮蔽）', async () => {
      const file = writeMainSession('main.jsonl', [
        JSON.stringify({ type: 'session', id: 'main-1' }),
        recordLine('e1', 'sa-1', { sessionId: 'sess-EARLY', dbPath: DB_PATH }),
        v2SettledLine('e2', 'sa-1', { engine: 'zcode' }), // 无 sessionRef
      ])

      const anchor = await findZcodeEntryAnchor([file], 'sa-1')
      expect(anchor?.sessionId).toBe('sess-EARLY')
    })

    it('v2 但 kind 不在词表（unknown-kind，非 registered/settled）→ 不命中', async () => {
      const badKind = JSON.stringify({
        type: 'custom',
        customType: 'subagent-record',
        id: 'e-bad',
        parentId: null,
        data: {
          v: 2,
          kind: 'migrated',
          id: 'sa-1',
          engineHandle: { sessionRef: { sessionId: 'sess-BAD', dbPath: DB_PATH }, poolKey: 'shared' },
        },
      })
      const file = writeMainSession('main.jsonl', [
        JSON.stringify({ type: 'session', id: 'main-1' }),
        badKind,
      ])

      expect(await findZcodeEntryAnchor([file], 'sa-1')).toBeUndefined()
    })
  })

  describe('无关条目不命中', () => {
    it('非 subagent-record 的 custom entry、id 不匹配的 record 均跳过', async () => {
      const todoLine = JSON.stringify({
        type: 'custom',
        customType: 'todo',
        id: 't1',
        parentId: null,
        data: { v: 1, id: 'sa-1', engineHandle: { sessionRef: { sessionId: 'sess-TODO', dbPath: DB_PATH } } },
      })
      const file = writeMainSession('main.jsonl', [
        JSON.stringify({ type: 'session', id: 'main-1' }),
        todoLine,
        recordLine('e1', 'sa-other', { sessionId: 'sess-OTHER', dbPath: DB_PATH }),
      ])

      expect(await findZcodeEntryAnchor([file], 'sa-1')).toBeUndefined()
      expect((await findZcodeEntryAnchor([file], 'sa-other'))?.sessionId).toBe('sess-OTHER')
    })
  })

  describe('候选文件列表：顺序回退 + 命中即止（越界语义由调用方承载）', () => {
    it('前一候选未命中 → 后一候选命中', async () => {
      const empty = writeMainSession('empty.jsonl', [JSON.stringify({ type: 'session', id: 's0' })])
      const withAnchor = writeMainSession('with-anchor.jsonl', [
        JSON.stringify({ type: 'session', id: 'main-2' }),
        recordLine('e1', 'sa-1', { sessionId: 'sess-B', dbPath: DB_PATH }),
      ])

      const anchor: ZcodeAnchor | undefined = await findZcodeEntryAnchor([empty, withAnchor], 'sa-1')
      expect(anchor?.sessionId).toBe('sess-B')
    })

    it('前一候选命中即止：不跨文件合并（后一候选的更新条目不覆盖）', async () => {
      const first = writeMainSession('first.jsonl', [
        JSON.stringify({ type: 'session', id: 'main-1' }),
        recordLine('e1', 'sa-1', { sessionId: 'sess-A', dbPath: DB_PATH }),
      ])
      const second = writeMainSession('second.jsonl', [
        JSON.stringify({ type: 'session', id: 'main-2' }),
        recordLine('e2', 'sa-1', { sessionId: 'sess-B', dbPath: DB_PATH }),
      ])

      const anchor = await findZcodeEntryAnchor([first, second], 'sa-1')
      expect(anchor?.sessionId).toBe('sess-A')
      expect(anchor?.sessionId).not.toBe('sess-B')
    })

    it('候选不可读（不存在）→ 跳过继续，全不可读 → not-found', async () => {
      const withAnchor = writeMainSession('with-anchor.jsonl', [
        JSON.stringify({ type: 'session', id: 'main-1' }),
        recordLine('e1', 'sa-1', { sessionId: 'sess-B', dbPath: DB_PATH }),
      ])

      expect((await findZcodeEntryAnchor([join(dir, 'missing.jsonl'), withAnchor], 'sa-1'))?.sessionId).toBe('sess-B')
      expect(await findZcodeEntryAnchor([join(dir, 'missing.jsonl')], 'sa-1')).toBeUndefined()
      expect(await findZcodeEntryAnchor([], 'sa-1')).toBeUndefined()
    })
  })

  describe('协议字面量漂移检查（跨包契约）', () => {
    it('entry-anchor 本地 customType 字面量 === subagent-core 写侧单源', () => {
      // 源码本地持有磁盘协议字符串（生产依赖范围不引 subagent-core），此处锚定两侧同值
      expect(SUBAGENT_RECORD_CUSTOM_TYPE).toBe('subagent-record')
    })

    it('entry-anchor 本地 v2 认识版本 === subagent-core 写侧单源（写侧再升版本本检查先红）', () => {
      expect(SUBAGENT_RECORD_ENTRY_VERSION).toBe(2)
    })
  })
});

// ======== 来源：zcode-manifest.test.ts ========
describe("zcode-manifest", () => {
  // ============================================================
  // 变体 M（设计 §4 场景 1a）：zcode manifest 直读（§3.1 第①步主路径）+ 枚举（family 用）。
  //
  // fixture 对齐 F21 磁盘真实形态：zcode manifest **无 sessionFile 键**
  // （派生视图函数照写 sessionFile: undefined，JSON.stringify 丢键）、engine:'zcode'、
  // engineHandle.sessionRef 双键齐。
  //
  // 单元边界：只测「认出 zcode manifest + 提取锚」；白名单门禁 / 错误码映射（U9）、
  // entry 兜底定位语义（U7 已交付）不在本文件展开。
  // ============================================================

  const DB_PATH = '/data/agent/engines/zcode/session-db/db.sqlite'

  let agentDir: string

  /**
 * 在存储树分区 <root>/<sid>/subagents/records/ 下写一个 manifest 文件（手写 JSON 字符串，
 * 忠实控制键）。[session-store-layout-inversion D6/单新根] 新布局无 cwd-slug 层，
 * slug 参数消亡（保留签名兼容既有调用点，弃用改名 _slug）；分区名固定合法 sid。
 */
  function writeManifest(_slug: string, name: string, content: string): string {
    const recordsDir = join(dirname(agentDir), 'ext-sessions', 'root-session-test', 'subagents', 'records')
    mkdirSync(recordsDir, { recursive: true })
    const file = join(recordsDir, name)
    writeFileSync(file, content, 'utf8')
    return file
  }

  /** 磁盘真实形态的 zcode manifest（无 sessionFile 键——F21） */
  function zcodeManifestJson(opts: {
    id: string
    sessionId?: string
    dbPath?: string
    withEngineHandle?: boolean
    engine?: string
    rich?: Record<string, unknown>
  }): string {
    const m: Record<string, unknown> = {
      id: opts.id,
      rootSessionId: 'root-1',
      agentName: 'worker',
      status: 'running',
      ...opts.rich,
    }
    // 缺省 zcode（F21 磁盘真实形态）；显式传 'pi' 可覆盖
    m.engine = opts.engine ?? 'zcode'
    if (opts.withEngineHandle !== false) {
      m.engineHandle = {
        sessionRef: { sessionId: opts.sessionId ?? 'sess-1', dbPath: opts.dbPath ?? DB_PATH },
        poolKey: 'shared',
      }
    }
    // 刻意不写 sessionFile 键（F21：JSON.stringify 丢 undefined 键的产物形态）
    return JSON.stringify(m)
  }

  /** 变体 M instrument 用：主 session 文件里的 subagent-record entry 行（U7 recordLine 同款） */
  function recordLine(saId: string, sessionRef: Record<string, string>): string {
    return JSON.stringify({
      type: 'custom',
      customType: 'subagent-record',
      id: `e-${saId}`,
      parentId: null,
      data: {
        v: 2, kind: 'settled', id: saId, status: 'idle', stopReason: 'completed', endedAt: 2,
        turns: 1, totalTokens: 10, engine: 'zcode', engineHandle: { sessionRef, poolKey: 'shared' },
      },
    })
  }

  beforeEach(() => {
    // agentDir 两层化（<mkdtemp>/agent）：存储树推导 = dirname(agentDir)/ext-sessions，
    // 单层直接当 agentDir 会把扫描根泄到 tmpdir 公共层（跨测试污染——先例 reaper/family-zcode 同修）
    agentDir = join(mkdtempSync(join(tmpdir(), 'zcode-manifest-test-')), 'agent')
    mkdirSync(agentDir, { recursive: true })
  })

  afterEach(() => {
    rmSync(agentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  describe('readZcodeManifest 直读：有锚 manifest → 取到 sessionRef', () => {
    it('engine zcode + sessionRef 双键齐 → kind=zcode，锚字段正确', async () => {
      writeManifest(
        'proj-a',
        'sa-abc.json',
        zcodeManifestJson({ id: 'sa-abc', sessionId: 'sess_5f3c', dbPath: DB_PATH }),
      )

      const lookup = await readZcodeManifest(agentDir, 'sa-abc')

      expect(lookup.kind).toBe('zcode')
      if (lookup.kind !== 'zcode') return
      expect(lookup.anchor.sessionId).toBe('sess_5f3c')
      expect(lookup.anchor.dbPath).toBe(DB_PATH)
    })

    it('多 cwd 目录窄 walk：目标不在第一个目录 → 后续目录命中（命中即止）', async () => {
      writeManifest('proj-empty', 'sa-other.json', zcodeManifestJson({ id: 'sa-other' }))
      writeManifest(
        'proj-deep',
        'sa-target.json',
        zcodeManifestJson({ id: 'sa-target', sessionId: 'sess-deep', dbPath: DB_PATH }),
      )

      const lookup = await readZcodeManifest(agentDir, 'sa-target')

      expect(lookup.kind).toBe('zcode')
      if (lookup.kind === 'zcode') expect(lookup.anchor.sessionId).toBe('sess-deep')
    })

    it('同目录存在坏 JSON manifest 不影响直读（不解析其他 manifest）', async () => {
      writeManifest('proj-a', 'sa-broken.json', '{"id":"sa-broken", truncated')
      writeManifest(
        'proj-a',
        'sa-good.json',
        zcodeManifestJson({ id: 'sa-good', sessionId: 'sess-good', dbPath: DB_PATH }),
      )

      const lookup = await readZcodeManifest(agentDir, 'sa-good')

      expect(lookup.kind).toBe('zcode')
      if (lookup.kind === 'zcode') expect(lookup.anchor.sessionId).toBe('sess-good')
    })
  })

  describe('readZcodeManifest 直读：失败信号（U9 错误码映射的归因输入）', () => {
    it('文件不存在（未知 sa-id）→ not-zcode', async () => {
      writeManifest('proj-a', 'sa-abc.json', zcodeManifestJson({ id: 'sa-abc' }))

      expect((await readZcodeManifest(agentDir, 'sa-missing')).kind).toBe('not-zcode')
    })

    it('坏 JSON → not-zcode（残缺 manifest 与今天的 tryReadManifest 丢弃行为等价）', async () => {
      writeManifest('proj-a', 'sa-abc.json', 'not-json-at-all{{{')

      expect((await readZcodeManifest(agentDir, 'sa-abc')).kind).toBe('not-zcode')
    })

    it('engine 缺省（pi 存量形态：有 sessionFile 无 engine）→ not-zcode', async () => {
      writeManifest(
        'proj-a',
        'sa-abc.json',
        JSON.stringify({
          id: 'sa-abc',
          rootSessionId: 'root-1',
          sessionFile: '/sessions/sub.jsonl',
        }),
      )

      expect((await readZcodeManifest(agentDir, 'sa-abc')).kind).toBe('not-zcode')
    })

    it("engine 显式 'pi' → not-zcode", async () => {
      writeManifest(
        'proj-a',
        'sa-abc.json',
        zcodeManifestJson({
          id: 'sa-abc',
          engine: 'pi',
          rich: { sessionFile: '/sessions/sub.jsonl' },
        }),
      )

      expect((await readZcodeManifest(agentDir, 'sa-abc')).kind).toBe('not-zcode')
    })

    it('engineHandle 整体缺席 → anchor-missing + reason=missing-engineHandle（旧版本产物 / 孤儿 manifest）', async () => {
      writeManifest(
        'proj-a',
        'sa-abc.json',
        zcodeManifestJson({ id: 'sa-abc', engine: 'zcode', withEngineHandle: false }),
      )

      const lookup = await readZcodeManifest(agentDir, 'sa-abc')
      expect(lookup.kind).toBe('anchor-missing')
      if (lookup.kind === 'anchor-missing') expect(lookup.reason).toBe('missing-engineHandle')
    })

    it('sessionRef 整体缺席 → anchor-missing + reason=missing-sessionRef', async () => {
      writeManifest(
        'proj-a',
        'sa-abc.json',
        JSON.stringify({ id: 'sa-abc', rootSessionId: 'root-1', engine: 'zcode', engineHandle: { poolKey: 'shared' } }),
      )

      const lookup = await readZcodeManifest(agentDir, 'sa-abc')
      expect(lookup.kind).toBe('anchor-missing')
      if (lookup.kind === 'anchor-missing') expect(lookup.reason).toBe('missing-sessionRef')
    })

    it('sessionRef 缺 dbPath 键 → anchor-missing + reason=missing-dbPath（部分回填的残余形态）', async () => {
      // 手写 JSON：sessionRef 只有 sessionId 单键（zcodeManifestJson 的 ?? 兜底不适用此形态）
      writeManifest(
        'proj-a',
        'sa-abc.json',
        JSON.stringify({
          id: 'sa-abc',
          rootSessionId: 'root-1',
          engine: 'zcode',
          engineHandle: { sessionRef: { sessionId: 'sess-1' }, poolKey: 'shared' },
        }),
      )

      const lookup = await readZcodeManifest(agentDir, 'sa-abc')
      expect(lookup.kind).toBe('anchor-missing')
      if (lookup.kind === 'anchor-missing') expect(lookup.reason).toBe('missing-dbPath')
    })

    it('sessionRef 键为空串 → anchor-missing + reason=missing-sessionId（非空 string 才算锚）', async () => {
      writeManifest(
        'proj-a',
        'sa-abc.json',
        zcodeManifestJson({ id: 'sa-abc', sessionId: '', dbPath: DB_PATH }),
      )

      const lookup = await readZcodeManifest(agentDir, 'sa-abc')
      expect(lookup.kind).toBe('anchor-missing')
      if (lookup.kind === 'anchor-missing') expect(lookup.reason).toBe('missing-sessionId')
    })

    it('subagents 根目录不存在 → not-zcode（不抛异常）', async () => {
      const bareDir = mkdtempSync(join(tmpdir(), 'zcode-manifest-bare-'))
      try {
        expect((await readZcodeManifest(bareDir, 'sa-abc')).kind).toBe('not-zcode')
      } finally {
        rmSync(bareDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      }
    })
  })

  describe('变体 M 定位分支 instrument：manifest 主路径命中（结果来源标记）', () => {
    it('manifest 与 entry 同 sa-id 各持不同锚 → 直读返回 manifest 的锚（entry 兜底来源未被采信）', async () => {
      // 结果来源标记：两来源锚值刻意不同——若实现（未来的路由编排）错误地跳过主路径
      // 落到 entry 兜底，将得到 'sess-from-entry'，本断言即失败（走对路而非碰巧对）。
      writeManifest(
        'proj-a',
        'sa-inst.json',
        zcodeManifestJson({ id: 'sa-inst', sessionId: 'sess-from-manifest', dbPath: DB_PATH }),
      )
      const mainFile = join(agentDir, 'main.jsonl')
      writeFileSync(
        mainFile,
        [
          JSON.stringify({ type: 'session', id: 'main-1', cwd: '/proj' }),
          recordLine('sa-inst', { sessionId: 'sess-from-entry', dbPath: DB_PATH }),
        ].join('\n') + '\n',
        'utf8',
      )

      // 主路径命中：锚来自 manifest
      const lookup = await readZcodeManifest(agentDir, 'sa-inst')
      expect(lookup.kind).toBe('zcode')
      if (lookup.kind === 'zcode') {
        expect(lookup.anchor.sessionId).toBe('sess-from-manifest')
        expect(lookup.anchor.sessionId).not.toBe('sess-from-entry')
      }

      // 标记有效性自证：entry 兜底（U7 函数）在同 fixture 上返回的是 entry 来源的锚——
      // 两来源可区分，主路径断言非平凡
      const entryAnchor = await findZcodeEntryAnchor([mainFile], 'sa-inst')
      expect(entryAnchor?.sessionId).toBe('sess-from-entry')
    })

    it('manifest 缺位 → not-zcode（此情形才需要 entry 兜底介入——定位链分支边界）', async () => {
      expect((await readZcodeManifest(agentDir, 'sa-none')).kind).toBe('not-zcode')
    })
  })

  describe('listZcodeManifests 枚举（family 节点列表来源）', () => {
    it('混排目录只返回 zcode 形态：pi manifest / 坏 JSON / 无锚 zcode 全部跳过', async () => {
      writeManifest(
        'proj-a',
        'sa-z1.json',
        zcodeManifestJson({ id: 'sa-z1', sessionId: 'sess-z1', dbPath: DB_PATH }),
      )
      // pi 存量形态（无 engine、有 sessionFile）——枚举不吸入（isRecordManifest 链零改动）
      writeManifest(
        'proj-a',
        'sa-pi.json',
        JSON.stringify({
          id: 'sa-pi',
          rootSessionId: 'root-1',
          sessionFile: '/sessions/pi-sub.jsonl',
          agentName: 'explorer',
        }),
      )
      // engine:'pi' 显式
      writeManifest(
        'proj-a',
        'sa-pi2.json',
        zcodeManifestJson({ id: 'sa-pi2', engine: 'pi', rich: { sessionFile: '/s.jsonl' } }),
      )
      // zcode 但无锚 → 不产出（直读侧归 anchor-missing，枚举侧无节点可建）
      writeManifest(
        'proj-a',
        'sa-noanchor.json',
        zcodeManifestJson({ id: 'sa-noanchor', engine: 'zcode', withEngineHandle: false }),
      )
      // 坏 JSON → 跳过不中断
      writeManifest('proj-a', 'sa-bad.json', '{{{broken')
      // 第二目录的 zcode manifest → 跨目录枚举
      writeManifest(
        'proj-b',
        'sa-z2.json',
        zcodeManifestJson({ id: 'sa-z2', sessionId: 'sess-z2', dbPath: DB_PATH }),
      )

      const manifests = await listZcodeManifests(agentDir)

      expect(manifests.map((m) => m.id).sort()).toEqual(['sa-z1', 'sa-z2'])
      const z1 = manifests.find((m) => m.id === 'sa-z1')
      expect(z1?.engine).toBe('zcode')
      expect(z1?.dbPath).toBe(DB_PATH)
      expect(z1?.rootSessionId).toBe('root-1')
    })

    it('dbFileExists 预计算：dbPath 指向真实文件 → true；不存在路径 → false（stat 不开库）', async () => {
      const realDb = join(agentDir, 'real-db.sqlite')
      writeFileSync(realDb, 'SQLite format 3 stub', 'utf8')
      writeManifest(
        'proj-a',
        'sa-alive.json',
        zcodeManifestJson({ id: 'sa-alive', sessionId: 'sess-a', dbPath: realDb }),
      )
      writeManifest(
        'proj-a',
        'sa-gone.json',
        zcodeManifestJson({ id: 'sa-gone', sessionId: 'sess-g', dbPath: join(agentDir, 'missing-db.sqlite') }),
      )

      const manifests = await listZcodeManifests(agentDir)

      expect(manifests.find((m) => m.id === 'sa-alive')?.dbFileExists).toBe(true)
      expect(manifests.find((m) => m.id === 'sa-gone')?.dbFileExists).toBe(false)
    })

    it('slug 兜底 m.slug ?? m.agentName ?? ""（与 pi 孤儿链同款）', async () => {
      writeManifest(
        'proj-a',
        'sa-s1.json',
        zcodeManifestJson({ id: 'sa-s1', sessionId: 'sess-1', rich: { slug: 'explicit-slug' } }),
      )
      writeManifest(
        'proj-a',
        'sa-s2.json',
        zcodeManifestJson({ id: 'sa-s2', sessionId: 'sess-2' }), // 无 slug → 回退 agentName
      )

      const manifests = await listZcodeManifests(agentDir)

      expect(manifests.find((m) => m.id === 'sa-s1')?.slug).toBe('explicit-slug')
      expect(manifests.find((m) => m.id === 'sa-s2')?.slug).toBe('worker') // agentName 兜底
    })

    it('存储树根不存在 → 空数组（不报错；单节点不可达不炸整屏）', async () => {
      // agentDir 两层化：扫描根 = dirname(agentDir)/ext-sessions（mkdtemp 私有层内，防公共层污染）
      const bareDir = join(mkdtempSync(join(tmpdir(), 'zcode-manifest-bare-')), 'agent')
      try {
        expect(await listZcodeManifests(bareDir)).toEqual([])
      } finally {
        rmSync(dirname(bareDir), { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      }
    })
  })
});

// ======== 来源：workflow.test.ts（G2 并入）========
// ============================================================
// fixture（结构对齐真实 wf-state 探针数据）
// ============================================================

/**
 * NEW 格式 fixture（快照字段形态 = pi-subagent-workflow 写侧落盘契约）。
 * runId 故意写成 'wf-ignore' 验证 parseRunSnapshot 用参数透传不读 snapshot.runId。
 */
const NEW_SNAPSHOT_FIXTURE = {
  v: 'wf-run-v1',
  runId: 'wf-ignore',
  spec: { scriptName: 'thinkinglevel-probe', name: 'Probe Name', scriptSource: '// ...' },
  state: {
    status: 'done',
    reason: 'completed',
    budget: { usedTokens: 11060.24, usedCost: 0, totalCallCount: 1, maxTokens: 100000 },
    calls: [
      {
        id: 0,
        opts: {
          prompt: 'Reply with exactly: PROBE-OK',
          model: 'deepseek-router/ds-pro',
          description: 'step-0',
        },
        status: 'done',
        attempts: 1,
        result: {
          content: 'PROBE-OK',
          durationMs: 1234,
          sessionId: '019xxx',
          sessionFile: '/abs/session.jsonl',
          usage: { input: 10546 },
        },
      },
    ],
  },
  meta: { startedAt: '2026-08-03T13:05:50.111Z', completedAt: '2026-08-03T13:05:55.384Z' },
}

/**
 * v2 格式 fixture（pi-subagent-workflow 8.x 一次性生命周期写入的 wf-run-v2 快照）。
 * 读侧形状与 v1 一致（state.calls[].sessionFile/result 保留），差异仅版本字面量与
 * status 两态（running/done）、meta 无 pausedAt——v2 不该因版本字面量被挡在读之外。
 */
const V2_SNAPSHOT_FIXTURE = {
  v: 'wf-run-v2',
  runId: 'wf-ignore',
  spec: { scriptName: 'one-shot-flow', name: 'Flow Name', scriptSource: '// ...' },
  state: {
    status: 'done',
    reason: 'completed',
    budget: { usedTokens: 22000, usedCost: 0, totalCallCount: 2, maxTokens: 200000 },
    calls: [
      {
        id: 0,
        opts: { prompt: 'task 0', model: 'default', description: 'v2-step-0' },
        status: 'done',
        attempts: 1,
        sessionId: '019v2a',
        sessionFile: '/abs/v2-call0.jsonl',
        traceNode: { stepIndex: 0, agent: 'dev-W1', task: 'task 0', model: 'default', status: 'completed', phase: 'P0' },
      },
      {
        id: 1,
        opts: { prompt: 'task 1', model: 'default' },
        status: 'done',
        attempts: 1,
        result: { content: 'OK', durationMs: 567, sessionId: '019v2b', sessionFile: '/abs/v2-call1.jsonl' },
        traceNode: { stepIndex: 1, agent: 'dev-W2', task: 'task 1', model: 'default', status: 'completed', phase: 'P1' },
      },
    ],
  },
  meta: { startedAt: '2026-08-10T10:00:00.000Z', completedAt: '2026-08-10T10:05:00.000Z' },
}

/** OLD 格式 fixture（对齐 wf-skip-ok.jsonl：无 v，callCache value 无 sessionFile/result）。 */
const OLD_SNAPSHOT_FIXTURE = {
  runId: 'wf-old-ignore',
  name: 'workflow-wf-skip-ok',
  status: 'running',
  callCache: [{ key: 7, value: { content: '', usage: { input: 0 } } }],
  trace: [],
  worker: 'agent-test',
  startedAt: '2026-01-01T00:00:00Z',
  budget: { usedTokens: 0, usedCost: 0 },
}

// ============================================================
// parseRunSnapshot（纯逻辑，TC-w5-parse-new/old/corrupt/malformed）
// ============================================================

describe('parseRunSnapshot', () => {
  it('TC-w5-parse-new：NEW 格式 (v=wf-run-v1) 字段映射，runId/stateFile 参数透传', () => {
    const overview = parseRunSnapshot(NEW_SNAPSHOT_FIXTURE, 'wf-link-runid', '/abs/wf.jsonl')
    expect(overview).not.toBeNull()
    // 参数透传（不读 snapshot.runId）
    expect(overview!.runId).toBe('wf-link-runid')
    expect(overview!.stateFile).toBe('/abs/wf.jsonl')
    // 顶层字段
    expect(overview!.version).toBe('wf-run-v1')
    expect(overview!.status).toBe('done')
    expect(overview!.reason).toBe('completed')
    expect(overview!.script).toBe('thinkinglevel-probe') // spec.scriptName 优先于 name
    expect(overview!.startedAt).toBe('2026-08-03T13:05:50.111Z')
    expect(overview!.completedAt).toBe('2026-08-03T13:05:55.384Z')
    // budget 透传
    expect(overview!.budget.usedTokens).toBe(11060.24)
    expect(overview!.budget.usedCost).toBe(0)
    expect(overview!.budget.totalCallCount).toBe(1)
    expect(overview!.budget.maxTokens).toBe(100000)
    // steps
    expect(overview!.steps).toHaveLength(1)
    const step = overview!.steps[0]
    expect(step.index).toBe(0)
    expect(step.status).toBe('done')
    expect(step.description).toBe('step-0')
    expect(step.model).toBe('deepseek-router/ds-pro')
    expect(step.attempts).toBe(1)
    expect(step.durationMs).toBe(1234)
    expect(step.sessionId).toBe('019xxx')
    expect(step.sessionFile).toBe('/abs/session.jsonl')
  })

  it('TC-w5-parse-new-v2：v2 快照（pi-subagent-workflow 8.x 写入）解析非 null，calls sessionFile 读出', () => {
    const overview = parseRunSnapshot(V2_SNAPSHOT_FIXTURE, 'wf-v2-link-runid', '/abs/wf-v2.jsonl')
    expect(overview).not.toBeNull()
    expect(overview!.version).toBe('wf-run-v2')
    expect(overview!.status).toBe('done')
    expect(overview!.reason).toBe('completed')
    expect(overview!.script).toBe('one-shot-flow')
    // steps：两个 call 的 sessionFile 均读出（顶层优先 / result.sessionFile 回退）
    expect(overview!.steps).toHaveLength(2)
    expect(overview!.steps[0].sessionFile).toBe('/abs/v2-call0.jsonl')
    expect(overview!.steps[0].sessionId).toBe('019v2a')
    expect(overview!.steps[0].description).toBe('v2-step-0')
    expect(overview!.steps[1].sessionFile).toBe('/abs/v2-call1.jsonl')
    expect(overview!.steps[1].sessionId).toBe('019v2b')
  })

  it('TC-w5-parse-new-status-unknown：NEW call.status 非 done/running/pending（如 failed）→ step.status=pending', () => {
    // call.status 出现三态外的值（如上游异常态）时收窄为 pending，其余字段照常提取
    const fixture = {
      ...NEW_SNAPSHOT_FIXTURE,
      state: {
        ...NEW_SNAPSHOT_FIXTURE.state,
        calls: [
          {
            id: 3,
            opts: { description: 'step-3' },
            status: 'failed',
            result: { content: 'partial', durationMs: 9 },
          },
        ],
      },
    }
    const overview = parseRunSnapshot(fixture, 'wf-status-runid', '/abs/wf.jsonl')
    expect(overview).not.toBeNull()
    expect(overview!.steps).toHaveLength(1)
    const step = overview!.steps[0]
    expect(step.index).toBe(3)
    expect(step.status).toBe('pending')
    expect(step.description).toBe('step-3')
    expect(step.durationMs).toBe(9)
  })

  it('TC-w5-parse-old：OLD 格式 (无 v) 尽力解析为 legacy overview，step status 推测', () => {
    const overview = parseRunSnapshot(OLD_SNAPSHOT_FIXTURE, 'wf-old-link', '/abs/wf-old.jsonl')
    expect(overview).not.toBeNull()
    expect(overview!.version).toBe('legacy')
    expect(overview!.status).toBe('running') // 顶层 status
    expect(overview!.script).toBe('workflow-wf-skip-ok') // name 映射
    expect(overview!.startedAt).toBe('2026-01-01T00:00:00Z')
    expect(overview!.budget.usedTokens).toBe(0)
    expect(overview!.budget.usedCost).toBe(0)
    // steps
    expect(overview!.steps).toHaveLength(1)
    const step = overview!.steps[0]
    expect(step.index).toBe(0) // callCache 顺序索引
    expect(step.status).toBe('pending') // content='' 空串不算完成标志 → pending
    expect(step.sessionFile).toBeUndefined() // OLD 未持久化
  })

  it('TC-w5-parse-corrupt-nonobject：非对象输入（null/undefined/string/number/array）返回 null', () => {
    for (const bad of [null, undefined, 'string', 42, [1, 2, 3]] as unknown[]) {
      expect(parseRunSnapshot(bad, 'r', 's')).toBeNull()
    }
  })

  it('TC-w5-parse-malformed：既非 NEW 也非 OLD（缺关键字段）返回 null', () => {
    // (a) 有 v 但 v 非 v1/v2 且无 callCache（未来版本 wf-run-v3 及之后——届时须评估
    // 新版本读侧形状再扩判定，v2 因形状兼容被接受）
    expect(parseRunSnapshot({ v: 'wf-run-v3', state: { calls: [] } }, 'r', 's')).toBeNull()
    // (b) 无 v 无 callCache 无 status（异构对象）
    expect(parseRunSnapshot({ foo: 'bar', baz: 1 }, 'r', 's')).toBeNull()
  })
})

// ============================================================
// renderWorkflowOverview（纯逻辑，TC-w5-render-new/old）
// ============================================================

describe('renderWorkflowOverview', () => {
  it('TC-w5-render-new：NEW 概览含 run 头/budget/steps，step 含 call sessionId 截断 + sessionFile 绝对路径', () => {
    const overview = {
      runId: 'wf-run-1',
      stateFile: '/abs/state.jsonl',
      status: 'done',
      version: 'wf-run-v1' as const,
      script: 'probe',
      startedAt: '2026-01-01T00:00:00Z',
      completedAt: '2026-01-01T00:01:00Z',
      budget: { usedTokens: 11060, usedCost: 0, totalCallCount: 2, maxTokens: 100000 },
      steps: [
        {
          index: 0,
          status: 'done' as const,
          model: 'm1',
          durationMs: 100,
          sessionId: '019aaa',
          sessionFile: '/abs/a.jsonl',
        },
        {
          index: 1,
          status: 'done' as const,
          model: 'm1',
          durationMs: 200,
          sessionId: '019bbb',
          sessionFile: '/abs/b.jsonl',
        },
      ],
    }
    const out = renderWorkflowOverview(overview)
    // 头行
    expect(out).toContain('run: wf-run-1')
    expect(out).toContain('[done]')
    // budget 行
    expect(out).toContain('budget:')
    expect(out).toContain('used=11060tok')
    expect(out).toContain('calls=2')
    expect(out).toContain('max=100000tok')
    // 每个 step 行
    expect(out).toContain('#0')
    expect(out).toContain('#1')
    expect(out).toContain('model=m1')
    expect(out).toContain('100ms')
    expect(out).toContain('call=019aaa') // sessionId 截断（6 字符 <= 12）
    expect(out).toContain('/abs/a.jsonl') // sessionFile 绝对路径（跳转入口）
    expect(out).toContain('/abs/b.jsonl')
  })

  it('TC-w5-render-old：OLD 概览 step sessionFile 缺标「（无 sessionFile，OLD 格式未持久化）」', () => {
    const overview = {
      runId: 'wf-old-1',
      stateFile: '/abs/old.jsonl',
      status: 'running',
      version: 'legacy' as const,
      budget: { usedTokens: 0 },
      steps: [{ index: 0, status: 'pending' as const, sessionFile: undefined }],
    }
    const out = renderWorkflowOverview(overview)
    expect(out).toContain('run:')
    expect(out).toContain('[running]')
    expect(out).toContain('budget:')
    expect(out).toContain('#0')
    expect(out).toContain('[pending]')
    expect(out).toContain('（无 sessionFile，OLD 格式未持久化）')
    // 不输出 'sessionFile=undefined' 字面量
    expect(out).not.toContain('sessionFile=undefined')
  })
})

// ============================================================
// readRunSnapshot（IO，TC-w5-read-tail-fallback/no-file/all-unparseable）
// ============================================================

describe('readRunSnapshot', () => {
  let dir: string
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }).catch(() => {})
  })

  it('TC-w5-read-tail-fallback：末行半截 JSON 回退倒数第二行完整快照', async () => {
    dir = await mkdtemp(join(tmpdir(), 'wf-read-tail-'))
    const path = join(dir, 'wf.jsonl')
    // 第 1 行完整 NEW snapshot + 半截第 2 行（模拟 rewrite 中点）
    const fullLine = JSON.stringify(NEW_SNAPSHOT_FIXTURE)
    const halfLine = '{"v":"wf-run-v1","state":{"calls":[{'
    await writeFile(path, fullLine + '\n' + halfLine)

    const snap = await readRunSnapshot(path)
    expect(snap).not.toBeUndefined()
    const s = snap as Record<string, unknown>
    expect(s.v).toBe('wf-run-v1') // 倒数第二行完整 NEW snapshot
    expect(s.state).toBeDefined()
  })

  it('TC-w5-read-no-file：文件不存在返回 undefined（不抛错）', async () => {
    const snap = await readRunSnapshot('/nonexistent/wf-xxx.jsonl')
    expect(snap).toBeUndefined()
  })

  it('TC-w5-read-all-unparseable：全行 JSON.parse 失败返回 undefined', async () => {
    dir = await mkdtemp(join(tmpdir(), 'wf-read-bad-'))
    const path = join(dir, 'wf.jsonl')
    await writeFile(path, '{bad json\n}{also bad')
    const snap = await readRunSnapshot(path)
    expect(snap).toBeUndefined()
  })
})

// ============================================================
// resolveWorkflows 发现链（[ADR-0095] v1 读侧删除后的单档形态：v2 注册条目
// recordPath 主源；历史格式条目——v1 快照 / workflow-state-link 指针——静默消失）
// ============================================================

describe('resolveWorkflows（v2 注册条目单档发现链）', () => {
  let dir: string
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }).catch(() => {})
  })

  /** 写 main session 文件（首行 header + 追加行集）；返回路径与 sessionIdToPath 单条目映射。 */
  async function writeMain(lines: string[]): Promise<{
    path: string
    sessionIdToPath: Map<string, string>
  }> {
    const sessionId = 'main-session-1'
    const path = join(dir, `${sessionId}.jsonl`)
    await writeFile(path, [JSON.stringify({ type: 'session', id: sessionId, cwd: '/proj' }), ...lines].join('\n') + '\n')
    return { path, sessionIdToPath: new Map([[sessionId, path]]) }
  }

  /** 写 record 流文件（[D16③] v2 档数据源——目录自建）。 */
  async function writeRecordStream(runId: string, lines: string[]): Promise<string> {
    const wfDir = join(dir, 'workflow-state')
    await mkdir(wfDir, { recursive: true })
    const p = join(wfDir, `${runId}.record.jsonl`)
    await writeFile(p, lines.join('\n') + '\n')
    return p
  }

  /** workflow-record v2 注册条目行（recordPath 锚点）。 */
  function v2RegisteredLine(runId: string, recordPath: string): string {
    return JSON.stringify({
      type: 'custom',
      customType: 'workflow-record',
      id: `e-${runId}`,
      parentId: null,
      data: {
        v: 2,
        kind: 'registered',
        runId,
        workflowName: 'probe-flow',
        scriptName: 'probe-flow',
        slug: 'probe',
        startedAt: 1,
        recordPath,
      },
    })
  }

  /** workflow-record v2 终态条目行（不携带 recordPath——非发现链数据源）。 */
  function v2SettledLine(runId: string): string {
    return JSON.stringify({
      type: 'custom',
      customType: 'workflow-record',
      id: `e-settled-${runId}`,
      parentId: null,
      data: {
        v: 2,
        kind: 'settled',
        runId,
        status: 'done',
        reason: 'completed',
        outcome: 'success',
        settledAt: 3,
        callCount: 1,
        usedTokens: 10,
      },
    })
  }

  /** 旧指针条目行（W17 前形态：workflow-state-link）。 */
  function linkLine(runId: string, path: string): string {
    return JSON.stringify({
      type: 'custom',
      customType: 'workflow-state-link',
      id: `e-link-${runId}`,
      parentId: null,
      data: { runId, path, updatedAt: '2026-08-07T16:48:24.933Z' },
    })
  }

  const CALL_A = '/abs/subagents/--proj--/sessions/call-a.jsonl'
  const CALL_B = '/abs/subagents/--proj--/sessions/call-b.jsonl'

  it('v2 recordPath 主源（[D16③] 重锚）：注册条目 → record 流直读提 calls，stateFile = 流路径', async () => {
    dir = await mkdtemp(join(tmpdir(), 'wf-v2-tier-'))
    // record 流内容：run-created + agent-started + agent-settled（result 携带 sessionFile）
    const recordPath = await writeRecordStream('wf-v2-1', [
      JSON.stringify({ type: 'run-created', seq: 1, ts: 1000, runId: 'wf-v2-1', workflowName: 'v2-flow', argsSummary: '{}' }),
      JSON.stringify({ type: 'agent-started', seq: 2, ts: 1100, taskIndex: 0, agentName: 'step-0', attempt: 1 }),
      JSON.stringify({ type: 'agent-settled', seq: 3, ts: 1500, taskIndex: 0, attempt: 1, outcome: 'done', durationMs: 400, result: { content: 'ok', sessionFile: CALL_A } }),
    ])
    const { sessionIdToPath } = await writeMain([v2RegisteredLine('wf-v2-1', recordPath)])

    const workflows = await resolveWorkflows('main-session-1', sessionIdToPath, new Map())

    expect(workflows).toHaveLength(1)
    expect(workflows[0].runId).toBe('wf-v2-1')
    // stateFile = record 流路径（recordPath 锚点语义重定义——[D16③]）
    expect(workflows[0].stateFile).toBe(recordPath)
    expect(workflows[0].calls).toHaveLength(1)
    expect(workflows[0].calls[0].fileName).toBe(CALL_A)
  })

  it('v2 档窗外：record 流已被保留期清理 → calls=[]，runId 存在性兜底（stateFile 仍是流路径）', async () => {
    dir = await mkdtemp(join(tmpdir(), 'wf-v2-gc-'))
    const recordPath = join(dir, 'workflow-state', 'wf-gc-1.record.jsonl')
    const { sessionIdToPath } = await writeMain([v2RegisteredLine('wf-gc-1', recordPath)])

    const workflows = await resolveWorkflows('main-session-1', sessionIdToPath, new Map())

    expect(workflows).toHaveLength(1)
    expect(workflows[0].runId).toBe('wf-gc-1')
    expect(workflows[0].calls).toEqual([])
    // 窗外语义 = 锚点路径在、流文件不在（readFile undefined → calls 空）
    expect(workflows[0].stateFile).toBe(recordPath)
  })

  it('v2 档旧后缀锚点（.events.jsonl 形态 = [D1] 历史实体）与形态损坏 → stateFile 原样保留 + calls 空（不读旧两件、不伪造数据）', async () => {
    dir = await mkdtemp(join(tmpdir(), 'wf-v2-bad-'))
    // 旧后缀锚点：[D1] 历史数据处置——旧两件不读（calls 退空，run 存在性兜底）
    const legacyPath = join(dir, 'workflow-state', 'wf-legacy-1.events.jsonl')
    await mkdir(join(dir, 'workflow-state'), { recursive: true })
    await writeFile(legacyPath, JSON.stringify({ type: 'ask-settled', ts: 1 }) + '\n')
    const legacyMain = await writeMain([v2RegisteredLine('wf-legacy-1', legacyPath)])
    const legacy = await resolveWorkflows('main-session-1', legacyMain.sessionIdToPath, new Map())
    expect(legacy).toHaveLength(1)
    expect(legacy[0].runId).toBe('wf-legacy-1')
    expect(legacy[0].stateFile).toBe(legacyPath)
    expect(legacy[0].calls).toEqual([])

    // 形态损坏（无已知尾段）：同旧锚点分流
    const oddMain = await writeMain([v2RegisteredLine('wf-bad-1', '/abs/odd/path.txt')])
    const odd = await resolveWorkflows('main-session-1', oddMain.sessionIdToPath, new Map())
    expect(odd).toHaveLength(1)
    expect(odd[0].runId).toBe('wf-bad-1')
    expect(odd[0].stateFile).toBe('/abs/odd/path.txt')
    expect(odd[0].calls).toEqual([])
  })

  // [ADR-0095] 删除回归：历史格式条目（v1 全量快照 / workflow-state-link 指针）
  // 不再识别——静默从发现链消失（不拒读、不报错），历史 run 退空即预期行为。
  it('历史格式条目（v1 快照 / state-link 指针）静默消失——不产 WorkflowRef、不影响 v2 条目', async () => {
    dir = await mkdtemp(join(tmpdir(), 'wf-legacy-silent-'))
    const recordPath = await writeRecordStream('wf-v2-live', [
      JSON.stringify({ type: 'run-created', seq: 1, ts: 1000, runId: 'wf-v2-live', workflowName: 'v2-flow', argsSummary: '{}' }),
      JSON.stringify({ type: 'agent-settled', seq: 2, ts: 1500, taskIndex: 0, attempt: 1, outcome: 'done', durationMs: 400, result: { content: 'ok', sessionFile: CALL_A } }),
    ])
    // 首见序：v1 快照条目（早）→ link 指针条目（中）→ v2 注册条目（晚）
    const { sessionIdToPath } = await writeMain([
      JSON.stringify({
        type: 'custom',
        customType: 'workflow-record',
        id: 'e-v1-mid',
        parentId: null,
        data: {
          v: 1,
          snapshot: {
            v: 'wf-run-v2',
            runId: 'wf-mid-1',
            spec: { scriptName: 'mid-window' },
            state: {
              status: 'done',
              budget: { usedTokens: 10, usedCost: 0, totalCallCount: 1, maxTokens: 1000 },
              calls: [{ id: 0, status: 'done', result: { sessionFile: CALL_B } }],
            },
            meta: { startedAt: '2026-09-20T00:00:00.000Z' },
          },
          updatedAt: 2,
        },
      }),
      JSON.stringify({
        type: 'custom',
        customType: 'workflow-state-link',
        id: 'e-link-old',
        parentId: null,
        data: { runId: 'wf-old-1', path: '/abs/wf-old-1.jsonl', updatedAt: '2026-08-07T16:48:24.933Z' },
      }),
      v2RegisteredLine('wf-v2-live', recordPath),
    ])

    const workflows = await resolveWorkflows('main-session-1', sessionIdToPath, new Map())

    // 只剩 v2 档一条；v1/link 条目不产 runId 幻影
    expect(workflows).toHaveLength(1)
    expect(workflows[0].runId).toBe('wf-v2-live')
    expect(workflows[0].stateFile).toBe(recordPath)
    expect(workflows[0].calls.map((c) => c.fileName)).toEqual([CALL_A])
  })

  it('同 runId 多条 v2 注册条目：后写覆盖（取最新锚点），首见序输出', async () => {
    dir = await mkdtemp(join(tmpdir(), 'wf-rewrite-'))
    const firstPath = await writeRecordStream('wf-rewrite-1', [
      JSON.stringify({ type: 'run-created', seq: 1, ts: 1000, runId: 'wf-rewrite-1', workflowName: 'v1-flow', argsSummary: '{}' }),
    ])
    const secondPath = await writeRecordStream('wf-rewrite-1-retry', [
      JSON.stringify({ type: 'run-created', seq: 1, ts: 2000, runId: 'wf-rewrite-1', workflowName: 'v2-flow', argsSummary: '{}' }),
      JSON.stringify({ type: 'agent-settled', seq: 2, ts: 2500, taskIndex: 0, attempt: 1, outcome: 'done', durationMs: 300, result: { content: 'ok', sessionFile: CALL_A } }),
    ])
    const { sessionIdToPath } = await writeMain([
      v2RegisteredLine('wf-rewrite-1', firstPath),
      v2RegisteredLine('wf-rewrite-1', secondPath),
    ])

    const workflows = await resolveWorkflows('main-session-1', sessionIdToPath, new Map())

    expect(workflows).toHaveLength(1)
    // 后写覆盖：stateFile 取最新锚点，calls 来自新流
    expect(workflows[0].stateFile).toBe(secondPath)
    expect(workflows[0].calls.map((c) => c.fileName)).toEqual([CALL_A])
  })

  it('v2 终态条目（settled，无 recordPath）不参与发现链——不产 runId 幻影', async () => {
    dir = await mkdtemp(join(tmpdir(), 'wf-settled-'))
    const { sessionIdToPath } = await writeMain([v2SettledLine('wf-settled-1')])

    const workflows = await resolveWorkflows('main-session-1', sessionIdToPath, new Map())

    expect(workflows).toEqual([])
  })

  it('跨包契约检查：发现链判别的本地字面量 === subagent-core 写侧单源（[D1] record 后缀）', () => {
    // 源码本地持有磁盘协议字符串与版本/尾段（生产依赖范围不引 subagent-core），锚定两侧同值
    expect(WORKFLOW_RECORD_CUSTOM_TYPE).toBe('workflow-record')
    expect(WORKFLOW_RECORD_ENTRY_VERSION).toBe(2)
    expect(RUN_RECORD_STREAM_SUFFIX).toBe('.record.jsonl')
  })
})

// ============================================================
// readRunSnapshot + parseRunSnapshot 磁盘回路（fixture）：快照形态已由
// NEW_SNAPSHOT_FIXTURE / OLD_SNAPSHOT_FIXTURE 单源锚定，此处补「wf-state 落盘 →
// 读回 → 解析」的端到端回路断言
// ============================================================

describe('readRunSnapshot + parseRunSnapshot 磁盘回路（fixture）', () => {
  let tmpDir: string | undefined

  afterEach(async () => {
    if (tmpDir !== undefined) {
      await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('TC-w5-disk-new-guard：NEW 快照落盘读回，类型化为 wf-run-v1 overview', async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'wf-disk-new-'))
    const wfPath = join(tmpDir, 'wf-new.jsonl')
    await writeFile(wfPath, JSON.stringify(NEW_SNAPSHOT_FIXTURE) + '\n')

    const snap = await readRunSnapshot(wfPath)
    expect(snap).not.toBeUndefined()
    const overview = parseRunSnapshot(snap, 'wf-disk-new', wfPath)
    expect(overview).not.toBeNull()
    expect(overview!.version).toBe('wf-run-v1')
    expect(overview!.steps.length).toBeGreaterThanOrEqual(1)
    // call 的 sessionFile 是绝对 .jsonl 路径（跳转入口）
    expect(overview!.steps[0].sessionFile).toMatch(/\.jsonl$/)
    expect(overview!.steps[0].sessionFile!.startsWith('/')).toBe(true)
    expect(overview!.steps[0].sessionId).toBeTruthy()
  })

  it('TC-w5-disk-old-guard：OLD 快照落盘读回，尽力解析为 legacy overview', async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'wf-disk-old-'))
    const wfPath = join(tmpDir, 'wf-old.jsonl')
    await writeFile(wfPath, JSON.stringify(OLD_SNAPSHOT_FIXTURE) + '\n')

    const snap = await readRunSnapshot(wfPath)
    expect(snap).not.toBeUndefined()
    const overview = parseRunSnapshot(snap, 'wf-skip-ok', wfPath)
    expect(overview).not.toBeNull()
    expect(overview!.version).toBe('legacy')
    expect(overview!.status).toBe('running')
    expect(overview!.script).toBe('workflow-wf-skip-ok') // name 映射
    // OLD callCache value 无 sessionFile → step 无跳转入口
    expect(overview!.steps[0].sessionFile).toBeUndefined()
  })
})
