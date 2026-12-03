// 页面开关单一映射：扁平 pageXxx 优先，其次页面分组的 enabled，最后按页面默认值。
// middleware 派生 pages、getSiteConfig 读取 pages、导航栏过滤都必须走这里，
// 避免三处各自维护映射后出现「后台关闭但导航仍显示」的分歧。
import type { SiteConfig } from "../../../src/types/siteConfig";

export type PageFlagKey = keyof SiteConfig["pages"];

interface PageFlagDef {
	key: PageFlagKey;
	flatKey: string;
	defaultEnabled: boolean;
}

const PAGE_FLAG_DEFS: readonly PageFlagDef[] = [
	{ key: "friends", flatKey: "pageFriends", defaultEnabled: true },
	{ key: "guestbook", flatKey: "pageGuestbook", defaultEnabled: true },
	{ key: "dynamic", flatKey: "pageDynamic", defaultEnabled: true },
	{ key: "gallery", flatKey: "pageGallery", defaultEnabled: true },
	{ key: "booknav", flatKey: "pageBooknav", defaultEnabled: true },
	{ key: "bilibili", flatKey: "pageBilibili", defaultEnabled: true },
	{ key: "bangumi", flatKey: "pageBangumi", defaultEnabled: false },
	{ key: "vndb", flatKey: "pageVndb", defaultEnabled: false },
	{ key: "mal", flatKey: "pageMal", defaultEnabled: true },
	{ key: "sponsor", flatKey: "pageSponsor", defaultEnabled: true },
];

const DEF_BY_KEY = new Map(PAGE_FLAG_DEFS.map((def) => [def.key, def]));

function flatFlag(
	settings: Record<string, unknown>,
	key: string,
): boolean | undefined {
	const value = settings[key];
	if (typeof value === "boolean") return value;
	// 兼容历史 D1 里以字符串存下的布尔值（与 shared/config/runtime/helpers.bool 同口径）
	if (value === "true") return true;
	if (value === "false") return false;
	return undefined;
}

function groupEnabled(
	settings: Record<string, unknown>,
	key: string,
): boolean | undefined {
	const group = settings[key];
	if (!group || typeof group !== "object") return undefined;
	const enabled = (group as { enabled?: unknown }).enabled;
	return typeof enabled === "boolean" ? enabled : undefined;
}

function resolveOne(
	def: PageFlagDef,
	settings: Record<string, unknown>,
): boolean {
	const flat = flatFlag(settings, def.flatKey);
	if (typeof flat === "boolean") return flat;
	const grouped = groupEnabled(settings, def.key);
	if (typeof grouped === "boolean") return grouped;
	return def.defaultEnabled;
}

export function resolvePageFlags(
	settings: Record<string, unknown>,
): SiteConfig["pages"] {
	const pages = {} as Record<PageFlagKey, boolean>;
	for (const def of PAGE_FLAG_DEFS) {
		pages[def.key] = resolveOne(def, settings);
	}
	return pages as SiteConfig["pages"];
}

/** 导航栏按 pageKey 判断；未知 pageKey 仍按既有语义回退为启用。 */
export function isPageFlagEnabled(
	pageKey: string,
	settings: Record<string, unknown>,
): boolean {
	const def = DEF_BY_KEY.get(pageKey as PageFlagKey);
	if (!def) return groupEnabled(settings, pageKey) ?? true;
	return resolveOne(def, settings);
}
