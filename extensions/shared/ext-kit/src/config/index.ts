// @zhushanwen/pi-ext-kit/config —— 泛型配置读写（mtime+size 双 key 缓存 + 原子写）、旧配置迁移
// 与扩展子开关快照读取（<dataDir>/extension-features.json）。
export { getConfigPath, loadConfig, saveConfig, clearConfigCache } from "./config.ts";
export { migrateLegacyConfig } from "./migrate.ts";
export {
	readExtensionFeatures,
	isFeatureEnabled,
	_resetExtensionFeaturesCacheForTest,
	ExtensionFeaturesFileError,
	type ExtensionFeaturesSnapshot,
} from "./extension-features.ts";
