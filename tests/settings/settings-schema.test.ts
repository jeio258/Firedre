// 设置 schema 与链路一致性：表单结构、分类顺序、默认值与白名单不漏同步。
// 合并自 settings-groups / settings-consistency / settings-categories 三个文件。
import { describe, expect, it } from "vitest";
import { flattenSettingsDefaults } from "../../server/settings/flatten";
import { SETTING_GROUPS } from "../../server/settings/service";
import { settingsDefaults } from "../../shared/config/settings-defaults";
import {
	CATEGORIES,
	FIELD_ORDER,
	GROUPS,
} from "../../src/components/admin/adminSettingsSchema";

const REMOVED_DEAD_GROUPS = ["widgets", "expressive", "encrypt"];

// 链路：admin 表单(schema) → settingsDefaults(seed) → flatten(GET 默认值) → SETTING_GROUPS(入库白名单)。
// 字段级仅拦“新增分歧”：既有设计允许的分歧在此登记。
const KNOWN_SCHEMA_NO_DEFAULT = new Set<string>([]);
const KNOWN_FLATTEN_NO_DEFAULT = new Set<string>([]);

describe("SETTING_GROUPS 已清除死配置组", () => {
	it("死组（widgets/expressive/encrypt）不再出现", () => {
		for (const g of REMOVED_DEAD_GROUPS) {
			expect(SETTING_GROUPS).not.toContain(g);
		}
	});

	it("flatten 默认值不含死组，也不含孤儿默认值", () => {
		const defaults = flattenSettingsDefaults();
		for (const g of REMOVED_DEAD_GROUPS) {
			expect(defaults[g]).toBeUndefined();
		}
		for (const key of Object.keys(defaults)) {
			expect(SETTING_GROUPS).toContain(key as never);
		}
	});
});

describe("设置链路一致性（表单 → defaults → flatten → SETTING_GROUPS）", () => {
	const flatten = flattenSettingsDefaults();
	const schemaGroups = GROUPS.map((g) => g.key);
	const defaultGroups = Object.keys(settingsDefaults);
	const flattenGroups = Object.keys(flatten);

	it("表单每个组都在 flatten 默认值中", () => {
		const missing = schemaGroups.filter((g) => !flattenGroups.includes(g));
		expect(missing).toEqual([]);
	});

	it("表单每个组都在 SETTING_GROUPS 白名单中", () => {
		const missing = schemaGroups.filter(
			(g) => !SETTING_GROUPS.includes(g as never),
		);
		expect(missing).toEqual([]);
	});

	it("settingsDefaults 每个组都在 flatten 默认值中", () => {
		const missing = defaultGroups.filter((g) => !flattenGroups.includes(g));
		expect(missing).toEqual([]);
	});

	it("新增 schema 字段同步 flatten 或显式登记", () => {
		const actual = new Set<string>();
		for (const g of GROUPS) {
			const flatFields = Object.keys(flatten[g.key] ?? {});
			for (const f of g.fields) {
				if (f.hidden || f.type === "password") continue;
				if (!flatFields.includes(f.name)) actual.add(`${g.key}.${f.name}`);
			}
		}
		const unexpected = [...actual].filter(
			(k) => !KNOWN_SCHEMA_NO_DEFAULT.has(k),
		);
		expect(unexpected).toEqual([]);
	});

	it("新增 flatten 字段同步 settingsDefaults 或显式登记", () => {
		const actual = new Set<string>();
		for (const g of flattenGroups) {
			const defFields = Object.keys(
				(settingsDefaults as Record<string, object>)[g] ?? {},
			);
			for (const f of Object.keys(flatten[g])) {
				if (!defFields.includes(f)) actual.add(`${g}.${f}`);
			}
		}
		const unexpected = [...actual].filter(
			(k) => !KNOWN_FLATTEN_NO_DEFAULT.has(k),
		);
		expect(unexpected).toEqual([]);
	});
});

describe("站点设置分类与顺序", () => {
	it("每组 category 均在 CATEGORIES 内", () => {
		for (const g of GROUPS) expect(CATEGORIES).toContain(g.category);
	});

	it("组 key 无重复", () => {
		const keys = GROUPS.map((g) => g.key);
		expect(new Set(keys).size).toBe(keys.length);
	});

	it("按分类聚合后各组顺序与预期一致", () => {
		const byCat: Record<string, string[]> = {};
		for (const g of GROUPS) {
			(byCat[g.category] ??= []).push(g.key);
		}
		expect(byCat["站点配置"]).toEqual(["basic", "profile"]);
		expect(byCat["外观布局"]).toEqual([
			"nav",
			"sidebar",
			"theme",
			"panel",
			"effects",
			"font",
			"cover",
			"expressiveCode",
		]);
		expect(byCat["功能配置"]).toEqual([
			"post",
			"comment",
			"music",
			"hitokoto",
			"mermaid",
			"plantuml",
		]);
		expect(byCat["页面配置"]).toEqual([
			"bilibili",
			"myanimelist",
			"vndb",
			"bangumi",
			"sponsor",
			"bookmarks",
		]);
		expect(byCat["扩展功能"]).toEqual([
			"footer",
			"ads",
			"license",
			"analytics",
		]);
	});

	it("FIELD_ORDER 覆盖所列组的全部非隐藏字段", () => {
		for (const g of GROUPS) {
			const order = FIELD_ORDER[g.key];
			if (!order) continue;
			for (const f of g.fields) {
				if (f.hidden) continue;
				expect(order, `${g.key}.${f.name} 未列入 FIELD_ORDER`).toContain(
					f.name,
				);
			}
		}
	});

	it("组内字段顺序与 FIELD_ORDER 一致", () => {
		for (const g of GROUPS) {
			const order = FIELD_ORDER[g.key];
			if (!order) continue;
			const names = g.fields.filter((f) => !f.hidden).map((f) => f.name);
			const expected = [...names].sort(
				(a, b) =>
					(order.indexOf(a) === -1 ? 1e9 : order.indexOf(a)) -
					(order.indexOf(b) === -1 ? 1e9 : order.indexOf(b)),
			);
			expect(names, `${g.key} 组内顺序`).toEqual(expected);
		}
	});
});
