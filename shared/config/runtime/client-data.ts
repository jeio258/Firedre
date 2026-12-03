// 客户端内联数据唯一入口。
// Layout 把设置与词典序列化成 <script type="application/json"> 节点，运行期更新写回节点文本；
// 所有读取方一律走这里，不再各自读取 window 全局。

import { settingsDefaults } from "../settings-defaults";
import type { SettingsLike } from "./helpers";

const CACHE = new Map<string, unknown>();
const VERSION = new Map<string, number>();

export const SETTINGS_NODE_ID = "firedre-settings";
export const I18N_NODE_ID = "firedre-i18n";

function nodeOf(id: string): HTMLElement | null {
	if (typeof document === "undefined") return null;
	return document.getElementById(id);
}

/** 读取并缓存内联数据；节点缺失或内容损坏返回 null（调用方按缺省处理）。 */
export function readClientData<T>(id: string): T | null {
	if (CACHE.has(id)) return CACHE.get(id) as T | null;
	const el = nodeOf(id);
	if (!el) return null;
	try {
		const value = JSON.parse(el.textContent || "") as T;
		CACHE.set(id, value);
		return value;
	} catch {
		return null;
	}
}

/** 运行期更新：写回节点文本并递增版本，读方据版本感知变化。 */
export function writeClientData(id: string, value: unknown): void {
	CACHE.set(id, value);
	VERSION.set(id, (VERSION.get(id) ?? 0) + 1);
	const el = nodeOf(id);
	if (el) el.textContent = JSON.stringify(value);
}

/**
 * 差量 + 默认值 → 完整设置。数组整体替换、对象递归合并、标量覆盖。
 * Layout 与 /api/settings/client 下发的都是差量，读取方只走这里，避免各自实现合并。
 */
export function mergeWithDefaults<T>(diff: unknown, defaults: unknown): T {
	if (Array.isArray(diff) || diff === null || typeof diff !== "object") {
		return (diff === undefined ? defaults : diff) as T;
	}
	const base = (defaults ?? {}) as Record<string, unknown>;
	const out: Record<string, unknown> = { ...base };
	for (const [key, value] of Object.entries(diff as Record<string, unknown>)) {
		out[key] = mergeWithDefaults(value, base[key]);
	}
	return out as T;
}

let settingsCache: { version: number; value: SettingsLike } | null = null;

/** 客户端设置（差量与默认值合并后）：版本变化才重新合并。 */
export function readClientSettings(): SettingsLike {
	const version = clientDataVersion(SETTINGS_NODE_ID);
	if (settingsCache && settingsCache.version === version)
		return settingsCache.value;
	const diff = readClientData<Record<string, unknown>>(SETTINGS_NODE_ID) ?? {};
	const value = mergeWithDefaults<SettingsLike>(diff, settingsDefaults);
	settingsCache = { version, value };
	return value;
}

/** 数据的变更代数：同一 id 每次 write 递增，用于判断是否需要重新解析派生值。 */
export function clientDataVersion(id: string): number {
	return VERSION.get(id) ?? 0;
}
