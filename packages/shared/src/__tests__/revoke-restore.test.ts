/**
 * 撤回草稿还原纯函数测试（revoke-restore.ts 为组装层 SSOT，剥离实现单源 =
 * message-identity stripMarkers）。
 *
 * 契约（消息域身份换源后）：撤回 reply 的 content = transcript user entry 原文，尾附单
 * 投递标记（新单形态空格分隔 `原文 <!--taiji:msg:<messageId>-->`；旧会话文件为换行分隔
 * 或 `u-<uuid>` 前缀形态，stripMarkers 只读兼容）。
 *
 * 覆盖：
 * - stripDeliveryMarkers：剥标记本体与紧邻单个前导分隔符（空格/换行），裸 uuid / u- 前缀 /
 *   宽松体 m- 收养 / 残缺形态全剥（ADR-0077 剥除宽松授权）+ 用户尾换行保留 + 无标记原样；
 * - restoreRevokedDraft 单标记形态：标记为全文末尾 → 剥标记回草稿；其余形态（无标记 /
 *   单标记不在末尾 / 多标记 = 旧合批残留或异常 reply）整条原样返回，不剥任何标记
 *   （宁合不裂，误剥用户字面 = 内容丢失优先）；
 * - 跨包可达性：index.ts allowlist 登记检查。
 */
import { describe, it, expect } from 'vitest'
import { stripDeliveryMarkers, restoreRevokedDraft } from '../revoke-restore'
import {
  stripDeliveryMarkers as stripFromRoot,
  restoreRevokedDraft as restoreFromRoot,
} from '../index'

const UUID_A = '0a1b2c3d-4e5f-6071-8293-a4b5c6d7e8f9'
const UUID_B = '1b2c3d4e-5f60-7182-8394-b5c6d7e8f9a0'
const TAG_A = `<!--taiji:msg:${UUID_A}-->`
const TAG_B = `<!--taiji:msg:${UUID_B}-->`
const U_TAG = `<!--taiji:msg:u-${UUID_A}-->`

describe('stripDeliveryMarkers（剥标记本体 + 紧邻单个前导分隔符）', () => {
  it('新单形态（空格分隔尾附）：剥标记与前导空格，剥后即用户原文', () => {
    expect(stripDeliveryMarkers(`帮我写个排序 ${TAG_A}`)).toBe('帮我写个排序')
  })

  it('旧换行分隔形态（存量会话文件）：同样剥净', () => {
    expect(stripDeliveryMarkers(`帮我写个排序\n${TAG_A}`)).toBe('帮我写个排序')
  })

  it('u- 前缀形态（legacy 只读兼容）：同样剥除', () => {
    expect(stripDeliveryMarkers(`带图片的消息 ${U_TAG}`)).toBe('带图片的消息')
  })

  it('用户原文以换行结尾：自身尾换行保留（只剥紧邻单个分隔符）', () => {
    // transcript = `原文\n` + `\n` + TAG —— 剥「标记+紧邻单个前导换行」后剩 `原文\n`
    expect(stripDeliveryMarkers(`原文\n\n${TAG_A}`)).toBe('原文\n')
  })

  it('多行原文：中段换行全保留', () => {
    const text = '第一行\n第二行\n\n第三行'
    expect(stripDeliveryMarkers(`${text} ${TAG_A}`)).toBe(text)
  })

  it('无标记文本：原样返回', () => {
    expect(stripDeliveryMarkers('plain text')).toBe('plain text')
  })

  it('宽松剥除面（ADR-0077）：m- 收养形态 / 残缺形态同样剥净（不收严）', () => {
    // m- 形态 = 内核收养条目的出站标记（genLocalId withDeliveryMarker 尾附），
    // 严格 uuid 形态会漏剥留下脏文本——统一剥除实现取宽松 `[^>]*` 体
    expect(stripDeliveryMarkers(`agent 回流原文 <!--taiji:msg:m-lz3k00-7-->`)).toBe('agent 回流原文')
    expect(stripDeliveryMarkers(`残缺形态\n<!--taiji:msg:whatever-->`)).toBe('残缺形态')
  })
})

describe('restoreRevokedDraft（尾锚单标记：标记为全文末尾才剥）', () => {
  it('新单形态：尾附标记剥净即原文（与 stripDeliveryMarkers 一致）', () => {
    expect(restoreRevokedDraft(`单条消息 ${TAG_A}`)).toBe('单条消息')
  })

  it('旧换行分隔尾附形态：同样剥净（存量会话撤回可达）', () => {
    expect(restoreRevokedDraft(`单条消息\n${TAG_A}`)).toBe('单条消息')
  })

  it('u- 前缀尾附形态（legacy）：同样剥净', () => {
    expect(restoreRevokedDraft(`单条消息\n${U_TAG}`)).toBe('单条消息')
  })

  it('多行原文 + 尾附标记：中段换行全保留', () => {
    expect(restoreRevokedDraft(`第一行\n第二行 ${TAG_A}`)).toBe('第一行\n第二行')
  })
})

describe('restoreRevokedDraft 非尾锚形态（整条原样，不剥任何标记——宁合不裂）', () => {
  it('无标记：原样返回', () => {
    expect(restoreRevokedDraft('无标记内容')).toBe('无标记内容')
  })

  it('单标记不在全文末尾（内嵌字面/异常 reply）：整条原样', () => {
    const content = `前文${TAG_A}后文`
    expect(restoreRevokedDraft(content)).toBe(content)
  })

  it('多标记（旧合批残留或异常 reply）：整条原样不剥', () => {
    const content = `一 ${TAG_A}\n${TAG_B}`
    expect(restoreRevokedDraft(content)).toBe(content)
  })

  it('正文中间嵌入标记 + 尾部另一标记（多标记布局失真）：整条原样', () => {
    const content = `用户嵌了${TAG_A}字面在中间\n${TAG_B}`
    expect(restoreRevokedDraft(content)).toBe(content)
  })
})

describe('revoke-restore 跨包可达性（index allowlist）', () => {
  it('根入口导出与模块直连是同一实现', () => {
    expect(stripFromRoot).toBe(stripDeliveryMarkers)
    expect(restoreFromRoot).toBe(restoreRevokedDraft)
  })
})
