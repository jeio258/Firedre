import { DatabaseSync } from "node:sqlite";
import {
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "vitest";
import {
	categoryPathFromFrontmatter,
	resolveCategories,
} from "../../server/posts/frontmatter";
import {
	detectMarkdownFeatures,
	getRenderRuntimeConfig,
	renderMarkdown,
} from "../../server/posts/render";
import { renderMarkdownCached } from "../../server/posts/renderCache";
import { getPostBySlug, upsertPost } from "../../server/posts/service";
import { listCategoryTree, listTagCounts } from "../../server/posts/taxonomy";
import { ISOLATE_CACHE_TTL_MS } from "../../server/utils/isolateCache";
import { settingsDefaults } from "../../shared/config/settings-defaults";
import type { PostFrontmatter } from "../../types/posts";
import { makeD1 } from "../helpers/d1";
import { applyMigrations } from "../helpers/migrations";
import { makeR2 } from "../helpers/r2";

// mock 全局 caches（node 无 caches），验证渲染缓存逻辑。
// 与 workerd 同语义：相对字符串键会抛 TypeError: Invalid URL（生产 Cache API 即如此）。
function assertAbsoluteKey(key: unknown): string {
	const s =
		typeof key === "string"
			? key
			: ((key as { url?: string } | null)?.url ?? "");
	try {
		new URL(s);
	} catch {
		throw new TypeError(`Invalid URL: ${s}`);
	}
	return s;
}

const store = new Map<string, { body: string; at: number }>();
(globalThis as unknown as { caches: unknown }).caches = {
	default: {
		match: async (key: unknown) => {
			const k = assertAbsoluteKey(key);
			const item = store.get(k);
			if (!item) return undefined;
			if (Date.now() - item.at > 60_000) {
				store.delete(k);
				return undefined;
			}
			return new Response(item.body, {
				headers: { "Content-Type": "application/json" },
			});
		},
		put: async (key: unknown, resp: Response) => {
			store.set(assertAbsoluteKey(key), {
				body: await resp.text(),
				at: Date.now(),
			});
		},
	},
};

describe("render-cache", () => {
	let db: DatabaseSync;
	let env: { DB: unknown; BUCKET: ReturnType<typeof makeR2> };

	beforeAll(() => {
		db = new DatabaseSync(":memory:");
		applyMigrations(db);
	});

	beforeEach(() => {
		db.exec(
			"DELETE FROM posts; DELETE FROM posts_fts; DELETE FROM post_taxonomy;",
		);
		store.clear();
		env = { DB: makeD1(db), BUCKET: makeR2() };
	});

	const source = (title: string) =>
		`---\ntitle: ${title}\ndate: 2026-01-01\npublished: true\n---\n\n# ${title}\n\n正文 ${title}`;

	it("渲染结果写入含 r2_key 与 settingsVersion 的绝对 URL 键，内容变化后换键", async () => {
		await upsertPost(env as never, "cache-a", source("CacheA"));
		const detail = await getPostBySlug(env as never, "cache-a", {});
		expect(detail?.html).toContain("CacheA");
		expect(store.size).toBeGreaterThan(0);
		const [firstKey] = store.keys();
		expect(() => new URL(firstKey)).not.toThrow();
		expect(firstKey.startsWith("https://")).toBe(true);
		expect(firstKey).toContain("/__post_render__/posts/cache-a/");
		expect(firstKey).toContain("?v=");

		await upsertPost(env as never, "cache-a", source("CacheA Changed"));
		await getPostBySlug(env as never, "cache-a", {});
		const keys = [...store.keys()];
		expect(keys).toContain(firstKey);
		expect(keys.some((k) => k !== firstKey && k.includes("?v="))).toBe(true);
	});

	it("缓存命中跳过重渲染与 R2 读，frontmatter 与直渲一致", async () => {
		await upsertPost(env as never, "cache-b", source("CacheB"));
		let gets = 0;
		const orig = env.BUCKET.get.bind(env.BUCKET);
		env.BUCKET.get = async (key: string) => {
			gets++;
			return orig(key);
		};

		const d1 = await getPostBySlug(env as never, "cache-b", {});
		const afterFirst = gets;
		const sizeAfterFirst = store.size;
		expect(afterFirst).toBeGreaterThan(0);

		const d2 = await getPostBySlug(env as never, "cache-b", {});
		expect(gets).toBe(afterFirst);
		expect(store.size).toBe(sizeAfterFirst);
		expect(d2?.html).toBe(d1?.html);
		expect(d2?.frontmatter).toEqual(d1?.frontmatter);
		expect(typeof d1?.frontmatter.words).toBe("number");
	});

	it("detectMarkdownFeatures 命中 math/callouts/codeGroup/diagrams/github", () => {
		expect(detectMarkdownFeatures("$x+y$").math).toBe(true);
		expect(detectMarkdownFeatures("$$\\int_a^b f$$").math).toBe(true);
		expect(detectMarkdownFeatures("nothing here").math).toBe(false);

		expect(detectMarkdownFeatures(":::note\nhi\n:::").callouts).toBe(true);
		expect(detectMarkdownFeatures("> [!TIP]\n> go").callouts).toBe(true);
		expect(detectMarkdownFeatures("> plain quote").callouts).toBe(false);

		expect(detectMarkdownFeatures("```group\ntab\n```").codeGroup).toBe(true);
		expect(detectMarkdownFeatures("```ts\nconst a = 1;\n```").codeGroup).toBe(
			false,
		);
		expect(detectMarkdownFeatures("```mermaid\ngraph TD\n```").diagrams).toBe(
			true,
		);
		expect(detectMarkdownFeatures("```plantuml\n@startuml\n```").diagrams).toBe(
			true,
		);
		expect(detectMarkdownFeatures("```js\nconsole.log(1)\n```").diagrams).toBe(
			false,
		);

		expect(detectMarkdownFeatures('::github{repo="owner/repo"}').github).toBe(
			true,
		);
		expect(detectMarkdownFeatures("github.com/owner/repo").github).toBe(false);
	});

	const origin = "https://render-cache-test.invalid";
	const l2Key = (scope: string, version: string) =>
		`${origin}/__md_render_cache__/${scope}/${version}`;

	it("renderMarkdownCached L1 命中：删 L2 后返回同一对象且不回写", async () => {
		const v1 = await renderMarkdownCached("t-l1", "v1", "# Hello", origin);
		expect(store.has(l2Key("t-l1", "v1"))).toBe(true);

		store.delete(l2Key("t-l1", "v1"));
		const v2 = await renderMarkdownCached("t-l1", "v1", "# Hello", origin);
		expect(v2).toBe(v1);
		expect(store.has(l2Key("t-l1", "v1"))).toBe(false);
	});
});

// 渲染链读取 middleware 写入的 isolate 设置缓存（已有 slot），而不是模块级 defaults 快照。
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

describe("render-runtime-settings", () => {
	afterEach(() => {
		delete (globalThis as unknown as Record<string, AnyRecord>)[STORE];
	});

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

	it("设置变化后 revision 变化且旧域名不再加 no-referrer", async () => {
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

	it("缓存过期时回落运行时默认值（不抛错、无 IO）", async () => {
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
		const out = await renderMarkdown("![x](https://i0.hdslb.com/a.png)");
		expect(out.html).toContain('referrerpolicy="no-referrer"');
	});
});

describe("taxonomy-cache", () => {
	let db: DatabaseSync;

	beforeAll(() => {
		db = new DatabaseSync(":memory:");
		applyMigrations(db);
		db.exec(`
			INSERT INTO posts (slug, title, date, published, r2_key)
			VALUES ('t1', 'T1', '2026-01-01', 1, 'posts/t1/index.md');
			INSERT INTO post_taxonomy (post_slug, type, value) VALUES ('t1', 'category', 'cat/a');
			INSERT INTO post_taxonomy (post_slug, type, value) VALUES ('t1', 'tag', 'alpha');
		`);
	});

	function countingDb(inner: ReturnType<typeof makeD1>, match: string) {
		let n = 0;
		return {
			db: {
				prepare(sql: string) {
					if (typeof sql === "string" && sql.includes(match)) n++;
					return inner.prepare(sql);
				},
			},
			calls: () => n,
		};
	}

	it("同版本重复调用只查一次 D1", async () => {
		const c = countingDb(makeD1(db), "post_taxonomy");
		const first = await listTagCounts({ DB: c.db } as never);
		const afterFirst = c.calls();
		const second = await listTagCounts({ DB: c.db } as never);
		expect(c.calls()).toBe(afterFirst);
		expect(second).toEqual(first);
		expect(first).toHaveLength(1);
	});

	it("分类与标签使用不同 slot 且内容正确", async () => {
		const c = countingDb(makeD1(db), "post_taxonomy");
		const cats = await listCategoryTree({ DB: c.db } as never);
		const tags = await listTagCounts({ DB: c.db } as never);
		expect(c.calls()).toBeGreaterThanOrEqual(1);
		expect(JSON.stringify(cats)).toContain("cat");
		expect(tags[0]?.name).toBe("alpha");
	});
});

describe("taxonomy-category", () => {
	function resolveCategoryPath(fm: PostFrontmatter): string {
		return categoryPathFromFrontmatter(resolveCategories(fm));
	}

	it("categories 存在时按层级拼接", () => {
		expect(
			resolveCategoryPath({ categories: ["测试"] } as PostFrontmatter),
		).toBe("测试");
		expect(
			resolveCategoryPath({ categories: ["a", "b"] } as PostFrontmatter),
		).toBe("a/b");
	});

	it("categories 为空数组或空白时回退单数 category", () => {
		expect(resolveCategoryPath({ category: "测试" } as PostFrontmatter)).toBe(
			"测试",
		);
		expect(
			resolveCategoryPath({
				categories: [],
				category: "测试",
			} as PostFrontmatter),
		).toBe("测试");
		expect(
			resolveCategoryPath({
				categories: [""],
				category: "测试",
			} as PostFrontmatter),
		).toBe("测试");
	});

	it("categories 与 category 都为空时才是 Uncategorized", () => {
		expect(resolveCategoryPath({} as PostFrontmatter)).toBe("Uncategorized");
		expect(resolveCategoryPath({ category: "" } as PostFrontmatter)).toBe(
			"Uncategorized",
		);
		expect(
			resolveCategoryPath({ categories: [], category: "" } as PostFrontmatter),
		).toBe("Uncategorized");
	});
});
