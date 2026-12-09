import { DatabaseSync } from "node:sqlite";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
	collectImportFiles,
	importMarkdownFiles,
	MAX_IMPORT_FILES,
} from "../server/posts/import";
import { randomSlug } from "../src/lib/slug";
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
	db.exec("DELETE FROM posts; DELETE FROM posts_fts; DELETE FROM post_taxonomy; DELETE FROM users;");
	env = { DB: makeD1(db), BUCKET: makeR2() };
});

function seedUser(id: string, role = "user") {
	db.prepare(
		"INSERT INTO users (id, email, name, role, password) VALUES (?,?,?,?,'x')",
	).run(id, `${id}@example.com`, id, role);
}

const md = (title: string, extra = "") =>
	`---\ntitle: ${title}\npublished: 2026-02-01${extra}\n---\n\n# ${title}\n\n正文 ${title}\n`;

function run(userId: string, isAdmin: boolean, files: { name: string; text: string }[]) {
	return importMarkdownFiles({ env: env as never, userId, isAdmin, files, randomSlug });
}

describe("Markdown 导入", () => {
	it("单篇导入：slug 取文件名，作者为导入者，落库可回读", async () => {
		seedUser("u1");
		const r = await run("u1", false, [{ name: "hello-world.md", text: md("你好世界") }]);
		expect(r.imported).toBe(1);
		expect(r.items[0]).toMatchObject({ slug: "hello-world", status: "imported" });
		const row = db
			.prepare("SELECT title, author_id, published FROM posts WHERE slug = ?")
			.get("hello-world") as { title: string; author_id: string; published: number };
		expect(row.title).toBe("你好世界");
		expect(row.author_id).toBe("u1");
		expect(row.published).toBe(1);
	});

	it("文件名含中文/空格/大写时归一到合法 slug", async () => {
		seedUser("u1");
		const r = await run("u1", false, [{ name: "我的 文章 A.md", text: md("标题") }]);
		expect(r.imported).toBe(1);
		expect(r.items[0].slug).toMatch(/^[a-z0-9-]+$/);
	});

	it("draft: true 导入为草稿", async () => {
		seedUser("u1");
		await run("u1", false, [{ name: "draft-one.md", text: md("草稿篇", "\ndraft: true") }]);
		const row = db
			.prepare("SELECT published FROM posts WHERE slug = 'draft-one'")
			.get() as { published: number };
		expect(row.published).toBe(0);
	});

	it("同名文章属于自己：覆盖，且保留原 author_id", async () => {
		seedUser("u1");
		await run("u1", false, [{ name: "keep.md", text: md("第一版") }]);
		const r = await run("u1", false, [{ name: "keep.md", text: md("第二版") }]);
		expect(r.overwritten).toBe(1);
		const row = db
			.prepare("SELECT title, author_id FROM posts WHERE slug = 'keep'")
			.get() as { title: string; author_id: string };
		expect(row.title).toBe("第二版");
		expect(row.author_id).toBe("u1");
	});

	it("同名文章属于他人：跳过，不覆盖", async () => {
		seedUser("u1");
		seedUser("u2");
		await run("u1", false, [{ name: "other.md", text: md("别人的") }]);
		const r = await run("u2", false, [{ name: "other.md", text: md("我要盖掉") }]);
		expect(r.skipped).toBe(1);
		expect(r.items[0].reason).toContain("其他作者");
		const row = db
			.prepare("SELECT title FROM posts WHERE slug = 'other'")
			.get() as { title: string };
		expect(row.title).toBe("别人的");
	});

	it("author_id 为空的历史文章：仅站长可覆盖", async () => {
		seedUser("admin1", "admin");
		seedUser("u1");
		db.prepare(
			"INSERT INTO posts (slug, title, date, r2_key, published, author_id) VALUES ('legacy','旧','2026-01-01','r2/legacy',1,NULL)",
		).run();
		const byUser = await run("u1", false, [{ name: "legacy.md", text: md("用户改") }]);
		expect(byUser.skipped).toBe(1);
		const byAdmin = await run("admin1", true, [{ name: "legacy.md", text: md("站长改") }]);
		expect(byAdmin.overwritten).toBe(1);
	});

	it("frontmatter 缺 title 或日期：记为失败，不影响其它文件", async () => {
		seedUser("u1");
		const r = await run("u1", false, [
			{ name: "bad.md", text: "---\ntitle: 只有标题\n---\n\n正文\n" },
			{ name: "good.md", text: md("正常") },
		]);
		expect(r.failed).toBe(1);
		expect(r.imported).toBe(1);
		expect(r.items[0].reason).toContain("published");
	});

	it("zip 批量导入（STORE）", async () => {
		seedUser("u1");
		const enc = new TextEncoder();
		const zip = buildZip([
			{ name: "a.md", data: enc.encode(md("甲")) },
			{ name: "b.md", data: enc.encode(md("乙")) },
			{ name: "readme.txt", data: enc.encode("忽略") },
		]);
		const request = new Request("https://x.test/api/import/md/", {
			method: "POST",
			headers: { "content-type": "application/zip" },
			body: zip as unknown as BodyInit,
		});
		const { files, error } = await collectImportFiles(request);
		expect(error).toBeUndefined();
		expect(files.map((f) => f.name).sort()).toEqual(["a.md", "b.md"]);
		const r = await run("u1", false, files);
		expect(r.imported).toBe(2);
	});

	it("multipart 多文件导入", async () => {
		seedUser("u1");
		const form = new FormData();
		form.append("files", new File([md("甲")], "m1.md", { type: "text/markdown" }));
		form.append("files", new File([md("乙")], "m2.md", { type: "text/markdown" }));
		const request = new Request("https://x.test/api/import/md/", {
			method: "POST",
			body: form,
		});
		const { files, error } = await collectImportFiles(request);
		expect(error).toBeUndefined();
		expect(files).toHaveLength(2);
	});

	it("multipart 里上传 zip 文件也能导入（导出→导入往返）", async () => {
		seedUser("u1");
		const enc = new TextEncoder();
		const zip = buildZip([
			{ name: "z1.md", data: enc.encode(md("往返甲")) },
			{ name: "z2.md", data: enc.encode(md("往返乙")) },
		]);
		const form = new FormData();
		form.append("files", new File([zip as unknown as BlobPart], "all.zip", { type: "application/zip" }));
		const request = new Request("https://x.test/api/import/md/", { method: "POST", body: form });
		const { files, error } = await collectImportFiles(request);
		expect(error).toBeUndefined();
		expect(files.map((f) => f.name).sort()).toEqual(["z1.md", "z2.md"]);
		const r = await run("u1", false, files);
		expect(r.imported).toBe(2);
	});

	it("上传上限常量存在且为 20", () => {
		expect(MAX_IMPORT_FILES).toBe(20);
	});
});
