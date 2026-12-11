import { DatabaseSync } from "node:sqlite";
import {
	isPageFlagEnabled,
	resolvePageFlags,
} from "@shared/config/runtime/page-flags";
import { describe, expect, it } from "vitest";
import {
	parseMailFrom,
	resolveMailProvider,
	sendMail,
} from "../../server/mail";
import {
	categoryFilterSql,
	listCategoryTree,
	listTagCounts,
	syncPostTaxonomy,
	tagFilterSql,
} from "../../server/posts/taxonomy";
import { flattenSettingsDefaults } from "../../server/settings/flatten";
import type { PostFrontmatter } from "../../types/posts";
import { makeD1 } from "../helpers/d1";
import { applyMigrations } from "../helpers/migrations";

function migratedDb(): DatabaseSync {
	const db = new DatabaseSync(":memory:");
	applyMigrations(db);
	return db;
}

describe("D1 迁移：表结构收敛与分类/标签统一", () => {
	it("post_taxonomy 统一表存在，旧分类/标签/限流/后台账号表已移除；posts 保留 author_id 索引", async () => {
		const db = migratedDb();
		const names = (
			db
				.prepare(
					"SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
				)
				.all() as Array<{ name: string }>
		).map((t) => t.name);
		for (const table of ["post_taxonomy", "rate_limits", "album_webdav"]) {
			expect(names).toContain(table);
		}
		for (const legacy of [
			"post_categories",
			"post_tags",
			"api_rate_limits",
			"admin_login_attempts",
			"admin_users",
		]) {
			expect(names).not.toContain(legacy);
		}

		expect(
			(
				db.prepare("PRAGMA table_info(posts)").all() as Array<{ name: string }>
			).map((c) => c.name),
		).toContain("author_id");
		expect(
			(
				db
					.prepare("SELECT name FROM sqlite_master WHERE type='index'")
					.all() as Array<{
					name: string;
				}>
			).map((i) => i.name),
		).toContain("idx_posts_author");
		db.close();
	});

	it("syncPostTaxonomy 写入统一表，分类树与标签计数正确聚合", async () => {
		const db = migratedDb();
		db.exec(`
			INSERT INTO posts (slug, title, date, r2_key, published) VALUES
			 ('a','A','2026-01-01','r2/a',1),
			 ('b','B','2026-02-01','r2/b',1);
		`);
		const env = () => ({ DB: makeD1(db) });

		await syncPostTaxonomy(env() as never, "a", {
			categories: ["分类一"],
			tags: ["标签A", "标签B"],
		} as PostFrontmatter);
		await syncPostTaxonomy(env() as never, "b", {
			category: "分类二",
			tags: ["标签A"],
		} as PostFrontmatter);

		expect(
			db
				.prepare(
					"SELECT post_slug, type, value FROM post_taxonomy ORDER BY post_slug, type, value",
				)
				.all(),
		).toEqual([
			{ post_slug: "a", type: "category", value: "分类一" },
			{ post_slug: "a", type: "tag", value: "标签A" },
			{ post_slug: "a", type: "tag", value: "标签B" },
			{ post_slug: "b", type: "category", value: "分类二" },
			{ post_slug: "b", type: "tag", value: "标签A" },
		]);

		const tree = JSON.stringify(await listCategoryTree(env() as never));
		expect(tree).toContain("分类一");
		expect(tree).toContain("分类二");

		const counts = await listTagCounts(env() as never);
		expect(counts.find((c) => c.name === "标签A")?.count).toBe(2);
		expect(counts.find((c) => c.name === "标签B")?.count).toBe(1);
		db.close();
	});

	it("categoryFilterSql / tagFilterSql 生成可用的 JOIN 查询", () => {
		const db = migratedDb();
		db.exec(`
			INSERT INTO posts (slug, title, date, r2_key, published) VALUES
			 ('a','A','2026-01-01','r2/a',1),
			 ('b','B','2026-02-01','r2/b',1);
			INSERT INTO post_taxonomy (post_slug, type, value) VALUES
			 ('a','category','分类一'), ('a','tag','标签A'), ('b','tag','标签A');
		`);

		const cat = categoryFilterSql("分类一");
		expect(
			(
				db
					.prepare(
						`SELECT p.slug FROM posts p ${cat.join} WHERE ${cat.where} AND p.published=1`,
					)
					.all(...cat.binds) as Array<{ slug: string }>
			).map((r) => r.slug),
		).toEqual(["a"]);

		const tag = tagFilterSql("标签A");
		expect(
			(
				db
					.prepare(
						`SELECT p.slug FROM posts p ${tag.join} WHERE ${tag.where} AND p.published=1`,
					)
					.all(...tag.binds) as Array<{ slug: string }>
			)
				.map((r) => r.slug)
				.sort(),
		).toEqual(["a", "b"]);
		db.close();
	});
});

describe("页面开关单一映射", () => {
	it("无设置时按页面默认值；扁平 pageXxx 优先于分组 enabled", () => {
		const pages = resolvePageFlags({});
		expect(pages.friends).toBe(true);
		expect(pages.mal).toBe(true);
		expect(pages.bangumi).toBe(false);
		expect(pages.vndb).toBe(false);

		expect(
			resolvePageFlags({ pageFriends: false, friends: { enabled: true } }),
		).toMatchObject({ friends: false });
	});

	it("兼容历史字符串布尔值与分组 enabled 回退", () => {
		const legacy = resolvePageFlags({
			pageFriends: "false",
			pageGallery: "true",
		});
		expect(legacy.friends).toBe(false);
		expect(legacy.gallery).toBe(true);

		expect(resolvePageFlags({ sponsor: { enabled: false } })).toMatchObject({
			sponsor: false,
		});
	});

	it("导航未知 pageKey 回退分组 enabled，否则默认启用", () => {
		expect(isPageFlagEnabled("unknown", {})).toBe(true);
		expect(isPageFlagEnabled("unknown", { unknown: { enabled: false } })).toBe(
			false,
		);
	});
});

describe("邮件 provider 选择与降级", () => {
	const d1 = () => {
		const db = new DatabaseSync(":memory:");
		applyMigrations(db);
		return db;
	};

	it("显式 MAIL_PROVIDER 优先，否则 SMTP 优先于 Brevo，都没配置为 none", () => {
		expect(
			resolveMailProvider({ MAIL_PROVIDER: "brevo", SMTP_HOST: "smtp.test" }),
		).toBe("brevo");
		expect(resolveMailProvider({ MAIL_PROVIDER: "none", SMTP_HOST: "x" })).toBe(
			"none",
		);
		expect(resolveMailProvider({ SMTP_HOST: "smtp.test" })).toBe("smtp");
		expect(resolveMailProvider({ BREVO_API_KEY: "key" })).toBe("brevo");
		expect(resolveMailProvider({})).toBe("none");
	});

	it("MAIL_FROM 支持 name <email>", () => {
		expect(parseMailFrom("站点 <no-reply@test.com>")).toEqual({
			name: "站点",
			email: "no-reply@test.com",
		});
	});

	it("dev 环境只写 mail_log 并 skipped；无 provider 时 skipped 且记录", async () => {
		const sqlite = d1();
		const dev = await sendMail(
			{
				DB: makeD1(sqlite),
				ENVIRONMENT: "dev",
				SMTP_HOST: "smtp.test",
			} as never,
			{ to: "u@test.com", subject: "验证", html: "<p>hi</p>" },
		);
		expect(dev).toMatchObject({ ok: true, skipped: true });
		expect(
			(
				sqlite
					.prepare("SELECT status FROM mail_log WHERE to_email='u@test.com'")
					.get() as { status: string }
			).status,
		).toBe("skipped_dev");

		const prod = await sendMail(
			{ DB: makeD1(sqlite), ENVIRONMENT: "prod" } as never,
			{ to: "p@test.com", subject: "验证", html: "<p>hi</p>" },
		);
		expect(prod).toMatchObject({ ok: true, skipped: true });
		expect(
			(
				sqlite
					.prepare("SELECT status FROM mail_log WHERE to_email='p@test.com'")
					.get() as { status: string }
			).status,
		).toBe("not_configured");
		sqlite.close();
	});
});

// 黄金快照：flatten 输出契约（后台表单字段）一旦漂移即失败
describe("flattenSettingsDefaults 输出契约稳定性", () => {
	it("输出与历史快照逐字节一致", () => {
		expect(flattenSettingsDefaults()).toMatchSnapshot();
	});
});
