import { describe, expect, it } from "vitest";
import { mergeWithDefaults } from "../shared/config/runtime/client-data";
import { settingsDefaults } from "../shared/config/settings-defaults";
import { toClientSettings } from "../src/utils/client-settings";

const defaults = settingsDefaults as unknown as Record<string, unknown>;
const basicDefaults = defaults.basic as Record<string, unknown>;

describe("toClientSettings 只下发差量", () => {
	it("全默认值时下发空对象", () => {
		expect(toClientSettings({})).toEqual({});
	});

	it("只保留与默认值不同的键", () => {
		const merged = {
			basic: { ...basicDefaults, title: "自定义站名" },
		};
		const diff = toClientSettings(merged) as {
			basic?: Record<string, unknown>;
		};
		expect(diff.basic).toEqual({ title: "自定义站名" });
	});

	it("数组整体替换而不是逐项合并", () => {
		const diff = toClientSettings({
			basic: { ...basicDefaults, navBarLinks: [{ name: "A", url: "/a/" }] },
		}) as { basic?: Record<string, unknown> };
		expect(diff.basic?.navBarLinks).toEqual([{ name: "A", url: "/a/" }]);
	});
});

describe("mergeWithDefaults 还原完整设置", () => {
	it("差量覆盖默认值，未覆盖的键仍取默认值", () => {
		const diff = { basic: { title: "自定义站名" } };
		const merged = mergeWithDefaults<Record<string, unknown>>(diff, defaults);
		expect((merged.basic as Record<string, unknown>).title).toBe("自定义站名");
		expect((merged.basic as Record<string, unknown>).lang).toBe(
			basicDefaults.lang,
		);
	});

	it("空差量等于默认值", () => {
		expect(mergeWithDefaults({}, defaults)).toEqual(defaults);
	});

	it("差量里的数组不被默认值污染", () => {
		const merged = mergeWithDefaults<Record<string, unknown>>(
			{ basic: { navBarLinks: [{ name: "X", url: "/x/" }] } },
			defaults,
		);
		expect((merged.basic as Record<string, unknown>).navBarLinks).toEqual([
			{ name: "X", url: "/x/" },
		]);
	});

	it("往返一致：下发差量再合并，回到原始设置", () => {
		const merged = {
			basic: { ...basicDefaults, title: "站点", lang: "zh_cn" },
			theme: { mode: "banner" },
		};
		const restored = mergeWithDefaults<Record<string, unknown>>(
			toClientSettings(merged),
			defaults,
		);
		expect((restored.basic as Record<string, unknown>).title).toBe("站点");
		expect((restored.theme as Record<string, unknown>).mode).toBe("banner");
	});
});
