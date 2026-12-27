// @zhushanwen/pi-ext-kit/config —— 泛型配置读写（mtime+size 双 key 缓存 + 原子写）与旧配置迁移。
export { getConfigPath, loadConfig, saveConfig, clearConfigCache } from "./config.ts";
export { migrateLegacyConfig } from "./migrate.ts";
