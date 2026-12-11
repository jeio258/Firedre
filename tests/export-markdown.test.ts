import { DatabaseSync } from "node:sqlite";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
	buildExportMarkdown,
	exportFilename,
	listExportTargets,
} from "../server/posts/export";
import { upsertPost } from "../server/posts/service";
import { buildZip } from "../server/utils/zip";
import { makeD1 } from "./helpers/d1";
import { applyMigrations } from "./helpers/migrations";
import { makeR2 } from "./helpers/r2";

let db: DatabaseSync;
let env: { DB: unknown; BUCKET: ReturnType<typeof makeR2> };

beforeAll(() => {
	db = new DatabaseSync(":memory:");
	applyMigrations(db);
});

beforeEach(() => {
	db.exec(
		"DELETE FROM posts; DELETE FROM posts_fts; DELETE FROM post_taxonomy; DELETE FROM users;",
	);
	env = { DB: makeD1(db), BUCKET: makeR2() };
});

function seedUser(id: string, role = "user") {
	db.prepare(
		"INSERT INTO users (id, email, name, role, password) VALUES (?,?,?,?,'x')",
	).run(id, `${id}@example.com`, id, role);
}

const source = (title: string, extra = "") =>
	`---\ntitle: ${title}\ndate: 2026-01-01\npublished: true${extra}\n---\n\n# ${title}\n\n正文 ${title}\n`;

describe("导出 Markdown", () => {
	it("已发布文章导出源文（frontmatter 完整，可再导入）", async () => {
		seedUser("u1");
		await upsertPost(env as never, "aaa11122", source("标题甲"));
		const out = await buildExportMarkdown(env as never, "aaa11122");
		expect(out).not.toBeNull();
		expect(out?.filename).toBe("aaa11122.md");
		expect(out?.published).toBe(true);
		expect(out?.markdown.startsWith("---\n")).toBe(true);
		expect(out?.markdown).toContain("title: 标题甲");
		expect(out?.markdown).toMatch(/^date: 2026-01-01T00:00:00\+08:00$/m);
		expect(out?.markdown).toContain("正文 标题甲");
		// 已发布文章不应带 draft 标志
		expect(out?.markdown).not.toMatch(/^draft:/m);
	});

	it("frontmatter 为通用格式：date/slug/cover/summary，且不含内部派生键", async () => {
		seedUser("u1");
		await upsertPost(
			env as never,
			"fff99999",
			`---\ntitle: 通用格式\ndate: 2026-03-01\ntags: [a, b]\ncategories: [技术]\ncover: https://x.test/c.png\nsummary: 摘要文本\n---\n\n正文\n`,
		);
		const out = await buildExportMarkdown(env as never, "fff99999");
		const md = out?.markdown || "";
		expect(md).toMatch(/^date: 2026-03-01T00:00:00\+08:00$/m);
		expect(md).toMatch(/^slug: fff99999$/m);
		expect(md).toMatch(/^cover: /m);
		expect(md).toMatch(/^summary: 摘要文本$/m);
		expect(md).not.toMatch(/^published:/m);
		expect(md).not.toMatch(/^words:/m);
		expect(md).not.toMatch(/^minutes:/m);
		expect(md).not.toMatch(/^excerpt:/m);
		expect(md).not.toMatch(/^image:/m);
	});

	it("置顶以 pin_order 导出；未置顶不输出该键", async () => {
		seedUser("u1");
		await upsertPost(env as never, "pin11111", source("置顶文"));
		db.prepare("UPDATE posts SET pin_order = 5 WHERE slug = ?").run("pin11111");
		const pinnedOut = await buildExportMarkdown(env as never, "pin11111");
		expect(pinnedOut?.markdown).toMatch(/^pin_order: 5$/m);

		await upsertPost(env as never, "pin22222", source("普通文"));
		const plainOut = await buildExportMarkdown(env as never, "pin22222");
		expect(plainOut?.markdown).not.toMatch(/^pin_order:/m);
	});

	it("导入时 pinned/top 由格式转换归一为 pin_order", async () => {
		seedUser("u1");
		const { importMarkdownFiles } = await import("../server/posts/import");
		const { randomSlug } = await import("../src/lib/slug");
		await importMarkdownFiles({
			env: env as never,
			userId: "u1",
			isAdmin: false,
			files: [
				{ name: "alias-pin.md", text: source("别名置顶", "\npinned: true") },
				{ name: "alias-top.md", text: source("top置顶", "\ntop: 3") },
			],
			randomSlug,
		});
		const a = db.prepare("SELECT pin_order FROM posts WHERE slug='alias-pin'").get() as { pin_order: number };
		const b = db.prepare("SELECT pin_order FROM posts WHERE slug='alias-top'").get() as { pin_order: number };
		expect(a.pin_order).toBe(1);
		expect(b.pin_order).toBe(3);
	});

	it("草稿导出带 draft: true（重新导入仍是草稿）", async () => {
		seedUser("u1");
		await upsertPost(env as never, "bbb22233", source("草稿文", "\ndraft: true"));
		const out = await buildExportMarkdown(env as never, "bbb22233");
		expect(out?.published).toBe(false);
		expect(out?.markdown).toMatch(/^draft: true$/m);
	});

	it("源文缺少 frontmatter 时用 D1 元数据补齐标题与日期", async () => {
		seedUser("u1");
		await upsertPost(env as never, "ccc33344", source("原标题"));
		// 直接覆盖 R2 源文，模拟历史数据没有 frontmatter 的情况
		const row = db
			.prepare("SELECT r2_key FROM posts WHERE slug = ?")
			.get("ccc33344") as { r2_key: string };
		env.BUCKET.store.set(row.r2_key, "# 只有正文\n");
		const out = await buildExportMarkdown(env as never, "ccc33344");
		expect(out?.markdown).toContain("title: 原标题");
		expect(out?.markdown).toContain("# 只有正文");
	});

	it("文章不存在返回 null，正文缺失抛错", async () => {
		seedUser("u1");
		await expect(buildExportMarkdown(env as never, "nope")).resolves.toBeNull();
		await upsertPost(env as never, "ddd44455", source("有正文"));
		const row = db
			.prepare("SELECT r2_key FROM posts WHERE slug = ?")
			.get("ddd44455") as { r2_key: string };
		env.BUCKET.store.delete(row.r2_key);
		await expect(buildExportMarkdown(env as never, "ddd44455")).rejects.toThrow(
			/R2/,
		);
	});

	it("批量范围：站长拿全部，普通用户只拿自己的", async () => {
		seedUser("admin1", "admin");
		seedUser("u1");
		db.prepare(
			"INSERT INTO posts (slug, title, date, r2_key, published, author_id) VALUES (?,?,?,?,?,?)",
		).run("p1aaaaaa", "甲", "2026-01-01", "posts/p1aaaaaa/x.md", 1, "admin1");
		db.prepare(
			"INSERT INTO posts (slug, title, date, r2_key, published, author_id) VALUES (?,?,?,?,?,?)",
		).run("p2bbbbbb", "乙", "2026-01-02", "posts/p2bbbbbb/x.md", 1, null);
		db.prepare(
			"INSERT INTO posts (slug, title, date, r2_key, published, author_id) VALUES (?,?,?,?,?,?)",
		).run("p3cccccc", "丙", "2026-01-03", "posts/p3cccccc/x.md", 0, "u1");

		const adminScoped = await listExportTargets(env as never, {
			isAdmin: true,
			userId: "admin1",
		});
		expect(adminScoped.map((t) => t.slug).sort()).toEqual([
			"p1aaaaaa",
			"p2bbbbbb",
			"p3cccccc",
		]);

		const userScoped = await listExportTargets(env as never, {
			isAdmin: false,
			userId: "u1",
		});
		expect(userScoped.map((t) => t.slug)).toEqual(["p3cccccc"]);
	});

	it("文件名规则", () => {
		expect(exportFilename("a1b2c3d4")).toBe("a1b2c3d4.md");
		expect(exportFilename("中文标题")).toBe("中文标题.md");
	});
});

describe("ZIP 打包", () => {
	it("生成合法 STORE zip（本地头 + 中央目录 + EOCD）", () => {
		const enc = new TextEncoder();
		const zip = buildZip([
			{ name: "a.md", data: enc.encode("# A\n") },
			{ name: "b.md", data: enc.encode("# B\n") },
		]);
		const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
		expect(view.getUint32(0, true)).toBe(0x04034b50); // 本地文件头
		expect(view.getUint32(zip.byteLength - 22, true)).toBe(0x06054b50); // EOCD
		expect(view.getUint16(zip.byteLength - 12, true)).toBe(2); // 条目数
		const text = new TextDecoder().decode(zip);
		expect(text).toContain("a.md");
		expect(text).toContain("# A");
		expect(text).toContain("b.md");
	});
});
