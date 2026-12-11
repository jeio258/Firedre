// 设置核心链路：合并、清空落库、敏感脱敏、客户端下发白名单。
// 合并自 settings-merge / settings-clear / settings-sensitive / client-settings 四个文件。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { transformSync } from "esbuild";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
	mergeSettings,
	normalizeSettingValue,
} from "../../server/settings/merge";
import {
	redactSensitive,
	SENSITIVE_SETTING_KEY,
} from "../../server/settings/sensitive";
import { saveSettingsGroups } from "../../server/settings/service";
import { settingsDefaults } from "../../shared/config/settings-defaults";
import {
	type Field,
	GROUPS,
} from "../../src/components/admin/adminSettingsSchema/index";
import { toClientSettings } from "../../src/utils/client-settings";
import { makeD1 } from "../helpers/d1";
import { applyMigrations } from "../helpers/migrations";

const COMPONENT_PATH = join(
	process.cwd(),
	"src/components/admin/AdminSettings.svelte",
);
const COMPONENT_SOURCE = readFileSync(COMPONENT_PATH, "utf8");

/** 从 Svelte 源码里取出函数体（大括号配对）：护栏锁的是上线实现，不是测试里复制的副本 */
function extractFn(name: string): string {
	const start = COMPONENT_SOURCE.indexOf(`function ${name}(`);
	if (start < 0)
		throw new Error(
			`AdminSettings.svelte 中找不到函数 ${name}（如已重命名/内联，请同步本清空语义护栏）`,
		);
	const bodyStart = COMPONENT_SOURCE.indexOf(
		"{",
		COMPONENT_SOURCE.indexOf(")", start),
	);
	let depth = 0;
	for (let i = bodyStart; i < COMPONENT_SOURCE.length; i++) {
		if (COMPONENT_SOURCE[i] === "{") depth++;
		else if (COMPONENT_SOURCE[i] === "}") {
			depth--;
			if (depth === 0) return COMPONENT_SOURCE.slice(start, i + 1);
		}
	}
	throw new Error(`AdminSettings.svelte 函数 ${name} 的大括号不配对`);
}

// 组件脚本是 TS，去掉类型后可直接执行，从而验证「组件怎么判定清空」与「落库结果」是同一条链路
function loadClearedValue(): (
	group: string,
	field: Field,
	current: unknown,
) => unknown {
	const { code } = transformSync(
		`${extractFn("emptyObjectPatch")}\n${extractFn("clearedValue")}\nexport { clearedValue };`,
		{ loader: "ts", format: "cjs" },
	);
	const mod: { exports: { clearedValue?: unknown } } = { exports: {} };
	new Function("module", "exports", "defaultsJson", code)(
		mod,
		mod.exports,
		settingsDefaults,
	);
	const fn = mod.exports.clearedValue;
	if (typeof fn !== "function")
		throw new Error("AdminSettings.svelte 的 clearedValue 未正确导出");
	return fn as (group: string, field: Field, current: unknown) => unknown;
}

const clearedValue = loadClearedValue();

const defaultsOf = (group: string, name: string): unknown =>
	(settingsDefaults as unknown as Record<string, Record<string, unknown>>)[
		group
	]?.[name];

const fieldOf = (group: string, name: string): Field => {
	const g = GROUPS.find((x) => x.key === group);
	const f = g?.fields.find((x) => x.name === name);
	if (!f) throw new Error(`schema 中找不到字段 ${group}.${name}`);
	return f;
};

const ALL_FIELDS = GROUPS.flatMap((g) =>
	g.fields.map((field) => ({ group: g.key, field })),
);

/** 复刻 AdminSettings.save() 的清空替换步骤（判定本身调用组件真实函数） */
function uiPayload(
	groupKey: string,
	data: Record<string, unknown>,
	baseline: Record<string, Record<string, unknown>> = {},
): Record<string, unknown> {
	const group = GROUPS.find((g) => g.key === groupKey);
	if (!group) throw new Error(`schema 中找不到分组 ${groupKey}`);
	const payload = { ...data };
	for (const f of group.fields) {
		if (!(f.name in payload)) continue;
		const v = payload[f.name];
		const cleared =
			v === "" || v == null || (typeof v === "number" && !Number.isFinite(v));
		if (cleared) {
			const source = v === "" ? (baseline[groupKey]?.[f.name] ?? v) : v;
			const next = clearedValue(groupKey, f, source);
			if (next !== undefined) payload[f.name] = next;
		}
	}
	return payload;
}

let db: DatabaseSync;
const env = () => ({ DB: makeD1(db) }) as never;

function seed(group: string, value: Record<string, unknown>): void {
	db.prepare(
		`INSERT INTO site_settings (key, value, updated_at)
		 VALUES (?, ?, datetime('now'))
		 ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
	).run(group, JSON.stringify(value));
}

function stored(group: string): Record<string, unknown> | undefined {
	const row = db
		.prepare("SELECT value FROM site_settings WHERE key = ?")
		.get(group) as { value: string } | undefined;
	return row ? (JSON.parse(row.value) as Record<string, unknown>) : undefined;
}

beforeAll(() => {
	db = new DatabaseSync(":memory:");
	applyMigrations(db);
});

beforeEach(() => {
	db.exec("DELETE FROM site_settings");
});

describe("normalizeSettingValue", () => {
	it("should parse valid JSON arrays", () => {
		expect(normalizeSettingValue('["a", "b"]')).toEqual(["a", "b"]);
	});

	it("should parse valid JSON objects", () => {
		expect(normalizeSettingValue('{"key": "value"}')).toEqual({ key: "value" });
	});

	it("should return non-JSON strings as-is", () => {
		expect(normalizeSettingValue("hello world")).toBe("hello world");
		expect(normalizeSettingValue("123")).toBe("123");
		expect(normalizeSettingValue("true")).toBe("true");
	});

	it("should handle invalid JSON gracefully", () => {
		expect(normalizeSettingValue("[invalid")).toBe("[invalid");
		expect(normalizeSettingValue("{missing quotes}")).toBe("{missing quotes}");
	});
});

describe("mergeSettings（middleware 真实合并逻辑）", () => {
	const groupNames = new Set<string>(["basic", "theme", "nav"]);

	const defaults = {
		basic: {
			title: "Firefly",
			subtitle: "Demo site",
			hue: 165,
		},
		theme: {
			mode: "banner",
			playerEnable: true,
		},
	};

	it("should use defaults when no DB settings", () => {
		const result = mergeSettings(defaults, {}, groupNames) as Record<
			string,
			Record<string, unknown>
		>;
		expect(result.basic).toEqual({
			title: "Firefly",
			subtitle: "Demo site",
			hue: 165,
		});
		expect(result.theme).toEqual({ mode: "banner", playerEnable: true });
	});

	it("should override defaults with DB settings", () => {
		const db = { basic: { title: "My Custom Blog", hue: 200 } };
		const result = mergeSettings(defaults, db, groupNames) as Record<
			string,
			Record<string, unknown>
		>;
		expect(result.basic?.title).toBe("My Custom Blog");
		expect(result.basic?.hue).toBe(200);
		expect(result.basic?.subtitle).toBe("Demo site"); // unchanged
	});

	it("should not let empty strings override defaults (flat)", () => {
		const db = { basic: { title: "" } };
		const result = mergeSettings(defaults, db, groupNames) as Record<
			string,
			unknown
		>;
		expect(result.title).toBe("Firefly");
	});

	it("should parse JSON strings from DB", () => {
		const db = { nav: { navItems: '[{"name":"Home","url":"/"}]' } };
		const result = mergeSettings({}, db, groupNames) as Record<
			string,
			Record<string, unknown>
		>;
		expect(result.nav?.navItems).toEqual([{ name: "Home", url: "/" }]);
	});

	it("should merge nested groups correctly", () => {
		const db = {
			basic: { title: "Updated" },
			theme: { mode: "gradient" },
		};
		const result = mergeSettings(defaults, db, groupNames) as Record<
			string,
			Record<string, unknown>
		>;
		expect(result.basic?.title).toBe("Updated");
		expect(result.theme?.mode).toBe("gradient");
		expect(result.theme?.playerEnable).toBe(true); // default preserved
	});

	it("should skip DB keys that collide with group names (flat pollution)", () => {
		const db = { basic: { theme: "hacked", title: "ok" } };
		const result = mergeSettings(defaults, db, groupNames) as Record<
			string,
			unknown
		>;
		expect(result.theme).toEqual({ mode: "banner", playerEnable: true });
		expect(result.title).toBe("ok");
	});

	it("should skip keys defined in multiple default groups (conflicted flat keys)", () => {
		const conflicting = {
			alpha: { shared: "a", onlyA: 1 },
			beta: { shared: "b" },
		};
		const db = { alpha: { shared: "from-db" } };
		const result = mergeSettings(conflicting, db, new Set(["alpha", "beta"]));
		expect(result.shared).toBeUndefined();
	});
});

describe("清空判定：按字段类型给出落库值（组件真实实现）", () => {
	it("文本类（text/textarea）保留空串本身，不替换", () => {
		expect(
			clearedValue("basic", fieldOf("basic", "title"), ""),
		).toBeUndefined();
		expect(
			clearedValue("basic", fieldOf("basic", "description"), ""),
		).toBeUndefined();
	});

	it("数字类回落该组默认值（清空后 UI 值是 NaN）", () => {
		expect(
			clearedValue("theme", fieldOf("theme", "overlayBlur"), Number.NaN),
		).toBe(10);
		expect(clearedValue("basic", fieldOf("basic", "hue"), Number.NaN)).toBe(
			165,
		);
	});

	it("列表类给出空数组（json_patch 对数组整体替换）", () => {
		expect(clearedValue("profile", fieldOf("profile", "links"), "")).toEqual(
			[],
		);
	});

	it("对象类给出「全 null 键」补丁（空对象对 json_patch 是无操作）", () => {
		const patch = clearedValue(
			"bookmarks",
			fieldOf("bookmarks", "favicon"),
			JSON.stringify({ enabled: true, api: "https://a.favicon.im/{domain}" }),
		) as Record<string, unknown>;
		expect(Object.keys(patch).sort()).toEqual(["api", "enabled"]);
		expect(Object.values(patch).every((v) => v === null)).toBe(true);

		const fromObject = clearedValue(
			"cover",
			fieldOf("cover", "randomCoverImage"),
			{ enable: true, apis: ["https://x"] },
		) as Record<string, unknown>;
		expect(Object.keys(fromObject).sort()).toEqual(["apis", "enable"]);
		expect(Object.values(fromObject).every((v) => v === null)).toBe(true);
	});

	it("布尔/下拉不做「清空」替换（开关只切真假、下拉只选值）", () => {
		expect(
			clearedValue("theme", fieldOf("theme", "playerEnable"), false),
		).toBeUndefined();
		expect(
			clearedValue("basic", fieldOf("basic", "defaultMode"), ""),
		).toBeUndefined();
	});

	it("schema 全部字段都被判定逻辑覆盖（类型集合变化必须复核本护栏）", () => {
		const types = [
			...new Set(ALL_FIELDS.map(({ field }) => field.type)),
		].sort();
		// json / password 类型存在但当前无字段：新增即需在此显式评估清空语义
		expect(types).toEqual([
			"boolean",
			"number",
			"records",
			"select",
			"text",
			"textarea",
		]);
		for (const { group, field } of ALL_FIELDS) {
			const next = clearedValue(group, field, "");
			if (field.type === "text" || field.type === "textarea")
				expect(next, `${group}.${field.name}`).toBeUndefined();
			else if (field.type === "boolean" || field.type === "select")
				expect(next, `${group}.${field.name}`).toBeUndefined();
			else if (field.type === "number") {
				expect(typeof next, `${group}.${field.name}`).toBe("number");
				expect(next, `${group}.${field.name}`).toBe(
					defaultsOf(group, field.name),
				);
			} else if (field.type === "records") {
				if ((field.objectFields?.length ?? 0) > 0) {
					const patch = next as Record<string, unknown>;
					expect(
						Object.keys(patch).length,
						`${group}.${field.name}`,
					).toBeGreaterThan(0);
					expect(
						Object.values(patch).every((v) => v === null),
						`${group}.${field.name}`,
					).toBe(true);
				} else expect(next, `${group}.${field.name}`).toEqual([]);
			}
		}
	});

	it("每个数字字段都有可回落的数字默认值（含符号/小数，无 null 降级）", () => {
		const numbers = ALL_FIELDS.filter(({ field }) => field.type === "number");
		expect(numbers.length).toBeGreaterThan(0);
		const missing = numbers
			.filter(({ group, field }) => {
				const def = defaultsOf(group, field.name);
				return typeof def !== "number" || !Number.isFinite(def);
			})
			.map(({ group, field }) => `${group}.${field.name}`);
		expect(missing).toEqual([]);
	});
});

describe("落库结果：清空后旧值确实被覆盖（saveSettingsGroups + D1 桩）", () => {
	it('列表字段：已有 ["a","b"]，提交 [] → 落库 []', async () => {
		seed("profile", {
			name: "保留我",
			links: [
				{
					name: "qq",
					icon: "fa7-brands:qq",
					url: "https://qm.qq.com",
					showName: false,
				},
				{
					name: "GitHub",
					icon: "fa7-brands:github",
					url: "https://github.com",
					showName: false,
				},
			],
		});
		await saveSettingsGroups(env(), {
			profile: uiPayload("profile", { links: "" }),
		});
		const row = stored("profile");
		expect(row?.links).toEqual([]);
		expect(Array.isArray(row?.links)).toBe(true);
		expect(row?.name).toBe("保留我");
	});

	it('对象字段（旧值是 JSON 字符串）：已有 {"enable":true,...}，提交清空 → 落库 {}', async () => {
		const old = JSON.stringify({ enable: true, apis: ["https://x"] });
		seed("cover", { enableInPost: true, randomCoverImage: old });
		await saveSettingsGroups(env(), {
			cover: uiPayload(
				"cover",
				{ randomCoverImage: "" },
				{
					cover: { randomCoverImage: old },
				},
			),
		});
		const row = stored("cover");
		expect(row?.randomCoverImage).toEqual({});
		expect(Array.isArray(row?.randomCoverImage)).toBe(false);
		expect(row?.enableInPost).toBe(true);
	});

	it("对象字段（旧值是对象、且缺省键）：提交清空 → 落库 {}", async () => {
		seed("bookmarks", { favicon: { enabled: true }, title: "导航" });
		await saveSettingsGroups(env(), {
			bookmarks: uiPayload(
				"bookmarks",
				{ favicon: "" },
				{
					bookmarks: { favicon: { enabled: true } },
				},
			),
		});
		const row = stored("bookmarks");
		expect(row?.favicon).toEqual({});
		expect(row?.title).toBe("导航");
	});

	it("对象字段（旧值不存在）：提交清空 → 落库 {}（不残留占位键）", async () => {
		seed("bookmarks", { title: "导航" });
		await saveSettingsGroups(env(), {
			bookmarks: uiPayload("bookmarks", { favicon: "" }),
		});
		expect(stored("bookmarks")?.favicon).toEqual({});
	});

	it("数字字段：已有 30，清空 → 落库该组默认值 10", async () => {
		seed("theme", { overlayBlur: 30, playerEnable: true });
		await saveSettingsGroups(env(), {
			theme: uiPayload("theme", { overlayBlur: Number.NaN }),
		});
		const row = stored("theme");
		expect(row?.overlayBlur).toBe(10);
		expect(row?.overlayBlur).toBe(defaultsOf("theme", "overlayBlur"));
		expect(row?.playerEnable).toBe(true);
	});

	it("数字字段：全部 16 个字段清空都落库为各自默认值", async () => {
		const numbers = ALL_FIELDS.filter(({ field }) => field.type === "number");
		expect(numbers.length).toBe(16);
		for (const { group, field } of numbers) {
			seed(group, { [field.name]: 12345 });
			await saveSettingsGroups(env(), {
				[group]: uiPayload(group, { [field.name]: Number.NaN }),
			});
			expect(stored(group)?.[field.name], `${group}.${field.name}`).toBe(
				defaultsOf(group, field.name),
			);
		}
	});

	it("数字字段：填 0 不算清空，原样落库 0", async () => {
		seed("effects", { limitTimes: 5 });
		await saveSettingsGroups(env(), {
			effects: uiPayload("effects", { limitTimes: 0 }),
		});
		expect(stored("effects")?.limitTimes).toBe(0);
	});

	it('文本字段：已有 "abc"，提交 "" → 落库 ""', async () => {
		seed("basic", { title: "abc" });
		await saveSettingsGroups(env(), {
			basic: uiPayload("basic", { title: "" }),
		});
		expect(stored("basic")?.title).toBe("");
	});

	it("布尔字段：提交 false → 落库 false（不被 json_patch 忽略）", async () => {
		seed("theme", { playerEnable: true, typewriter: true });
		await saveSettingsGroups(env(), {
			theme: uiPayload("theme", { playerEnable: false }),
		});
		const row = stored("theme");
		expect(row?.playerEnable).toBe(false);
		expect(row?.typewriter).toBe(true);
	});
});

describe("设置页文案与实际行为逐字一致", () => {
	const note = (): string => {
		const m = COMPONENT_SOURCE.match(
			/<p class="settings-note">\s*([\s\S]*?)\s*<\/p>/,
		);
		if (!m) throw new Error("AdminSettings.svelte 找不到 .settings-note 文案");
		return m[1].replace(/\s+/g, " ").trim();
	};

	it("文案逐字锁定（行为变了必须先改这段文案）", () => {
		expect(note()).toBe(
			"顶部切换分类，下方按组铺开该分类的全部字段；修改后点右上角「保存全部」统一生效。清空文本框会存为空字符串，清空列表/结构会存为空列表/空对象，数字项留空则回到该组默认值；开关只切换真假、下拉只选值，不存在「清空」。保存后不会保留旧值。",
		);
	});

	it("文案不再声称结构都存为空列表（对象字段实际存空对象）", () => {
		expect(note()).not.toContain("结构存为空列表");
		expect(note()).toContain("空列表/空对象");
	});
});

const SENSITIVE_KEYS = [
	"auth",
	"token",
	"secret",
	"password",
	"apikey",
	"api_key",
	"apiKey",
	"customcode",
	"accesskey",
	"adsense",
	"clientid",
	"username",
	"webdav",
	"endpoint",
	"imgdir",
	"imghost",
];

const PLAIN_KEYS = [
	"title",
	"desc",
	"enabled",
	"url",
	"icon",
	"weight",
	"sortOrder",
	"kind",
	"location",
	"hue",
	"mode",
	"pageDynamic",
	"overlayCardOpacity",
];

describe("SENSITIVE_SETTING_KEY 匹配规则", () => {
	it("16 个敏感片段逐一命中", () => {
		for (const key of SENSITIVE_KEYS) {
			expect(SENSITIVE_SETTING_KEY.test(key), key).toBe(true);
		}
	});

	it("普通设置键不命中", () => {
		for (const key of PLAIN_KEYS) {
			expect(SENSITIVE_SETTING_KEY.test(key), key).toBe(false);
		}
	});

	it("大小写不敏感", () => {
		expect(SENSITIVE_SETTING_KEY.test("TOKEN")).toBe(true);
		expect(SENSITIVE_SETTING_KEY.test("Token")).toBe(true);
		expect(SENSITIVE_SETTING_KEY.test("WebDav")).toBe(true);
		expect(SENSITIVE_SETTING_KEY.test("UserName")).toBe(true);
	});

	it("按子串匹配而非精确键名", () => {
		expect(SENSITIVE_SETTING_KEY.test("twitterToken")).toBe(true);
		expect(SENSITIVE_SETTING_KEY.test("my_secret_key")).toBe(true);
		expect(SENSITIVE_SETTING_KEY.test("webdavUrl")).toBe(true);
		expect(SENSITIVE_SETTING_KEY.test("imgHost")).toBe(true);
		expect(SENSITIVE_SETTING_KEY.test("bilibiliUid")).toBe(false);
	});

	it("文档化过度匹配：author 含 auth 会被清空", () => {
		expect(SENSITIVE_SETTING_KEY.test("author")).toBe(true);
		expect(redactSensitive({ author: "夏叶" })).toEqual({ author: "" });
	});
});

describe("redactSensitive 结构与边界", () => {
	it("primitive 原样返回", () => {
		expect(redactSensitive("hello")).toBe("hello");
		expect(redactSensitive(0)).toBe(0);
		expect(redactSensitive(1)).toBe(1);
		expect(redactSensitive(false)).toBe(false);
		expect(redactSensitive(true)).toBe(true);
		expect(redactSensitive("")).toBe("");
		expect(redactSensitive(undefined)).toBeUndefined();
	});

	it("null 原样返回（falsy，不进对象分支）", () => {
		expect(redactSensitive(null)).toBeNull();
	});

	it("非敏感键保留原值，含 falsy 值不被吞掉", () => {
		const out = redactSensitive({
			title: "站点",
			desc: "",
			enabled: false,
			weight: 0,
			cover: null,
			tags: ["a"],
		});
		expect(out).toEqual({
			title: "站点",
			desc: "",
			enabled: false,
			weight: 0,
			cover: null,
			tags: ["a"],
		});
	});

	it("嵌套对象递归脱敏", () => {
		const out = redactSensitive({
			basic: { title: "t", hue: 165 },
			profile: { name: "n", links: [] },
		});
		expect(out).toEqual({
			basic: { title: "t", hue: 165 },
			profile: { name: "n", links: [] },
		});
	});

	it("敏感键的值恒替换为空串，且不递归进去", () => {
		expect(
			redactSensitive({ webdav: { url: "https://d", username: "u" } }),
		).toEqual({ webdav: "" });
		expect(redactSensitive({ password: 12345 })).toEqual({ password: "" });
		expect(redactSensitive({ apiTokens: ["a", "b"] })).toEqual({
			apiTokens: "",
		});
	});

	it("对象内数组逐元素递归", () => {
		const out = redactSensitive({
			links: [
				{ name: "a", token: "t1" },
				{ name: "b", secret: "s1" },
			],
		});
		expect(out).toEqual({
			links: [
				{ name: "a", token: "" },
				{ name: "b", secret: "" },
			],
		});
	});

	it("顶层数组逐元素处理", () => {
		expect(redactSensitive([{ token: "x" }, "plain", 7])).toEqual([
			{ token: "" },
			"plain",
			7,
		]);
	});

	it("空对象与空数组", () => {
		expect(redactSensitive({})).toEqual({});
		expect(redactSensitive([])).toEqual([]);
	});

	it("幂等：二次脱敏结果不变", () => {
		const once = redactSensitive({
			basic: { title: "t" },
			vndb: { username: "u" },
			list: [{ token: "x" }],
		});
		expect(redactSensitive(once)).toEqual(once);
	});

	it("无副作用：不改动入参", () => {
		const input = {
			basic: { title: "t" },
			vndb: { username: "u", endpoint: "https://e" },
			links: [{ name: "a", token: "t1" }],
		};
		const snapshot = structuredClone(input);
		redactSensitive(input);
		expect(input).toEqual(snapshot);
	});

	it("文档化边界：只按键名脱敏，不检查值内容", () => {
		expect(redactSensitive({ note: "password=abc123" })).toEqual({
			note: "password=abc123",
		});
	});

	it("文档化现状：非普通对象（Date）会被清空为 {}", () => {
		const when = new Date("2026-01-01T00:00:00Z");
		expect(redactSensitive({ when })).toEqual({ when: {} });
	});
});

describe("redactSensitive 真实设置形状（非管理员读取路径）", () => {
	const settings = {
		basic: { title: "Firedre", hue: 165, pageDynamic: true },
		theme: { mode: "banner", overlayCardOpacity: 0.6 },
		vndb: { username: "vndb-user", endpoint: "https://api.vndb.org" },
		mal: { username: "mal-user" },
		bilibili: { clientId: "cid-123", enabled: true },
		webdav: { url: "https://dav.example.com" },
		ads: { customCode: "<ins></ins>" },
	};

	it("仅敏感键被清空，普通键完整保留", () => {
		const out = redactSensitive(settings);

		expect(out.basic).toEqual({
			title: "Firedre",
			hue: 165,
			pageDynamic: true,
		});
		expect(out.theme).toEqual({ mode: "banner", overlayCardOpacity: 0.6 });
		// vndb 键名本身不敏感 → 递归进入，username/endpoint 两个子键被清空
		expect(out.vndb).toEqual({ username: "", endpoint: "" });
		expect(out.mal).toEqual({ username: "" });
		expect(out.bilibili).toEqual({ clientId: "", enabled: true });
		// webdav 键名本身敏感 → 整个值被替换为空串
		expect(out.webdav).toBe("");
		// ads 键名不敏感 → 递归进入，customCode 被清空
		expect(out.ads).toEqual({ customCode: "" });
	});

	it("脱敏后原始对象未被污染", () => {
		expect(settings.vndb.username).toBe("vndb-user");
		expect(settings.bilibili.clientId).toBe("cid-123");
	});
});

function mergedFixture() {
	return {
		basic: { title: "Firedre", hue: 165, pageWidth: 100 },
		theme: { mode: "banner", dimOpacity: 0.2 },
		panel: { enable: true, wallpaperModeSwitchable: true },
		effects: { sakura: false, sakuraNum: 21 },
		mermaid: { enabled: true },
		gallery: {
			enabled: true,
			imgbedEnabled: true,
			imgbedEndpoint: "https://imge.example.com/api/manage/list",
			imgbedToken: "imgbed_secret_token",
		},
		ads: { enabled: false, adSenseId: "ca-pub-1", customCode: "<script>" },
		analytics: { umamiId: "abc" },
		comment: { type: "giscus", giscusRepoId: "R_kg" },
		music: { metingAuth: "auth-secret" },
		// middleware assignFlat 会把各组字段平铺到顶层
		title: "Firedre",
		hue: 165,
		pageWidth: 100,
		imgbedToken: "imgbed_secret_token",
		adSenseId: "ca-pub-1",
		metingAuth: "auth-secret",
	};
}

describe("toClientSettings", () => {
	it("仅下发客户端白名单内的配置组", () => {
		const result = toClientSettings(mergedFixture());

		expect(Object.keys(result).sort()).toEqual(
			[
				"basic",
				"effects",
				"expressiveCode",
				"mermaid",
				"panel",
				"theme",
				// 导航模式与文章底部区块开关需实时下发（L2 设置实时感知）
				"nav",
				"post",
				"hue",
				"pageWidth",
				"title",
			].sort(),
		);
	});

	it("不下发含凭据的后台配置组", () => {
		const result = toClientSettings(mergedFixture());

		expect(result.gallery).toBeUndefined();
		expect(result.ads).toBeUndefined();
		expect(result.analytics).toBeUndefined();
		expect(result.comment).toBeUndefined();
		expect(result.music).toBeUndefined();
	});

	it("移除顶层平铺的敏感键", () => {
		const result = toClientSettings(mergedFixture());

		expect(result.imgbedToken).toBeUndefined();
		expect(result.adSenseId).toBeUndefined();
		expect(result.metingAuth).toBeUndefined();
		expect(JSON.stringify(result)).not.toContain("imgbed_secret_token");
	});

	it("保留白名单组与平铺键的取值", () => {
		const result = toClientSettings(mergedFixture());

		expect((result.basic as Record<string, unknown>).title).toBe("Firedre");
		expect((result.theme as Record<string, unknown>).mode).toBe("banner");
		expect((result.panel as Record<string, unknown>).enable).toBe(true);
		expect((result.effects as Record<string, unknown>).sakura).toBe(false);
		expect((result.mermaid as Record<string, unknown>).enabled).toBe(true);
		expect(result.hue).toBe(165);
		expect(result.pageWidth).toBe(100);
	});

	it("白名单组内出现敏感键名时兜底置空", () => {
		const merged = mergedFixture();
		(merged.basic as Record<string, unknown>).authToken = "leak";
		(merged.theme as Record<string, unknown>).apiKey = "leak";

		const result = toClientSettings(merged);

		expect((result.basic as Record<string, unknown>).authToken).toBe("");
		expect((result.theme as Record<string, unknown>).apiKey).toBe("");
		expect(JSON.stringify(result)).not.toContain("leak");
	});
});
