import {
	allDomainsCacheVersion,
	CACHE_DOMAINS,
	type CacheDomain,
	type CacheVersions,
} from "../../src/lib/htmlCacheKey";
import type { CloudflareEnv } from "../../types/env";
import { runDbBatch } from "../utils/dbBatch";

export const SETTING_GROUPS = [
	"basic",
	"panel",
	"profile",
	"theme",
	"nav",
	"post",
	"sidebar",
	"hitokoto",
	"font",
	"comment",
	"cover",
	"music",
	"mermaid",
	"dynamic",
	"friends",
	"gallery",
	"bilibili",
	"sponsor",
	"vndb",
	"myanimelist",
	"bangumi",
	"bookmarks",
	"effects",
	"announcement",
	"footer",
	"ads",
	"license",
	"plantuml",
	"expressiveCode",
	"analytics",
] as const;
export type SettingGroup = (typeof SETTING_GROUPS)[number];

export type SettingsMap = Partial<
	Record<SettingGroup, Record<string, unknown>>
>;

async function readAllFromD1(env: CloudflareEnv): Promise<SettingsMap> {
	const rows = await env.DB.prepare(
		"SELECT key, value FROM site_settings",
	).all<{ key: string; value: string }>();
	const out: SettingsMap = {};
	for (const row of rows.results ?? []) {
		if (row.key.startsWith("__firedre_")) continue;
		const group = groupOfKey(row.key);
		try {
			out[group] = { ...(out[group] ?? {}), ...JSON.parse(row.value) };
		} catch (e) {
			console.warn(`[settings] 设置值 JSON 解析失败 key=${row.key}`, e);
		}
	}
	return out;
}

// 每域一行版本号；前缀 __firedre_ 已被 readAllFromD1 跳过，不会混进设置分组
const VERSION_KEY_PREFIX = "__firedre_version_";
const BUMP_VERSION_SQL = `
	INSERT INTO site_settings (key, value, updated_at)
	VALUES (?, '1', datetime('now'))
	ON CONFLICT(key) DO UPDATE SET
		value = CAST(value AS INTEGER) + 1,
		updated_at = datetime('now')
`;
const VERSION_CACHE_TTL_MS = 3000;
const versionCacheScope = globalThis as {
	__FIREDRE_VER_CACHE__?: { value: CacheVersions; at: number };
};

function emptyVersions(): CacheVersions {
	const out = {} as CacheVersions;
	for (const domain of CACHE_DOMAINS) out[domain] = "0";
	return out;
}

async function readVersions(env: CloudflareEnv): Promise<CacheVersions> {
	const out = emptyVersions();
	try {
		const { results } = await env.DB.prepare(
			`SELECT key, value FROM site_settings WHERE key GLOB '${VERSION_KEY_PREFIX}*'`,
		).all<{ key: string; value: string }>();
		for (const row of results ?? []) {
			const domain = row.key.slice(VERSION_KEY_PREFIX.length) as CacheDomain;
			if (row.value && CACHE_DOMAINS.includes(domain)) out[domain] = row.value;
		}
	} catch (e) {
		// 首次访问建表前或 D1 故障：全 0 版本，等价于弱缓存失效（TTL 兜底）
		console.warn("[settings] 内容版本读取失败", e);
	}
	return out;
}

export async function getContentVersionsCached(
	env: CloudflareEnv,
): Promise<CacheVersions> {
	const cached = versionCacheScope.__FIREDRE_VER_CACHE__;
	if (cached && Date.now() - cached.at < VERSION_CACHE_TTL_MS)
		return cached.value;
	const value = await readVersions(env);
	versionCacheScope.__FIREDRE_VER_CACHE__ = { value, at: Date.now() };
	return value;
}

/** 整站版本（任一域变更即变）：整站级缓存（API JSON / sitemap / 渲染缓存）的失效依据。 */
export async function getSettingsVersion(env: CloudflareEnv): Promise<string> {
	return allDomainsCacheVersion(await readVersions(env));
}

export async function getSettingsVersionCached(
	env: CloudflareEnv,
): Promise<string> {
	return allDomainsCacheVersion(await getContentVersionsCached(env));
}

/**
 * 内容版本递增。domains 省略 = 全部域失效（用于跨域写入或页面归属不明的表）。
 * 递增失败只影响前台缓存失效的即时性（延迟到下一次成功 bump 或 TTL 兜底），
 * 不得让已成功的主写返回失败：无幂等键的创建接口重试会产生重复行。
 * 失败时版本号未变，isolate 版本缓存保持有效，故不清空。
 */
export async function bumpContentVersion(
	env: CloudflareEnv,
	domains: readonly CacheDomain[] = CACHE_DOMAINS,
): Promise<void> {
	try {
		await runDbBatch(
			env.DB,
			domains.map((domain) =>
				env.DB.prepare(BUMP_VERSION_SQL).bind(`${VERSION_KEY_PREFIX}${domain}`),
			),
		);
		versionCacheScope.__FIREDRE_VER_CACHE__ = undefined;
	} catch (e) {
		console.warn(
			"[settings] 内容版本递增失败，前台缓存将延迟失效（主写不受影响）",
			e,
		);
	}
}

function groupOfKey(key: string): SettingGroup {
	return SETTING_GROUPS.includes(key as SettingGroup)
		? (key as SettingGroup)
		: "basic";
}

export async function getAllSettings(env: CloudflareEnv): Promise<SettingsMap> {
	return readAllFromD1(env);
}

export async function getSettingsGroup(
	env: CloudflareEnv,
	group: SettingGroup,
): Promise<Record<string, unknown>> {
	const row = await env.DB.prepare(
		"SELECT value FROM site_settings WHERE key = ?",
	)
		.bind(group)
		.first<{ value: string }>();
	if (!row) return {};
	try {
		return JSON.parse(row.value) as Record<string, unknown>;
	} catch {
		return {};
	}
}

export async function saveSettingsGroups(
	env: CloudflareEnv,
	groups: Partial<Record<SettingGroup, Record<string, unknown>>>,
): Promise<void> {
	const entries = Object.entries(groups) as [
		SettingGroup,
		Record<string, unknown>,
	][];
	if (entries.length === 0) return;

	// 合并下沉到 SQL：json_patch 递归合并现有值与传入值，避免部分更新清空同组其余字段（含嵌套子字段/跨编辑器保全），且原子无额外读
	const sql = `
		INSERT INTO site_settings (key, value, updated_at)
		VALUES (?, json(?), datetime('now'))
		ON CONFLICT(key) DO UPDATE SET
			value = json_patch(value, ?),
			updated_at = datetime('now')
	`;

	const db = env.DB as unknown as {
		batch?: (stmts: { run(): Promise<unknown> }[]) => Promise<unknown>;
		prepare(sql: string): {
			bind(...args: unknown[]): { run(): Promise<unknown> };
		};
	};
	if (typeof db.batch === "function") {
		await db.batch(
			entries.map(([group, data]) => {
				const payload = JSON.stringify(data);
				return db.prepare(sql).bind(group, payload, payload);
			}),
		);
	} else {
		// 本地 dev 垫片：无 batch()，逐组写（KV 全量同步仍只做一次）
		for (const [group, data] of entries) {
			const payload = JSON.stringify(data);
			await db.prepare(sql).bind(group, payload, payload).run();
		}
	}

	await bumpContentVersion(env, ["settings"]);
}

export async function saveSettingsGroup(
	env: CloudflareEnv,
	group: SettingGroup,
	data: Record<string, unknown>,
): Promise<void> {
	await saveSettingsGroups(env, { [group]: data });
}

/**
 * locals.settings 的运行时真实形状（= mergeSettings 输出，见 server/settings/merge.ts）：
 *  1) 分组对象：键为 SETTING_GROUPS（basic/panel/sponsor/...）；
 *  2) 非冲突扁平标量：由各组字段铺平（组名键、跨组重名键、空值不铺）；
 *  3) pages：basic.pageXxx → 页面开关布尔映射（middleware 生成）。
 * D1 与默认值均为未校验 JSON，故字段值统一为 unknown，由各 getXxxConfig(locals) 收敛成类型化配置。
 */
export type SettingsView = {
	[G in SettingGroup]?: Record<string, unknown>;
} & {
	pages?: Record<string, unknown>;
	[key: string]: Record<string, unknown> | unknown;
};

export interface SettingsShape {
	title?: string;
	description?: string;
	siteUrl?: string;
	avatar?: string;
	hue?: number;
	music?: {
		enabled?: boolean;
		url?: string;
		name?: string;
		showInNavbar?: boolean;
		showInSidebar?: boolean;
	};
	effects?: {
		sakura?: boolean;
		waves?: boolean;
		gradient?: boolean;
	};
	comment?: { enabled?: boolean; type?: string };
	license?: { enabled?: boolean; type?: string; url?: string };
	analytics?: {
		googleAnalyticsId?: string;
		microsoftClarityId?: string;
		umamiId?: string;
		umamiUrl?: string;
	};
	ads?: { enabled?: boolean; adSenseId?: string; customCode?: string };
	defaultMode?: string;
	pageWidth?: number;
	categoryStyle?: string;
	tagStyle?: string;
	cardBorder?: boolean;
	cardFollowTheme?: boolean;
}
