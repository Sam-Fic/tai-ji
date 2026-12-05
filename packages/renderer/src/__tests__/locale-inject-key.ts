/**
 * provide/inject 共享 key（vitest ProvidedContext 增强）。
 *
 * 独立成文件的原因：该 key 被 globalSetup（provide 侧）与每文件 i18n setup
 * （inject 侧）双端 import，同时 ProvidedContext 的模块增强必须在普通 d.ts /
 * 模块文件里声明才对两个消费点同时生效——单一来源，禁在两端各抄一份字符串字面量。
 */
declare module 'vitest' {
  interface ProvidedContext { // oe-exempt:20261205:test:vitest ProvidedContext 模块增强——外部框架类型面的 key 声明，非本项目自建抽象，单实现是接口增强的固有形态
    'renderer:test:zh-CN-locale': Record<string, unknown>
  }
}

export const ZH_CN_LOCALE_KEY = 'renderer:test:zh-CN-locale'
