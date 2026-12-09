import { readFileSync } from "node:fs";
import { join } from "node:path";
import { transformSync } from "esbuild";
import { afterEach, describe, expect, it } from "vitest";
import { getRenderRuntimeConfig, renderMarkdown } from "../server/posts/render";
import { ISOLATE_CACHE_TTL_MS } from "../server/utils/isolateCache";
import { settingsDefaults } from "../shared/config/settings-defaults";

// 渲染链必须读 middleware 写入的 isolate 设置缓存（已有 slot），而不是模块级 defaults 快照。
const STORE = "__FIREDRE_ISOLATE_CACHES__";
const SLOT = "middleware.settings";

type AnyRecord = Record<string, unknown>;

function setCachedSettings(
	groups: Record<string, AnyRecord>,
	{ version = "v1", at = Date.now() }: { version?: string; at?: number } = {},
) {
	(globalThis as unknown as Record<string, AnyRecord>)[STORE] = {
		[SLOT]: { version, value: groups, at },
	};
}

afterEach(() => {
	delete (globalThis as unknown as Record<string, AnyRecord>)[STORE];
});

describe("渲染链读取请求运行时设置（isolate 设置缓存）", () => {
	it("callout 主题 / no-referrer 域名 / site_url 来自服务端当前设置", async () => {
		setCachedSettings(
			{
				basic: {
					siteUrl: "https://runtime.example",
					imageOptimization: {
						formats: "webp",
						quality: 85,
						noReferrerDomains: ["img.runtime.example"],
					},
				},
				post: {
					rehypeCallouts: {
						theme: "obsidian",
						enablePythonMarkdownAdmonitions: false,
					},
				},
			},
			{ version: "runtime-1" },
		);

		const runtime = getRenderRuntimeConfig();
		expect(runtime.siteConfig.site_url).toBe("https://runtime.example");
		expect(runtime.siteConfig.post.rehypeCallouts.theme).toBe("obsidian");

		const out = await renderMarkdown("![x](https://img.runtime.example/a.png)");
		expect(out.html).toContain('referrerpolicy="no-referrer"');
	});

	it("设置变化后 revision 变化（Markdown 缓存键随之失效）且旧域名不再加 no-referrer", async () => {
		setCachedSettings(
			{
				basic: {
					imageOptimization: {
						formats: "webp",
						quality: 85,
						noReferrerDomains: ["img.runtime.example"],
					},
				},
			},
			{ version: "runtime-2" },
		);
		const before = getRenderRuntimeConfig();

		setCachedSettings(
			{
				basic: {
					imageOptimization: {
						formats: "webp",
						quality: 85,
						noReferrerDomains: ["img.changed.example"],
					},
				},
			},
			{ version: "runtime-3" },
		);
		const after = getRenderRuntimeConfig();
		expect(after.revision).not.toBe(before.revision);

		const out = await renderMarkdown("![x](https://img.runtime.example/a.png)");
		expect(out.html).not.toContain('referrerpolicy="no-referrer"');
	});

	it("缓存缺失/过期时回落运行时默认值（不抛错、无 IO）", async () => {
		setCachedSettings(
			{
				basic: {
					imageOptimization: {
						formats: "webp",
						quality: 85,
						noReferrerDomains: ["img.runtime.example"],
					},
				},
			},
			{ version: "expired", at: Date.now() - ISOLATE_CACHE_TTL_MS - 1 },
		);
		const runtime = getRenderRuntimeConfig();
		expect(runtime.siteConfig.site_url).toBe(
			(settingsDefaults as unknown as Record<string, AnyRecord>).basic?.siteUrl,
		);
		// 默认 noReferrerDomains 含 *.hdslb.com（过期缓存不得覆盖默认值）
		const out = await renderMarkdown("![x](https://i0.hdslb.com/a.png)");
		expect(out.html).toContain('referrerpolicy="no-referrer"');
	});
});

// ── 后台「清空对象字段」并发多标签页语义护栏 ──
const COMPONENT_PATH = join(
	process.cwd(),
	"src/components/admin/AdminSettings.svelte",
);
const COMPONENT_SOURCE = readFileSync(COMPONENT_PATH, "utf8");

function extractFn(name: string): string {
	const start = COMPONENT_SOURCE.indexOf(`function ${name}(`);
	if (start < 0) throw new Error(`AdminSettings.svelte 中找不到函数 ${name}`);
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

function loadObjectClearPatch(): (
	serverValue: unknown,
	baselineValue: unknown,
) => Record<string, null> {
	const { code } = transformSync(
		`${extractFn("emptyObjectPatch")}\n${extractFn("objectClearPatch")}\nexport { objectClearPatch };`,
		{ loader: "ts", format: "cjs" },
	);
	const mod: { exports: { objectClearPatch?: unknown } } = { exports: {} };
	new Function("module", "exports", code)(mod, mod.exports);
	const fn = mod.exports.objectClearPatch;
	if (typeof fn !== "function") throw new Error("objectClearPatch 未正确导出");
	return fn as (
		serverValue: unknown,
		baselineValue: unknown,
	) => Record<string, null>;
}

const objectClearPatch = loadObjectClearPatch();

describe("对象字段清空：服务端最新值 ∪ 本地快照的键全集", () => {
	it("另一标签页新增的键（仅存在于服务端值）也会被置 null", () => {
		const patch = objectClearPatch(
			{ enabled: true, api: "https://a.example/{domain}", addedByTabB: true },
			{ enabled: false },
		);
		expect(Object.keys(patch).sort()).toEqual([
			"addedByTabB",
			"api",
			"enabled",
		]);
		expect(Object.values(patch).every((v) => v === null)).toBe(true);
	});

	it("服务端值/本地快照为 JSON 字符串或对象均能解析出全部键", () => {
		const patch = objectClearPatch(
			JSON.stringify({ enable: true, apis: ["https://x"] }),
			{ legacyKey: 1 },
		);
		expect(Object.keys(patch).sort()).toEqual(["apis", "enable", "legacyKey"]);
		expect(Object.values(patch).every((v) => v === null)).toBe(true);
	});

	it("保存流程会先拉取受影响分组的最新服务端值", () => {
		// 只按打开页面时的 baseline 生成补丁会漏掉其它标签页新增键——这条锁死调用顺序
		expect(COMPONENT_SOURCE).toContain("async function fetchLatestGroup(");
		expect(COMPONENT_SOURCE).toContain("/api/settings/?group=");
		expect(COMPONENT_SOURCE).toContain("encodeURIComponent(group)");
		expect(COMPONENT_SOURCE).toContain("await Promise.all(");
		expect(COMPONENT_SOURCE).toContain("latestByGroup.get(g.key)?.[f.name]");
		expect(COMPONENT_SOURCE).toContain("objectClearPatch(");
	});
});
