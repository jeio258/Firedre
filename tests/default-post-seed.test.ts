import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { canonicalizeFrontmatter, splitMarkdown } from "../server/posts/frontmatter";
import { upsertPost } from "../server/posts/service";
import { makeD1 } from "./helpers/d1";
import { applyMigrations } from "./helpers/migrations";
import { makeR2 } from "./helpers/r2";

let db: DatabaseSync;
let env: { DB: unknown; BUCKET: ReturnType<typeof makeR2> };
const source = readFileSync(join(process.cwd(), "posts", "firedre.md"), "utf8");

beforeAll(() => {
	db = new DatabaseSync(":memory:");
	applyMigrations(db);
});

beforeEach(() => {
	db.exec("DELETE FROM posts; DELETE FROM posts_fts; DELETE FROM post_taxonomy; DELETE FROM users;");
	env = { DB: makeD1(db), BUCKET: makeR2() };
});

describe("内置默认文章", () => {
	it("使用通用键：date / cover / summary / categories，不含旧键", () => {
		const { frontmatter } = splitMarkdown(source);
		const fm = canonicalizeFrontmatter(frontmatter);
		expect(fm.date).toBe("2026-08-31T00:00:00+08:00");
		expect(typeof fm.cover).toBe("string");
		expect(typeof fm.summary).toBe("string");
		expect(fm.categories).toEqual(["技术"]);
		expect(fm.tags).toContain("Astro");
		expect(source).not.toMatch(/^published:/m);
		expect(source).not.toMatch(/^image:/m);
		expect(source).not.toMatch(/^description:/m);
		expect(source).not.toMatch(/^category:/m);
	});

	it("空库播种可成功写入（说明默认文章能被引擎接受）", async () => {
		const result = await upsertPost(env as never, "firedre", source);
		expect(result.slug).toBe("firedre");
		const row = db
			.prepare("SELECT title, date, cover, published FROM posts WHERE slug = ?")
			.get("firedre") as { title: string; date: string; cover: string; published: number };
		expect(row.title).toContain("Firedre");
		expect(row.date).toBe("2026-08-31T00:00:00+08:00");
		expect(row.cover).toContain("http");
		expect(row.published).toBe(1);
	});
});
