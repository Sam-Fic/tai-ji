// src/host/pi-host.ts
//
// pi 壳宿主实现（subagent-core 包抽离 u0-wire）。设计权威源：
// docs/architecture/subagent-core-package-extraction.md §3.3 D2（含计划期契约细化 3 条）。
//
// 本文件属壳侧（shell），不进 core 切面——对 pi SDK 与 pi 宿主协作件
// （@earendil-works/pi-coding-agent / @zhushanwen/pi-extension-logger /
// @zhushanwen/pi-pending-notifications / @zhushanwen/pi-delivery-port）的运行时
// import 收敛在此层，core 闭包（D9 检查对象）不得出现这些包。
//
// 端口语义：
//   - dataRoot / discoveryRoots 每次调用现取 getAgentDir()，禁止模块级缓存：
//     getAgentDir 尊重 PI_CODING_AGENT_DIR 实例隔离（taiji 按 session dir
//     隔离 pi 实例），缓存会把后续切换实例的进程固定在首个 agentDir。
//   - discoveryRoots 的根清单/顺序/source 标签与 shared/resource-discovery.ts
//     buildScanTargets、orchestration/skill-discovery.ts resolveSkillPath 的现推导
//     逐项一致（user-pi / npm / npm-dev 字面即现 ResourceSource 标签）。
//     project/workspace 根不在壳侧提供——core 消费方按 workspaceRoot 自行推导
//     （u0-data-discovery 波次接注入消费）。C5⑥ 起 agents kind 追加第 4 根：
//     core 包一级父目录（source "npm"）——core agents/ 资产进 pi 发现范围，见
//     corePackageNpmRoot 注释。[P5 D4-2] agents/workflows 的 npm/npm-dev 两根
//     形态感知（taiji 态指 agentDir 父目录 = 实际安装目录，独立态保留 agentDir
//     直拼），且 core 根对 workflows kind 同样注入（staged 副本入扫描范围）——
//     见 agentDirKindRoots 注释。skills/engines 的同构 npm 槽错位不在 P5 范围
//     （D4 发现层 = agents/workflows 注入点；skills 另有「刻意不补」既有决策）。
//   - countActiveFromEntries 适配：pi 侧真函数返回 CountActiveResult 对象，core
//     端口契约是 number（core 消费方只读 .count，notify-ports.ts 契约注释）——
//     foundation 单元登记给本单元的适配责任。
//   - getDeliveryPort 透传：@zhushanwen/pi-delivery-port 的进程级槽访问器本体直传
//     （core 闭包红线禁 import 该包，经 NotifyDomainPorts.getDeliveryPort 端口注入
//     访问器——notifier 消费点每次即到即读，禁缓存实例引用）。core 侧
//     DeliveryPortHandle 转写类型与其返回结构逐字段结构兼容——结构兼容由本注入点
//     typecheck 守护，上游签名漂移即红（notify-ports.ts「闭包红线」段）。
//     [unified-delivery 波 2] 投递内核工厂注入（createDelivery）随扩展侧内核部署
//     退役（老能力映射 #7：与 port 两套装配并存违背装配单一归属——port 恒装配于
//     base-tool-enhance，缺席降级 = notifier 直发兜底）。

import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { getLogger } from "@zhushanwen/pi-extension-logger";
import { countActiveFromEntries } from "@zhushanwen/pi-pending-notifications";
import { getDeliveryPort } from "@zhushanwen/pi-delivery-port";

import type { DiscoveryRoot, HostServices, ResourceSource } from "@zhushanwen/subagent-core";
import type { LogLevel } from "@zhushanwen/subagent-core";
import type { NotifyDomainPorts } from "@zhushanwen/subagent-core";
import { toErrorMessage, getExtensionsRootEnv } from "@zhushanwen/pi-ext-guards";

// ── taiji 设置页 agent 扫描目录（agent-dir-bridge） ──

/** taiji 设置页「子代理 → 加载路径」目录注入 env（字面量镜像——SSOT = shared
 *  constants DISCOVERY_AGENT_DIRS_ENV，extension 包不 import shared；runtime 侧
 *  import 常量消费，单侧改名即静默断链，无机器对账——对齐 ENGINE_ROOTS 先例）。
 *  export 供测试同源消费（禁测试另抄字面量）。 */
export const DISCOVERY_AGENT_DIRS_ENV = "TAIJI_AGENT_DISCOVERY_AGENT_DIRS";

interface DiscoveryAgentDirEntry {
  path: string;
  scope: "global" | "project";
}

/** 解析 taiji 设置页 agent 扫描目录（runtime 漏斗 ProcessManager.createSession 在
 *  pi spawn 期注入）。runtime 侧已完成路径规范化（expandHome / 相对路径按 session
 *  cwd resolve / 存在性过滤 / preset 成员剔除），此处只做防御性解析：坏值逐条丢弃
 *  + warn，不阻断发现主链（对齐 ENGINE_ROOTS parse 先例「非绝对路径丢弃」；env 是
 *  宿主写的，但 pi 进程 ambient env 可能被外部污染——乱值静默丢弃是 fail-safe）。
 *
 *  scope 映射遮蔽标签：global → user-discovery、project → project-discovery。
 *  返回序 = 注入序（buildScanTargets 低→高优先级端）＝ global 段在前、project 段
 *  在后（runtime 已按「设置页靠前胜 → LWW 靠后胜」逆序传递）。 */
function discoveryAgentRoots(): DiscoveryRoot[] {
  const raw = process.env[DISCOVERY_AGENT_DIRS_ENV];
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    getLogger("pi-host").warn(
      "[pi-host] discovery agent dirs env 解析失败——整体忽略（设置页目录不进扫描范围）",
      { reason: toErrorMessage(err) },
    );
    return [];
  }
  if (!Array.isArray(parsed)) {
    getLogger("pi-host").warn(
      "[pi-host] discovery agent dirs env 非 JSON 数组——整体忽略（设置页目录不进扫描范围）",
      { actual: typeof parsed },
    );
    return [];
  }
  const roots: DiscoveryRoot[] = [];
  for (const entry of parsed) {
    const e = entry as Partial<DiscoveryAgentDirEntry> | null;
    const scope = e?.scope;
    if (typeof e?.path !== "string" || !isAbsolute(e.path) || (scope !== "global" && scope !== "project")) {
      getLogger("pi-host").warn(
        "[pi-host] discovery agent dirs env 条目非法——丢弃该条（path 须为绝对路径、scope 限 global/project）",
        { entry },
      );
      continue;
    }
    // satisfies ResourceSource 锁定：buildScanTargets 只认枚举字面取 hostTargets，
    // 标签拼错/未登记 = 根静默丢弃（无报错）——类型面堵死该漂移（R-6）。
    const source = (scope === "global" ? "user-discovery" : "project-discovery") satisfies ResourceSource;
    roots.push({ dir: e.path, source });
  }
  return roots;
}

/**
 * core 包（@zhushanwen/subagent-core）agents/ 资产进 pi 发现范围的注入根（C5⑥，
 * convergence §5.4 检查点 2）。
 *
 * 解析锚点 = `@zhushanwen/subagent-core/workflows/README.md`：`./workflows/*` 子入口
 * 在 workspace TS 直引与 npm dist 两种发布形态下同径（publishConfig 保留该子入口），
 * README.md 是两形态都必在的资产文件。core 包根 = 锚点上两级；npm 槽注入其一级
 * 父目录——npm 槽语义：dir 下一级子项 = 包目录，core 无 pi manifest → 扫 agents/
 * 约定目录命中 10 内置角色。
 *
 * 布局覆盖（探针 P2-P5 实测）：dev workspace（core 在仓库 packages/ 下）与发布态
 * 嵌套布局（core 在本包 node_modules 内）下这是唯一命中通路；发布态平铺布局
 * （core 与本包同层）下既有 npm 根已命中，本注入是幂等兜底（重复发现被 core
 * realpath 去重吸收）。
 *
 * 每次调用现解析（不 memo）：发现调用点稀疏（session_start + 缓存 miss），解析
 * 成本可忽略；两种形态各有通路，都不阻断发现主链：
 *   - **dev / npm 形态**：`require.resolve` 沿本包依赖解析链命中 core 包；
 *   - **bundle / staged 打包形态**（2026-10-03 B′ 修复）：esbuild 自包含 bundle 把
 *     core inline、staged 布局无 node_modules ⇒ resolve 必败（实证：pi-host 日志全天
 *     202 条 'Cannot find module … workflows/README.md'，内置 workflow + agent
 *     整体不可发现）。
 *     此时回退到 staged scope 根（见 stagedScopeRootFromModuleUrl）——仅当回退也不
 *     成立（异常布局/解析器不可用）才降级为不注入并 warn。
 */
export function corePackageNpmRoot(moduleUrl: string = import.meta.url): string | undefined {
  // env 资源根（Pi-Bolt AOT 烘焙路径 → 运行时资源根 override）：命中优先于
  // require.resolve——AOT 编译后依赖被 inline，resolve 解析链不可用，运行时以 env
  // 指定的 staged scope 根直接作 npm 槽根（其下 pi-subagent-workflow/{workflows,agents}
  // 由 bundle-extensions.mjs 随包拷贝；builtinWorkflowsRoot / agent 扫描消费
  // <root>/pi-subagent-workflow/{workflows,agents}）。两目录均缺失（独立 pi /
  // 源码形态）不命中，走下方 require.resolve → staged 回退链，语义不变。
  const envRoot = getExtensionsRootEnv();
  if (
    envRoot !== undefined &&
    (existsSync(join(envRoot, "pi-subagent-workflow", "workflows")) ||
      existsSync(join(envRoot, "pi-subagent-workflow", "agents")))
  ) {
    return envRoot;
  }
  try {
    // createRequire 锚定本模块（jiti 加载器下 import.meta.url 可用；不可用则随
    // catch 降级）。require.resolve 沿 pi-sw 自身的依赖解析链——workspace 与发布态
    // 都从本包出发命中 core。
    const require = createRequire(moduleUrl);
    const anchor = require.resolve("@zhushanwen/subagent-core/workflows/README.md");
    return dirname(dirname(dirname(anchor)));
  } catch (err) {
    const stagedRoot = stagedScopeRootFromModuleUrl(moduleUrl);
    if (stagedRoot !== undefined) {
      // getLogger 惰性调用（冷路径：测试环境对 pi-extension-logger 的 module-level
      // mock 可能返回 undefined，模块级持有会在 import 期踩 undefined）
      getLogger("pi-host").debug(
        "[pi-host] core 包经 staged scope 根注入（bundle 形态，无 node_modules 解析范围）",
        { root: stagedRoot },
      );
      return stagedRoot;
    }
    getLogger("pi-host").warn(
      "[pi-host] core 包 agents/ 注入根解析失败——10 内置角色可能不可发现",
      { reason: toErrorMessage(err) },
    );
    return undefined;
  }
}

/**
 * core 内置 workflow 资产根（`batch` / `fan-out` 等内置模板所在目录）。
 *
 * 两种布局（与 corePackageNpmRoot 的槽根语义配套）：
 *   - dev/npm 形态：内置模板在 `@zhushanwen/subagent-core` 包内 → `<槽根>/subagent-core/workflows`
 *   - 打包 staged 形态：`scripts/bundle-extensions.mjs` 把整个 workflows/ 拷进
 *     `pi-subagent-workflow` 包内 → `<scope 根>/pi-subagent-workflow/workflows`
 * 返回 undefined = 两种布局都定位不到（此时发现层同样扫不到内置模板，调用方应
 * fail-fast 而非回退到按名解析——按名解析可被 project 级同名 workflow 遮蔽）。
 */
export function builtinWorkflowsRoot(moduleUrl: string = import.meta.url): string | undefined {
  const slotRoot = corePackageNpmRoot(moduleUrl);
  if (slotRoot === undefined) return undefined;
  for (const pkgDir of ["subagent-core", "pi-subagent-workflow"]) {
    const dir = join(slotRoot, pkgDir, "workflows");
    if (existsSync(dir)) return dir;
  }
  return undefined;
}

/**
 * bundle / staged 形态的 core 资产注入根（2026-10-03 B′）。
 *
 * 打包态扩展被 esbuild 打成**自包含 index.js**（core 被 inline），staged 布局内无
 * node_modules ⇒ `require.resolve` 锚点必败。但此时模块位置是
 * `<stagedScope>/<pkg>/index.js`（如
 * `<Resources>/extensions/@zhushanwen/pi-subagent-workflow/index.js`），其**父目录**
 * 正是 `@zhushanwen` scope 目录——npm 槽语义（"一级子项 = 包目录"）恰好成立，
 * 于是可直接当 npm 槽根用：约定目录扫描即命中
	 * `pi-subagent-workflow/{workflows,agents}`（两目录由 `scripts/bundle-extensions.mjs`
	 * 随包拷贝；`pi.agents`/`pi.workflows` manifest 约定及其"声明路径不存在 → 整包失败
	 * 占位"语义是 subagent-core resource-discovery 的 taiji 自建规则，权威源 =
	 * resource-discovery.ts processPackage——pi 上游 manifest 只有
	 * extensions/skills/prompts/themes 四字段（锚 = pi-coding-agent
	 * dist/core/pi-manifest.js:3 RESOURCE_FIELDS，pi@1.0.0 已核；同源登记见
	 * docs/extensions/extension-conventions.md「readPiManifest」条），无 agents/workflows
	 * 概念。已核仓内无任何包声明该字段，故扫描范围内所有包都走约定目录分支，不进
	 * manifest 失败分支）。
 *
 * 与 dev/npm 形态的既有语义一致：npm 槽根扫的就是 scope 下全部包目录（因此本包自带
 * 的 workflows/agents 在 dev/npm 形态同样入发现范围），非新增语义。
 *
 * 形态判据 = 父目录名以 `@` 开头：dev（模块在 `extensions/universal/...`）与 npm
 * 安装形态都先走 resolve 成功分支，本回退不可达；仅 bundle/staged 形态命中。
 */
export function stagedScopeRootFromModuleUrl(moduleUrl: string): string | undefined {
  try {
    const pkgDir = dirname(fileURLToPath(moduleUrl));
    const scopeDir = dirname(pkgDir);
    if (scopeDir === pkgDir) return undefined;
    const scopeName = scopeDir.split(/[\\/]/).pop() ?? "";
    return scopeName.startsWith("@") ? scopeDir : undefined;
  } catch {
    return undefined;
  }
}

/** agents/workflows 共享的 agentDir 派生根（末级目录名由 kind 决定）。
 *  顺序与 source 标签逐项对齐 resource-discovery.ts buildScanTargets 的
 *  user-pi → npm → npm-dev 段（根列表按优先级低→高排列，D2 语义边界）。
 *
 *  [P5 D4-2 扫描从根源修复] npm/npm-dev 两根形态感知：taiji 宿主注入态改指 taiji
 *  实际安装目录（agentDir 的父目录——taiji 布局迁移后 npm/extensions 是 agentDir
 *  的 sibling，对齐 runtime pi-paths.ts getNpmDir/getExtensionsDir 的推导），独立
 *  pi 形态保留 getAgentDir() 派生的 pi 语义根（现状即正确）。 */
function agentDirKindRoots(kind: "agents" | "workflows"): DiscoveryRoot[] {
  const agentDir = getAgentDir();
  // taiji 态 npm/extensions 布局 = agentDir 的 sibling（<dataDir>/npm、
  // <dataDir>/extensions，agentDir = <dataDir>/agent）；旧 agentDir 直拼形态在
  // taiji 态恒为不存在目录——taiji 形态下 npm 安装位与 staged 包发现范围恒空的
  // 问题点根因。已知误判面（有意接受，登记 deviations）：独立态用户以 -e 手动加载
  // 本扩展时 argv 同样有 --extension，npm 槽根指到不存在的 <agentDir> 父目录 →
  // 扫描静默空（损失 = 罕见场景的 npm 安装位发现；agentDir/npm 本就非 pi 官方布局）。
  const installBase = isTaijiHostInjected() ? dirname(agentDir) : agentDir;
  const roots: DiscoveryRoot[] = [
    // 0. taiji 设置页「子代理 → 加载路径」目录（agent-dir-bridge）：runtime 漏斗
    //    spawn 期注入，scope 映射 user-discovery/project-discovery 两槽。仅 agents
    //    kind 消费（env 名即 AGENT_DIRS，workflows 无设置页目录语义）。序在最前 =
    //    低优先级端——强制目录 <agentDir>/agents（user-pi 槽）遮蔽 discovery 目录。
    ...(kind === "agents" ? discoveryAgentRoots() : []),
    // 1. user .pi/agent/<kind>/
    { dir: join(agentDir, kind), source: "user-pi" },
    // 2. npm global: <installBase>/npm/node_modules/*/<pkg>/
    { dir: join(installBase, "npm", "node_modules"), source: "npm" },
    // 3. npm dev symlink: <installBase>/extensions/*/<pkg>/
    { dir: join(installBase, "extensions"), source: "npm-dev" },
  ];
  // 4. core 包根（C5⑥ + P5）：agents/workflows 两 kind 都追加在既有 npm 根之后——
  //    同标签多根依注入序扫描 + last-writer-wins，core（随本包依赖分发的新模板）
  //    遮蔽同安装位内旧版残留副本；序位仍在 user 级之上、project 级之下（红线 1）。
  //    [P5] workflows kind 的「刻意不注入」禁区拆除：原顾虑 = <available_workflows>
    //    的 <location> 是 CA2 快照不属豁免范围（红线 8 豁免仅限 agent 角色路径前缀）。
  //    P-C6 实施期核查裁决：CA2 锚定测试为 fixture 输入驱动（不消费运行时路径），
  //    turn 间字节稳定由工厂渲染缓存 + 码点序构造性保证——staged 绝对路径渲染
  //    <location> 不破坏快照稳定性，内置 workflow 因此可列出、路径可派发。
  const coreNpmRoot = corePackageNpmRoot();
  if (coreNpmRoot !== undefined) {
    roots.push({ dir: coreNpmRoot, source: "npm" });
  }
  return roots;
}

/** skills 的 agentDir 派生根。对齐 skill-discovery.ts resolveSkillPath 的两处
 *  推导（<agentDir>/skills + <agentDir>/npm/node_modules）——现状无 npm-dev 根，
 *  刻意不补（避免静默引入新发现源）。 */
function skillRoots(): DiscoveryRoot[] {
  const agentDir = getAgentDir();
  return [
    { dir: join(agentDir, "skills"), source: "user-pi" },
    { dir: join(agentDir, "npm", "node_modules"), source: "npm" },
  ];
}

/**
 * 引擎包发现根（W4 L1 第二通道，设计 §3.4）。打包态主通道 = env
 * TAIJI_AGENT_ENGINE_ROOTS（W9 注入），此处承载 pi 宿主的常规安装路径：
 *   1. 宿主包自身 node_modules——引擎包（<engine>-subagent-cli）作为本包
 *      dependencies 安装位（W9「扩展 package.json 声明引擎包为 dependencies」）；
 *   2. <agentDir>/npm/node_modules——pi npm 安装位（org 分组二层布局由扫描器
 *      下钻覆盖）；
 *   3. <agentDir>/extensions——dev symlink 位（agents kind 同款 npm-dev 根）。
 * 根目录不存在时由扫描器静默跳过（不在此预检）。 */
function engineRoots(): DiscoveryRoot[] {
  const agentDir = getAgentDir();
  const roots: DiscoveryRoot[] = [];
  const selfNodeModules = hostPackageNodeModulesRoot();
  if (selfNodeModules !== undefined) {
    roots.push({ dir: selfNodeModules, source: "npm" });
  }
  roots.push({ dir: join(agentDir, "npm", "node_modules"), source: "npm" });
  roots.push({ dir: join(agentDir, "extensions"), source: "npm-dev" });
  return roots;
}

/** 宿主包（本扩展）node_modules 根：src/host/pi-host.ts 上溯三级 = 包根。
 *  jiti 加载下 import.meta.url 可用（corePackageNpmRoot 同款可靠性先例）；解析失败
 *  降级为不注入并 warn——绝不因根定位失败阻断发现主链。 */
function hostPackageNodeModulesRoot(): string | undefined {
  try {
    const here = fileURLToPath(import.meta.url);
    // src/host/pi-host.ts → src/host → src → 包根
    const packageRoot = dirname(dirname(dirname(here)));
    return join(packageRoot, "node_modules");
  } catch (err) {
    getLogger("pi-host").warn(
      "[pi-host] 宿主包 node_modules 引擎发现根解析失败——dependencies 安装的引擎包可能不可发现",
      { reason: toErrorMessage(err) },
    );
    return undefined;
  }
}

/** pi 宿主 HostServices 实现（扩展初始化最早处经 configureCore 注入）。 */
export function createPiHostServices(): HostServices {
  return {
    // 每次现取 getAgentDir（实例隔离，见文件头）；env 覆盖段与 warn-once 留 core
    // data-dir.ts，壳只返回数据根本身（D2 计划期细化③分段归属）。
    dataRoot(): string {
      return getAgentDir();
    },

    // 桥接到 pi-extension-logger：component 即 extName（复用其 loggerCache 单例
    // 与 appendEntry/文件日志通路），按 level 分派方法，(message, data) 透传。
    log(level: LogLevel, component: string, message: string, data?: unknown): void {
      const logger = getLogger(component);
      if (level === "error") logger.error(message, data);
      else if (level === "warn") logger.warn(message, data);
      else if (level === "info") logger.info(message, data);
      else logger.debug(message, data);
    },

    discoveryRoots(): {
      agents?: DiscoveryRoot[];
      skills?: DiscoveryRoot[];
      workflows?: DiscoveryRoot[];
      engines?: DiscoveryRoot[];
    } {
      return {
        agents: agentDirKindRoots("agents"),
        skills: skillRoots(),
        workflows: agentDirKindRoots("workflows"),
        engines: engineRoots(),
      };
    },

    // [D2 扩展加载显式化] 孙进程扩展路径集（per-host 常量，双形态解析见
    // resolveGrandchildExtensionPaths 注释）。每次调用现解析（P-C2 惰性求值：
    // configureCore 只挂函数引用，取值发生在 core run 派发期）。
    extensionPaths(): string[] {
      return resolveGrandchildExtensionPaths(process.argv);
    },
  };
}

// ── [D2 扩展加载显式化] 孙进程扩展注入源（白名单，双形态） ──

/**
 * 孙进程（subagent 任务子进程）扩展集 = **白名单**：主进程 argv `--extension` 值中
 * 位于「受管三根」的子集（= runtime 下发的 staged/安装受管集），再剔除下方名单内的包。
 *
 * 白名单池判据 = 受管三根（词法判定，权威源 = packages/runtime/src/infra/pi/
 * spawn-markers.ts 的 isStagedMarkerPath——reap 收殓登记用同一判据；extension bundle
 * 不 import runtime，本处自包含镜像，两端口径漂移由 pi-host.test.ts 用例锁定）：
 *   ① 打包资源根   `*.app/Contents/Resources/extensions/`（打包 builtin staged 集）
 *   ② dev 仓库     `apps/electron/resources/extensions`（staged 产物）与
 *                  `extensions/<group>/<pkg>`（源码，分组层恒在故要求 ≥2 层）
 *   ③ dataDir 两子树 `<dataDir>/extensions` 与 `<dataDir>/npm`（settings 安装集）
 * discovery 目录（`<agentDir>/extensions`，pi CLI 生态顺带加载的外挂扩展）构造上
 * 不在三根 → 天然不进孙进程。缺省方向 = **未登记（受管集之外）不继承**。
 *
 * 为什么是白名单不是排除式（2026-10-21/22 真机事故）：排除式（默认继承全集、黑名单
 * 剔除）下，discovery 外挂 opendesign-ipv4 自动继承进孙进程——它把 URL 改写成 IP
 * 字面量，Cloudflare 按 SNI+Host 路由拒之（孙进程的 node 版 pi TLS 握手必败），
 * LLM 请求全部 `Connection error.`。黑名单只拦「已登记的坏」，拦不住尚未登记的
 * 外挂；白名单把缺省方向反转，外挂止步于主进程，进孙进程必须落在受管集内。
 *
 * 剔除名单（池内收窄，只列「孙进程里必然无用或有害」的受管包）：
 * - 交互决策类（plan / canvas / goal）：需要人类在 GUI 裁决，孙进程无人可问，
 *   加载后只会多出挂起等待的工具入口；
 * - 会话管理类（session-manager）：managed session 是主 agent 专属能力，孙进程不得创建或接管；
 * - 定时调度类（scheduler）：定时任务是会话级能力，孙进程生命周期短且一次性。
 *
 * 组成唯一登记处（runtime 侧受管集全量下发、本层三根镜像判定 + 名单收窄，无第二份
 * 判据副本——改剔除项只改此处并同步 pi-host.test.ts 用例，以及 spawn-runner.ts
 * 断言②的 SCHEMA_ENFORCEMENT_EXTENSION_SEGS 同判据两端）。
 *
 * 每条 = 路径段序列（`/`|`\` 分段后连续匹配）。两形态别名（npm staged 布局
 * `@zhushanwen/pi-xxx` 与 dev 源码布局 `extensions/<group>/<pkg>`）都要登记，否则
 * 两条装配路径行为不一致。
 */
const GRANDCHILD_EXCLUDED_PKG_SEGMENTS: readonly (readonly string[])[] = [
  // plan：计划模式需人在审阅条裁决（submit-review 挂起等用户）
  ["@zhushanwen", "pi-plan"],
  ["universal", "plan"],
  // canvas：问题解决画布需人在 overlay 裁决
  ["@zhushanwen", "pi-canvas"],
  ["taiji", "canvas"],
  // goal：目标循环需用户确认
  ["@zhushanwen", "pi-goal"],
  ["universal", "goal"],
  // session-manager：managed session 工具仅限主 agent，孙进程不得继承
  ["@zhushanwen", "pi-session-manager"],
  ["universal", "session-manager"],
  // scheduler：定时任务属主会话能力，孙进程无生命周期承载
  ["@zhushanwen", "pi-scheduler"],
  ["universal", "scheduler"],
];

/** structured-output 包名（包组 peerDep 解析锚点与诊断文案用；匹配判据见排除名单）。 */
const GRANDCHILD_EXTENSION_NPM_PKG = "@zhushanwen/pi-structured-output";

/**
 * 孙进程扩展路径集解析（白名单；argv / peerDep 解析器 / 受管判定基经参数注入，纯函数可测）：
 *   1. taiji 宿主形态：主 pi 进程 argv 的 `--extension` 值中位于受管三根的子集
 *      （= runtime extension-service 下发的 staged/安装受管集），减去剔除名单。该形态
 *      判据 = argv 有 `--extension`（taiji spawn 恒带）。
 *   2. 独立 pi 形态（npm 安装、无 taiji runtime）：从包自身 optional peerDep 解析
 *      structured-output sibling 路径（安装了即解析、未安装则空）。
 * e2e 门：resolveE2eFaux 命中（faux-llm-ext.ts 在盘）时追加进结果末尾——见
 * resolveE2eFauxExtensionPath 注释。双源皆空且无 e2e faux = 空数组（不炸；带
 * schema run 的 fail-fast 属 H3 断言，非本通道职责）。
 */
export function resolveGrandchildExtensionPaths(
  argv: readonly string[],
  resolvePeer: () => string | undefined = resolveStructuredOutputPeer,
  resolveE2eFaux: () => string | undefined = resolveE2eFauxExtensionPath,
  managedDirBase: string = dirname(getAgentDir()),
): string[] {
  const stagedAll = collectExtensionFlagValues(argv);
  // builtin: 旗标（codemode / mcp / tool-search）由 spawn-args 的上游模板单独追加，
  // 不经本函数——这里只处理文件/目录路径。
  const inherited = stagedAll.filter(
    (p) => isManagedExtensionPath(p, managedDirBase) && !isGrandchildExcludedPath(p),
  );
  const e2eFaux = resolveE2eFaux();
  if (inherited.length > 0 || e2eFaux !== undefined) {
    return e2eFaux !== undefined ? [...inherited, e2eFaux] : inherited;
  }
  const peer = resolvePeer();
  return peer !== undefined ? [peer] : [];
}

/**
 * e2e harness 专用的孙进程扩展放行门（faux 层装配）。
 *
 * faux 层（e2e/fixtures/launch-app-real.ts seedFauxDataDir）的孙进程 LLM 演员注入
 * 靠 `<agentDir>/extensions/faux-llm-ext.ts` 自动发现装载——[D2 扩展加载显式化]
 * 孙进程恒 `--no-extensions`（自动发现全关）+ 仅加载本文件白名单集后，该路径被
 * 排除，孙进程报 `Model "faux/..." not found`。faux-llm-ext 是 e2e harness 复制进
 * 临时数据目录的测试 provider 壳（非生产扩展，路径也不经主 pi argv——白名单
 * filter 无法命中，须在此主动解析），故按装配归属放行：
 * 仅 `process.env.TAIJI_E2E === "1"`（e2e harness 独有 env，生产进程无此值——
 * 白名单收窄语义对生产不变）且文件在盘时返回该路径，由
 * resolveGrandchildExtensionPaths 追加进孙进程显式 `--extension` 集。
 */
function resolveE2eFauxExtensionPath(): string | undefined {
  if (process.env.TAIJI_E2E !== "1") return undefined;
  const fauxExtPath = join(getAgentDir(), "extensions", "faux-llm-ext.ts");
  return existsSync(fauxExtPath) ? fauxExtPath : undefined;
}

/** win32 反斜杠归一为斜杠（段链判定统一按 posix 形态做，跨平台一致）。 */
function toSlashPath(value: string): string {
  return value.split("\\").join("/");
}

/**
 * 路径是否落在受管扩展三根之内（白名单池判据；词法判定，不触盘不 realpath）。
 *
 * 自包含镜像 = packages/runtime/src/infra/pi/spawn-markers.ts 的 isStagedMarkerPath
 * （reap 收殓登记同一判据；extension bundle 不 import runtime，故本地复制——两端
 * 段集漂移由 pi-host.test.ts 与 runtime 侧 spawn-markers 测试各自锁定，任一端改
 * 三根口径必须同步另一端）：
 *   ① 打包资源根    `*.app/Contents/Resources/extensions(/|$)`（.app 是目录名后缀，
 *                    段内任意 bundle 名 + 精确段界）；
 *   ②-a dev 资源根  `apps/electron/resources/extensions`（段链精确成界：chain + '/'
 *                    为后代、endsWith(chain) 为根目录自身，防 fake-apps/ 与
 *                    extensionsExtra/ 之类字符串误吸）；
 *   ②-b dev 源码根  `/extensions/<group>/<pkg>`（分组层恒在故要求 extensions 段后
 *                    ≥2 段；用户世界 `.pi/extensions/<pkg>` 无子层天然排除）；
 *   ③ dataDir 两子树 `<dataDir>/extensions` 与 `<dataDir>/npm`（settings 安装集；
 *                    子目录名与 @taiji/shared/paths 的 getExtensionsDir/getNpmDir
 *                    同源）。managedDirBase = dataDir（agentDir 上溯一级——taiji
 *                    spawn 恒注入 PI_CODING_AGENT_DIR=<dataDir>/agent）。
 * 非绝对路径一律 false（无法锚定三根）。原理性极限与 spawn-markers 同款接受：
 * 用户自有仓库的同形三层路径词法上不可区分（其进孙进程的实际前提是它已在主 pi
 * argv 里——即用户显式 --extension 加载过，主进程侧已过同款词法闸）。
 */
function isManagedExtensionPath(value: string, managedDirBase: string): boolean {
  if (!value) return false;
  const normalized = toSlashPath(value);
  if (PACKAGED_APP_EXTENSIONS_RE.test(normalized)) return true;
  if (
    normalized.includes(`${DEV_REPO_EXTENSIONS_CHAIN}/`) ||
    normalized.endsWith(DEV_REPO_EXTENSIONS_CHAIN)
  ) {
    return true;
  }
  if (DEV_SOURCE_EXTENSIONS_RE.test(normalized)) return true;
  return (
    isPathUnderDir(normalized, join(managedDirBase, "extensions")) ||
    isPathUnderDir(normalized, join(managedDirBase, "npm"))
  );
}

/** ① 打包资源根段链（macOS .app bundle 布局；`*.app` 为任意 bundle 名——.app 是目录名后缀）。 */
const PACKAGED_APP_EXTENSIONS_RE = /\/[^/]+\.app\/Contents\/Resources\/extensions(?:\/|$)/;
/** ②-a dev 仓库资源根段链（<repoRoot>/apps/electron/resources/extensions）。 */
const DEV_REPO_EXTENSIONS_CHAIN = "/apps/electron/resources/extensions";
/** ②-b dev 仓库源码根（<repoRoot>/extensions/<group>/<pkg>；判据见 isManagedExtensionPath）。 */
const DEV_SOURCE_EXTENSIONS_RE = /\/extensions\/[^/]+\/[^/]+/;

/** 值（posix 形态）是否位于 root 子树内（root 自身也算命中；双方须同为绝对路径）。 */
function isPathUnderDir(value: string, root: string): boolean {
  if (!value.startsWith("/") || !root.startsWith("/")) return false;
  return value === root || value.startsWith(`${root}/`);
}

/** 路径是否命中孙进程扩展剔除名单：路径段序列包含任一段集的连续匹配
 *  （目录形态与入口文件形态都命中——末尾越界段取 undefined 不等，天然界内；
 *  前缀相似目录如 `pi-plan-lookalike` 因段值不等不误判）。 */
function isGrandchildExcludedPath(p: string): boolean {
  const segs = p.split(/[\\/]/).filter((s) => s.length > 0);
  return GRANDCHILD_EXCLUDED_PKG_SEGMENTS.some((wanted) =>
    segs.some((_, i) => wanted.every((w, j) => segs[i + j] === w)),
  );
}

/**
 * 独立形态回退源：optional peerDep sibling 解析（package.json 锚点 → 包根目录）。
 * 解析失败（未安装 / 布局异常）= undefined，不炸——空集回退。
 */
function resolveStructuredOutputPeer(): string | undefined {
  try {
    const require = createRequire(import.meta.url);
    return dirname(require.resolve(`${GRANDCHILD_EXTENSION_NPM_PKG}/package.json`));
  } catch (err) {
    getLogger("pi-host").debug(
      "[pi-host] structured-output optional peerDep 未解析（独立形态未安装，孙进程扩展集回退空）",
      { reason: toErrorMessage(err) },
    );
    return undefined;
  }
}

/**
 * 从 argv 提取 `--extension` / `-e` 的全部值（等号与空格两种形式；自旧
 * mirrorMainProcessFlags 的解析规则精简迁移——该镜像机制已废弃，此处只取
 * extension 值，布尔镜像侧不再透传）。
 *
 * 有值 flag 表（跳过其他 flag 的值时不误吃）与 MF-7a 判定（`--extension` 后跟
 * `--` 开头 token 不吃值）逐字保留原语义——解析坑防回归见 pi-host.test.ts
 * 解析用例（--skill 值跳过 / 真 flag 不吃值 / 单 - 路径是值）；
 * spawn-args.test.ts 历史族已随镜像退役换代。
 */
const ARGV_VALUED_FLAGS = new Set<string>([
  "--extension", "-e",
  "--skill",
  // g4-allow: argv 有值 flag 解析词表（跳过非 extension flag 的值防误吃），非模型引用拼装
  "--model", "--system-prompt", "--append-system-prompt", // g4-allow: 同上——解析词表成员，非拼装
  "--tools", "-t", "--exclude-tools", "-xt",
  "--fork", "--session-dir", "--mode",
  "--thinking", "--models",
]);

/** argv 中 flag 起始索引：argv[0]=runtime，argv[1]=binary 路径。 */
const ARGV_FLAG_START = 2;

/**
 * taiji 宿主注入态判据（P5 D4-2 扫描从根源修复；形态判据复用 H2 先例）：主 pi 进程
 * argv 含 --extension/-e 值即 taiji spawn（runtime 恒带 staged 全量集下发的
 * --extension；独立 pi 经 settings 清单加载扩展，argv 无该 flag）。
 * 与 resolveGrandchildExtensionPaths 的白名单收窄是两个决策——此处只做形态判定
 * （决定扫描根指向），不做白名单（白名单只约束孙进程扩展集）。
 */
function isTaijiHostInjected(argv: readonly string[] = process.argv): boolean {
  return collectExtensionFlagValues(argv).length > 0;
}

function collectExtensionFlagValues(argv: readonly string[]): string[] {
  const values: string[] = [];
  const flagArgs = argv.length > ARGV_FLAG_START ? argv.slice(ARGV_FLAG_START) : [];
  for (let i = 0; i < flagArgs.length; i++) {
    const tok = flagArgs[i];
    const eqMatch = /^(--extension|-e)=(.*)$/.exec(tok);
    if (eqMatch !== null) {
      if (eqMatch[2]) values.push(eqMatch[2]);
      continue;
    }
    if (tok === "--extension" || tok === "-e") {
      const next = flagArgs[i + 1];
      // 单 `-` 开头的合法路径不是 flag（原 MF-7a）；`--` 开头是真 flag，不吃值
      if (next !== undefined && !next.startsWith("--") && next.length > 0) {
        values.push(next);
        i++;
      }
      continue;
    }
    if (ARGV_VALUED_FLAGS.has(tok)) {
      i++;
      continue;
    }
  }
  return values;
}

/**
 * pi 侧通知域窄端口实现（configureNotifyDomain 注入）。zsw 壳不注入本端口
 * （其完成通知走 HostServices.notify，P2 落地）。
 *
 * [F1 形态升级] 跨 session 残留过滤基准（W4 读侧过滤②）不走 factory 定型——本装配
 * 在扩展模块加载时执行一次，session id 逐 session 变化（session_start 每次更新），
 * factory 参数表达不了 per-call 基准；且生产装配点从未传参（注释声称的防御实际
 * 缺基准）。现形态 = core 端口契约第二参（NotifyDomainPorts.countActiveFromEntries
 * 的 opts）per-call 透传，基准由 core 读侧按「被读 entries 所属 session」提供
 * （session-pending.ts 读 pi session 文件首行 SessionHeader.id）——fork 继承的父级
 * 注册残留不进后代判定差集，防御真实生效。
 */
export function createPiNotifyDomainPorts(): NotifyDomainPorts {
  return {
    // pi 真函数返回 CountActiveResult，core 契约只读 .count——壳侧拆数值。
    // [W4 读侧过滤② / F1] per-call 基准透传差集口径（缺省 undefined = 不过滤，
    // 向后兼容：无基准的调用方零改动行为不变）。
    countActiveFromEntries(entries: unknown[], opts?: { currentSessionId?: string }): number {
      return countActiveFromEntries(entries, { currentSessionId: opts?.currentSessionId }).count;
    },

    // 投递端口槽访问器直传本体（结构兼容论证见文件头）；不经包装避免多一层间接面。
    getDeliveryPort,
  };
}
