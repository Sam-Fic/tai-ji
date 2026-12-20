/**
 * 形状检查（形状 smoke），不是行为兼容证明。
 * 只证明 ArtifactProvider 签名不排斥非文件 / 非 DOM 形态（locator 在项目目录、
 * revisionOf = 文档指纹）；只 import 契约包自身。
 */
import type { ArtifactProvider, ArtifactRef } from '../index'

export const planDocumentProvider = {
  id: 'plan-document',
  list: (_sessionId: string): Promise<ArtifactRef[]> => Promise.resolve([]),
  read: (_key) => Promise.resolve(null),
  revisionOf: (key) => Promise.resolve(`plan-doc:${key.artifactId}`),
  invalidation: {
    subscribe: (_listener) => () => {},
  },
} as const satisfies ArtifactProvider
