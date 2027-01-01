import { DatabaseSync } from "node:sqlite";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	actor: null as unknown,
	// 稳定容器：cfEnv 引用同一对象，beforeEach 只换属性，路由模块拿到的始终是当前 env
	env: {} as { DB?: unknown; BUCKET?: unknown },
}));

vi.mock("@server/auth/perms", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@server/auth/perms")>();
	return {
		...actual,
		resolveBackendActor: async () => h.actor,
	};
});

vi.mock("@server/utils/rateLimiter", () => ({
	withRateLimit: async (
		_e: unknown,
		_r: unknown,
		_o: unknown,
		fn: () => Promise<Response>,
	) => fn(),
}));

vi.mock("../../src/lib/api", () => ({
	cfEnv: h.env,
	json: (data: unknown, status = 200) =>
		new Response(JSON.stringify(data), { status }),
	badRequest: (message = "Bad Request") =>
		new Response(JSON.stringify({ error: message }), { status: 400 }),
	notFound: (message = "Not found") =>
		new Response(JSON.stringify({ error: message }), { status: 404 }),
	unauthorized: () =>
		new Response(JSON.stringify({ message: "未授权" }), { status: 401 }),
	methodNotAllowed: () => new Response(null, { status: 405 }),
	serverError: () => new Response(null, { status: 500 }),
	fromServiceError: (e: unknown) =>
		new Response(JSON.stringify({ error: String(e) }), { status: 500 }),
}));

import {
	listComments,
	listCommentsForAdmin,
	moderateComment,
	submitComment,
} from "../../server/comments/service";
import { listDynamics } from "../../server/dynamic/service";
import { getLikeState, toggleLike } from "../../server/likes/service";
import { getAllPostMeta } from "../../server/posts/allPostMeta";
import {
	deletePost,
	getPostNeighbors,
	getPostOwner,
	listPosts,
	upsertPost,
} from "../../server/posts/service";
import {
	createSiteLink,
	deleteSiteLink,
	listEnabledSiteLinks,
	listSiteLinks,
	updateSiteLink,
} from "../../server/siteLinks/service";
import {
	isSameOriginRequest,
	originForbiddenResponse,
} from "../../server/utils/csrf";
import { UserError } from "../../server/utils/userError";
import type { CloudflareEnv } from "../../types/env";
import { type D1Like, type D1StmtLike, makeD1 } from "../helpers/d1";
import { applyMigrations } from "../helpers/migrations";
import { makeR2 } from "../helpers/r2";

function memoryDb(): DatabaseSync {
	const db = new DatabaseSync(":memory:");
	applyMigrations(db);
	return db;
}

describe("CSRF：同源校验与拒绝响应", () => {
	const target = "https://site.test/api/auth/register/";

	const build = (
		method: string,
		headers: { origin?: string; site?: string } = {},
	): Request => {
		const h = new Headers();
		if (headers.origin !== undefined) h.set("Origin", headers.origin);
		if (headers.site !== undefined) h.set("Sec-Fetch-Site", headers.site);
		return new Request(target, { method, headers: h });
	};

	// Host 是 fetch 规范的受限头，new Request 无法设置，只能对象模拟
	const raw = (headers: Record<string, string>, url = target) =>
		({
			method: "POST",
			url,
			headers: new Headers(headers),
		}) as unknown as Request;

	it("GET/HEAD/OPTIONS 一律放行，同源写方法放行", () => {
		for (const method of ["GET", "HEAD", "OPTIONS"]) {
			expect(
				isSameOriginRequest(build(method, { origin: "https://evil.test" })),
			).toBe(true);
		}
		expect(
			isSameOriginRequest(build("POST", { origin: "https://site.test" })),
		).toBe(true);
	});

	it("跨站 Origin（含端口/子域不同/协议不同/无法解析）拒绝", () => {
		for (const origin of [
			"https://evil.test",
			"http://site.test",
			"https://site.test:8443",
			"https://api.site.test",
			"site.test",
			":::",
		]) {
			expect(isSameOriginRequest(build("POST", { origin })), origin).toBe(
				false,
			);
		}
	});

	it("反向代理改写 request.url 时按 Sec-Fetch-Site 或 Host 判同源", () => {
		const internal = "https://internal.pages.dev/api/likes/";
		expect(
			isSameOriginRequest(
				raw(
					{ Origin: "https://site.test", "Sec-Fetch-Site": "same-origin" },
					internal,
				),
			),
		).toBe(true);
		expect(
			isSameOriginRequest(
				raw({ Origin: "https://site.test", Host: "site.test" }, internal),
			),
		).toBe(true);
		expect(
			isSameOriginRequest(
				raw({ Origin: "https://evil.test", Host: "site.test" }, internal),
			),
		).toBe(false);
	});

	it("无 Origin 时按 Sec-Fetch-Site 判定；两者都缺省视为非浏览器客户端放行", () => {
		expect(isSameOriginRequest(build("POST", { site: "cross-site" }))).toBe(
			false,
		);
		expect(isSameOriginRequest(build("POST", { site: "same-site" }))).toBe(
			false,
		);
		expect(isSameOriginRequest(build("POST", { site: "same-origin" }))).toBe(
			true,
		);
		expect(isSameOriginRequest(build("POST", { site: "none" }))).toBe(true);
		expect(
			isSameOriginRequest(
				build("POST", { origin: "null", site: "cross-site" }),
			),
		).toBe(false);
		expect(isSameOriginRequest(build("POST", { origin: "null" }))).toBe(false);
		expect(isSameOriginRequest(build("POST"))).toBe(true);
	});

	it("拒绝响应为 403 + JSON + no-store", async () => {
		const res = originForbiddenResponse();
		expect(res.status).toBe(403);
		expect(res.headers.get("Content-Type")).toBe(
			"application/json; charset=utf-8",
		);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		expect(await res.json()).toEqual({ message: "跨站请求被拒绝" });
	});
});

describe("listPosts / listDynamics：COUNT+SELECT 合并（batch）与串行一致", () => {
	// 在基础 D1 桩上补 batch()：模拟真实 D1 的「多条语句单次往返」
	function withBatch(base: D1Like): D1Like {
		return {
			prepare: base.prepare,
			async batch(stmts: Array<{ all(): Promise<{ results: unknown[] }> }>) {
				const out: Array<{ results: unknown[]; success: boolean }> = [];
				for (const s of stmts)
					out.push({ results: (await s.all()).results, success: true });
				return out;
			},
		} as D1Like;
	}

	let db: DatabaseSync;

	beforeAll(() => {
		db = memoryDb();
		// 2 已发布 + 1 未发布；pin_order 制造排序差异
		db.exec(`
			INSERT INTO posts (slug,title,date,r2_key,published,pin_order) VALUES
			 ('a','A','2026-01-01','r2/a',1,0),
			 ('b','B','2026-02-01','r2/b',1,5),
			 ('c','C','2026-03-01','r2/c',0,0);
			INSERT INTO dynamics (id,content,published,pinned) VALUES
			 ('d1','x',1,0), ('d2','y',2,1);
		`);
	});

	it("listPosts：batch 与串行完全一致，默认只统计已发布且置顶在前", async () => {
		const serial = await listPosts({ DB: makeD1(db) } as never, {
			page: 1,
			pageSize: 10,
		});
		const batched = await listPosts({ DB: withBatch(makeD1(db)) } as never, {
			page: 1,
			pageSize: 10,
		});
		expect(batched).toEqual(serial);
		expect(serial.total).toBe(2);
		expect(serial.posts.map((p) => p.slug)).toEqual(["b", "a"]);
	});

	it("listPosts：越界页 total 仍正确", async () => {
		const batched = await listPosts({ DB: withBatch(makeD1(db)) } as never, {
			page: 9,
			pageSize: 10,
		});
		expect(batched.total).toBe(2);
		expect(batched.posts).toEqual([]);
	});

	it("listDynamics：batch 与串行一致", async () => {
		const serial = await listDynamics({ DB: makeD1(db) } as never, {
			page: 1,
			pageSize: 10,
		});
		const batched = await listDynamics({ DB: withBatch(makeD1(db)) } as never, {
			page: 1,
			pageSize: 10,
		});
		expect(batched.total).toBe(2);
		expect(batched.items.map((i) => i.id)).toEqual(
			serial.items.map((i) => i.id),
		);
	});
});

describe("getPostNeighbors：前后篇", () => {
	let db: DatabaseSync;
	let env: { DB: unknown; BUCKET: ReturnType<typeof makeR2> };

	beforeEach(() => {
		db = memoryDb();
		env = { DB: makeD1(db), BUCKET: makeR2() };
	});

	const source = (title: string, date: string, pin = 0) =>
		`---\ntitle: ${title}\ndate: ${date}\npublished: true\n${pin ? `pin_order: ${pin}\n` : ""}---\n\n正文 ${title}`;

	it("按日期倒序返回相邻文章，置顶文章排在最前", async () => {
		await upsertPost(env as never, "a", source("A", "2026-01-03"));
		await upsertPost(env as never, "b", source("B", "2026-01-02"));
		await upsertPost(env as never, "c", source("C", "2026-01-01"));

		const mid = await getPostNeighbors(env as never, "b");
		expect(mid.prev?.slug).toBe("a");
		expect(mid.next?.slug).toBe("c");
		expect((await getPostNeighbors(env as never, "a")).prev).toBeNull();
		expect((await getPostNeighbors(env as never, "c")).next).toBeNull();

		await upsertPost(env as never, "pin", source("Pin", "2026-01-04", 1));
		// 排序：pin(置顶) → a → b → c
		const fromA = await getPostNeighbors(env as never, "a");
		expect(fromA.prev?.slug).toBe("pin");
		expect(fromA.next?.slug).toBe("b");
	});

	it("不存在或未发布的文章返回空", async () => {
		await upsertPost(env as never, "a", source("A", "2026-01-03"));
		expect(await getPostNeighbors(env as never, "nope")).toEqual({
			prev: null,
			next: null,
		});
	});
});

describe("getAllPostMeta：字段映射与版本化缓存", () => {
	function makeEnv(rows: unknown[]) {
		let calls = 0;
		const env = {
			DB: {
				prepare() {
					calls++;
					return { all: async () => ({ results: rows }) };
				},
			},
		} as unknown as CloudflareEnv;
		return { env, calls: () => calls };
	}

	const ROW = {
		slug: "hello",
		title: "Hello",
		description: "d",
		date: "2026-01-02T03:04:05.000Z",
		categories: '["tech","x"]',
		password: "",
	};

	it("映射字段；同版本命中缓存，版本变化重查 D1", async () => {
		const { env, calls } = makeEnv([ROW]);
		expect(await getAllPostMeta(env, "t.vA")).toEqual([
			{
				id: "hello",
				title: "Hello",
				description: "d",
				published: new Date("2026-01-02T03:04:05.000Z").getTime(),
				category: "tech",
				password: false,
			},
		]);
		expect(calls()).toBe(1);

		await getAllPostMeta(env, "t.vA");
		expect(calls()).toBe(1);
		await getAllPostMeta(env, "t.vB");
		expect(calls()).toBe(2);
	});
});

describe("site_links 数据层", () => {
	let db: DatabaseSync;

	beforeAll(() => {
		db = new DatabaseSync(":memory:");
		db.exec("PRAGMA foreign_keys = ON");
		applyMigrations(db, ["0001_init.sql"]);
	});

	const env = () => ({ DB: makeD1(db) });

	it("新增链接回填默认值，location/kind 非法值回退", async () => {
		const created = await createSiteLink(env() as never, {
			name: "GitHub",
			url: "https://github.com/you",
			icon: "fa7-brands:github",
			location: "navbar",
		});
		expect(created.id).toBeGreaterThan(0);
		expect(created.location).toBe("navbar");
		expect(created.enabled).toBe(true);
		expect(created.kind).toBe("link");

		const fallback = await createSiteLink(env() as never, {
			name: "Bad",
			url: "https://x.com",
			location: "hack" as never,
			kind: "foo" as never,
		});
		expect(fallback.location).toBe("navbar");
		expect(fallback.kind).toBe("link");
	});

	it("name/url 为空、javascript: 等危险 scheme 一律拒绝", async () => {
		await expect(
			createSiteLink(env() as never, { name: "", url: "https://x.com" }),
		).rejects.toThrow();
		await expect(
			createSiteLink(env() as never, { name: "X", url: "" }),
		).rejects.toThrow();
		await expect(
			createSiteLink(env() as never, { name: "X", url: "javascript:alert(1)" }),
		).rejects.toThrow();
	});

	it("放行 mailto/相对路径，前台列表排除停用项、后台仍可见", async () => {
		const mail = await createSiteLink(env() as never, {
			name: "Email",
			url: "mailto:x@example.com",
			location: "profile",
		});
		expect(mail.url).toBe("mailto:x@example.com");

		const footerA = await createSiteLink(env() as never, {
			name: "FooterA",
			url: "https://a.com",
			location: "footer",
		});
		const footerB = await createSiteLink(env() as never, {
			name: "FooterB",
			url: "https://b.com",
			location: "footer",
			enabled: false,
		});
		const footer = await listEnabledSiteLinks(env() as never, "footer");
		expect(footer.some((l) => l.id === footerA.id)).toBe(true);
		expect(footer.some((l) => l.id === footerB.id)).toBe(false);
		expect(
			(await listSiteLinks(env() as never)).some((l) => l.id === footerB.id),
		).toBe(true);
	});

	it("更新排序与删除；更新不存在的链接抛错", async () => {
		const created = await createSiteLink(env() as never, {
			name: "P1",
			url: "https://p1.com",
			location: "profile",
			sortOrder: 5,
		});
		const updated = await updateSiteLink(env() as never, created.id, {
			name: "P1-改",
			url: "https://p1.com/new",
			location: "profile",
			sortOrder: 1,
		});
		expect(updated).toMatchObject({
			name: "P1-改",
			sortOrder: 1,
			location: "profile",
		});

		expect(await deleteSiteLink(env() as never, created.id)).toBe(true);
		expect(
			(await listSiteLinks(env() as never)).some((l) => l.id === created.id),
		).toBe(false);
		await expect(
			updateSiteLink(env() as never, 99999, {
				name: "X",
				url: "https://x.com",
			}),
		).rejects.toThrow();
	});
});

describe("评论：可见性、回复约束与审核", () => {
	const TARGET = "/posts/hello";
	let db: DatabaseSync;
	let d1: D1Like;

	const member = (id: string, name: string, avatar = "") => ({
		id,
		name,
		avatar,
	});

	beforeEach(() => {
		db = memoryDb();
		// comments.user_id 有外键，登录态的用例先写入 users 行
		for (const [id, name, avatar] of [
			["u1", "阿泽", "/avatar/u1.png"],
			["u2", "小满", ""],
		] as const) {
			db.prepare(
				"INSERT INTO users (id, email, name, avatar) VALUES (?, ?, ?, ?)",
			).run(id, `${id}@example.com`, name, avatar);
		}
		d1 = makeD1(db);
	});

	it("匿名提交落 pending 且匿名不可见；登录提交直发 approved 并写入 user_id", async () => {
		const guest = await submitComment(
			d1,
			{
				target: TARGET,
				content: "路过的第一条",
				guestName: "路人",
				ip: "1.2.3.4",
			},
			null,
		);
		expect(guest.status).toBe("pending");
		expect(guest.comment.isMember).toBe(false);
		expect((await listComments(d1, { target: TARGET })).total).toBe(0);

		const mine = await submitComment(
			d1,
			{ target: TARGET, content: "登录直发" },
			member("u1", "阿泽", "/avatar/u1.png"),
		);
		expect(mine.status).toBe("approved");
		expect(mine.comment.isMember).toBe(true);
		expect(
			db
				.prepare("SELECT user_id, status FROM comments WHERE id = ?")
				.get(mine.comment.id),
		).toEqual({ user_id: "u1", status: "approved" });
	});

	it("匿名只看到 approved，登录者额外看到自己的 pending", async () => {
		const pending = await submitComment(
			d1,
			{ target: TARGET, content: "待审", guestName: "路人" },
			null,
		);
		const approved = await submitComment(
			d1,
			{ target: TARGET, content: "已通过" },
			member("u1", "阿泽"),
		);
		await db
			.prepare("UPDATE comments SET status = 'pending' WHERE id = ?")
			.run(approved.comment.id);
		const other = await submitComment(
			d1,
			{ target: TARGET, content: "他人已通过" },
			member("u2", "小满"),
		);

		expect(
			(await listComments(d1, { target: TARGET })).items.map((c) => c.id),
		).toEqual([other.comment.id]);
		const asU1 = await listComments(d1, { target: TARGET, viewerId: "u1" });
		expect(new Set(asU1.items.map((c) => c.id))).toEqual(
			new Set([approved.comment.id, other.comment.id]),
		);
		expect(asU1.items.some((c) => c.id === pending.comment.id)).toBe(false);
		// target 精确隔离
		expect((await listComments(d1, { target: "/posts/other" })).total).toBe(0);
	});

	it("匿名缺昵称/空内容/超长内容拒绝", async () => {
		for (const input of [
			{ target: TARGET, content: "hi" },
			{ target: TARGET, content: "  ", guestName: "路人" },
			{ target: TARGET, content: "x".repeat(2001), guestName: "路人" },
		]) {
			await expect(submitComment(d1, input, null)).rejects.toBeInstanceOf(
				UserError,
			);
		}
	});

	it("回复：父评论必须 approved、同 target 且为一级", async () => {
		const parent = await submitComment(
			d1,
			{ target: TARGET, content: "父评论" },
			member("u1", "阿泽"),
		);
		const reply = await submitComment(
			d1,
			{ target: TARGET, content: "回复内容", parentId: parent.comment.id },
			member("u2", "小满"),
		);
		const list = await listComments(d1, { target: TARGET });
		expect(list.items).toHaveLength(1);
		expect(list.items[0].replies.map((c) => c.id)).toEqual([reply.comment.id]);

		const pending = await submitComment(
			d1,
			{ target: TARGET, content: "待审父", guestName: "路人" },
			null,
		);
		await expect(
			submitComment(
				d1,
				{
					target: TARGET,
					content: "抢回复",
					guestName: "路人",
					parentId: pending.comment.id,
				},
				null,
			),
		).rejects.toThrow("回复的评论不存在");

		const otherParent = await submitComment(
			d1,
			{ target: "/posts/other", content: "别人的父" },
			member("u1", "阿泽"),
		);
		await expect(
			submitComment(
				d1,
				{ target: TARGET, content: "跨文章", parentId: otherParent.comment.id },
				member("u1", "阿泽"),
			),
		).rejects.toThrow("回复目标不匹配");

		const firstReply = await submitComment(
			d1,
			{
				target: "/posts/other",
				content: "一级回复",
				parentId: otherParent.comment.id,
			},
			member("u2", "小满"),
		);
		await expect(
			submitComment(
				d1,
				{
					target: "/posts/other",
					content: "二级回复",
					parentId: firstReply.comment.id,
				},
				member("u1", "阿泽"),
			),
		).rejects.toThrow("仅支持一级回复");
	});

	it("审核：approve 后可见，delete 软删后前台消失但后台可查，spam 同理；不存在返回 ok:false", async () => {
		const pending = await submitComment(
			d1,
			{ target: TARGET, content: "待审内容", guestName: "路人" },
			null,
		);
		expect(await moderateComment(d1, pending.comment.id, "approve")).toEqual({
			ok: true,
		});
		expect((await listComments(d1, { target: TARGET })).total).toBe(1);

		expect(await moderateComment(d1, pending.comment.id, "delete")).toEqual({
			ok: true,
		});
		expect((await listComments(d1, { target: TARGET })).total).toBe(0);
		expect(
			(
				db
					.prepare("SELECT status FROM comments WHERE id = ?")
					.get(pending.comment.id) as { status: string }
			).status,
		).toBe("deleted");
		expect(
			(await listCommentsForAdmin(d1, { status: "deleted" })).items.map(
				(c) => c.id,
			),
		).toEqual([pending.comment.id]);

		const spamTarget = await submitComment(
			d1,
			{ target: TARGET, content: "广告" },
			member("u1", "阿泽"),
		);
		await moderateComment(d1, spamTarget.comment.id, "spam");
		expect((await listComments(d1, { target: TARGET })).total).toBe(0);
		expect((await listCommentsForAdmin(d1, { status: "spam" })).total).toBe(1);
		expect(await moderateComment(d1, "no-such-id", "approve")).toEqual({
			ok: false,
		});
	});
});

describe("点赞：计数、登录取向与并发幂等", () => {
	const SLUG = "published-post";
	let db: DatabaseSync;
	let d1: D1Like;

	beforeEach(() => {
		db = memoryDb();
		db.exec(`
			INSERT INTO posts (slug, title, date, published, r2_key) VALUES
			 ('${SLUG}', 'Published', '2026-01-01', 1, 'posts/published.md'),
			 ('draft-post', 'Draft', '2026-01-02', 0, 'posts/draft.md');
			INSERT INTO users (id, email, name) VALUES
			 ('u1', 'u1@test.local', 'U1'),
			 ('u2', 'u2@test.local', 'U2');
		`);
		d1 = makeD1(db);
	});

	const rows = () =>
		Number(
			(
				db.prepare("SELECT COUNT(*) AS n FROM post_likes").get() as {
					n: number;
				}
			).n,
		);

	/** 把 DELETE 拦在同一道栅栏后，确定性复现并发插入同主键 */
	function makeBarrierD1(target: DatabaseSync, waiters = 2): D1Like {
		const base = makeD1(target);
		let arrived = 0;
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});

		return {
			prepare(sql: string): D1StmtLike {
				if (!/^\s*DELETE/i.test(sql)) return base.prepare(sql);

				const stmt = base.prepare(sql);
				let args: unknown[] = [];
				const chain: D1StmtLike = {
					bind(...more: unknown[]) {
						args = [...args, ...more];
						return chain;
					},
					async run() {
						arrived += 1;
						if (arrived >= waiters) release();
						await gate;
						return stmt.bind(...args).run();
					},
					first: stmt.first,
					all: stmt.all,
				};
				return chain;
			},
		};
	}

	it("toggle 一次点赞、再次取消，计数与落库行同步；多用户互不干扰", async () => {
		expect(await toggleLike(d1, SLUG, "u1")).toEqual({ count: 1, liked: true });
		expect(rows()).toBe(1);
		expect(await toggleLike(d1, SLUG, "u2")).toEqual({ count: 2, liked: true });
		expect(await toggleLike(d1, SLUG, "u1")).toEqual({
			count: 1,
			liked: false,
		});
		expect(rows()).toBe(1);
	});

	it("匿名只返回计数且 liked 恒为 false，登录用户区分自己是否点过", async () => {
		await toggleLike(d1, SLUG, "u1");
		expect(await getLikeState(d1, SLUG, null)).toEqual({
			count: 1,
			liked: false,
		});
		expect(await getLikeState(d1, SLUG, "u1")).toEqual({
			count: 1,
			liked: true,
		});
		expect(await getLikeState(d1, SLUG, "u2")).toEqual({
			count: 1,
			liked: false,
		});
	});

	it("未发布/不存在的文章、未登录、非法 slug 一律拒绝且不落库", async () => {
		for (const slug of ["draft-post", "missing-post"]) {
			await expect(getLikeState(d1, slug, null)).rejects.toThrow(UserError);
			await expect(toggleLike(d1, slug, "u1")).rejects.toThrow("文章不存在");
		}
		await expect(toggleLike(d1, SLUG, "")).rejects.toThrow("请先登录");
		await expect(getLikeState(d1, "  ", null)).rejects.toThrow(
			"文章标识不能为空",
		);
		await expect(getLikeState(d1, "x".repeat(201), null)).rejects.toThrow(
			"文章标识不合法",
		);
		expect(rows()).toBe(0);
	});

	it("同一用户并发点赞：ON CONFLICT 只留一行，双方都看到最终计数", async () => {
		const gated = makeBarrierD1(db);
		const [a, b] = await Promise.all([
			toggleLike(gated, SLUG, "u1"),
			toggleLike(gated, SLUG, "u1"),
		]);
		expect(a).toEqual({ count: 1, liked: true });
		expect(b).toEqual({ count: 1, liked: true });
		expect(rows()).toBe(1);
	});
});

describe("posts author_id：归属过滤与越权隔离", () => {
	let db: DatabaseSync;

	const source = (title: string, published = true) =>
		`---\ntitle: ${title}\ndate: 2026-01-01\n${published ? "" : "draft: true\n"}---\n\n正文 ${title}\n`;

	function actorFor(
		kind: "admin" | "author1" | "author2" | "anon",
		buildAbility: typeof import("@server/auth/perms").buildAbility,
	) {
		if (kind === "anon") return null;
		if (kind === "admin")
			return {
				isAdmin: true,
				user: { id: "u-admin", role: "admin" },
				perms: [],
				ability: buildAbility("admin", []),
			};
		const id = kind === "author1" ? "u1" : "u2";
		return {
			isAdmin: false,
			user: { id, role: "user" },
			perms: ["post:create"],
			ability: buildAbility("user", ["post:create"]),
		};
	}

	async function callApi(
		method: "GET" | "PUT" | "DELETE",
		path: string,
		body?: string,
	) {
		const mod = await import("../../src/pages/api/posts/[...path].ts");
		const handler = mod[method];
		const [pathname, query = ""] = path.split("?");
		return handler({
			params: { path: pathname || undefined },
			request: new Request(
				`https://x/api/posts/${pathname}${query ? `?${query}` : ""}`,
				{ method, ...(body !== undefined ? { body } : {}) },
			),
		} as never);
	}

	beforeEach(() => {
		db = memoryDb();
		db.exec(
			"INSERT INTO users (id, email, name, role) VALUES ('u-admin','a@a','A','admin'), ('u1','u1@a','U1','user'), ('u2','u2@a','U2','user')",
		);
		h.env.DB = makeD1(db);
		h.env.BUCKET = makeR2();
	});

	it("listPosts：authorId 过滤只返回本人文章（含草稿），公开列表语义不变；upsert 不改变归属", async () => {
		const env = { DB: makeD1(db), BUCKET: makeR2() };
		await upsertPost(env as never, "p1", source("P1"), "u1");
		await upsertPost(env as never, "draft1", source("D1", false), "u1");
		await upsertPost(env as never, "admin1", source("A1"), "u-admin");

		const mine = await listPosts(env as never, {
			includeUnpublished: true,
			authorId: "u1",
		});
		expect(mine.posts.map((p) => p.slug).sort()).toEqual(["draft1", "p1"]);
		expect(
			(await listPosts(env as never, {})).posts.map((p) => p.slug).sort(),
		).toEqual(["admin1", "p1"]);

		await upsertPost(env as never, "p1", source("P1-v2"));
		const owner = await getPostOwner(env as never, "p1");
		expect(owner?.author_id).toBe("u1");
		expect(owner?.published).toBe(1);
	});

	it("后台 mine=1：作者只见自己的（含草稿），站长见全部；无 mine 走公开语义", async () => {
		await upsertPost(h.env as never, "p1", source("P1"), "u1");
		await upsertPost(h.env as never, "draft1", source("D1", false), "u1");
		await upsertPost(h.env as never, "admin1", source("A1"), "u-admin");

		const { buildAbility } = await import("@server/auth/perms");
		const slugs = async (res: Response) =>
			((await res.json()) as { posts: { slug: string }[] }).posts
				.map((p) => p.slug)
				.sort();

		h.actor = actorFor("author1", buildAbility);
		expect(await slugs(await callApi("GET", "?pageSize=200&mine=1"))).toEqual([
			"draft1",
			"p1",
		]);
		expect(await slugs(await callApi("GET", "?pageSize=200"))).toEqual([
			"admin1",
			"p1",
		]);

		h.actor = actorFor("admin", buildAbility);
		expect(await slugs(await callApi("GET", "?pageSize=200&mine=1"))).toEqual([
			"admin1",
			"draft1",
			"p1",
		]);
	});

	it("单篇：本人草稿可读，他人草稿 404，他人已发布可读", async () => {
		await upsertPost(h.env as never, "draft1", source("D1", false), "u1");
		await upsertPost(h.env as never, "pub1", source("P1"), "u1");
		const { buildAbility } = await import("@server/auth/perms");

		h.actor = actorFor("author1", buildAbility);
		const own = await callApi("GET", "draft1");
		expect(own.status).toBe(200);
		expect(((await own.json()) as { markdown?: string }).markdown).toContain(
			"D1",
		);

		h.actor = actorFor("author2", buildAbility);
		expect((await callApi("GET", "draft1")).status).toBe(404);
		expect((await callApi("GET", "pub1")).status).toBe(200);
	});

	it("PUT：非本人 403，本人/站长可改，新建写入归属，匿名 401", async () => {
		await upsertPost(h.env as never, "p1", source("P1"), "u1");
		await upsertPost(h.env as never, "admin1", source("A1"), "u-admin");
		const { buildAbility } = await import("@server/auth/perms");

		h.actor = actorFor("author2", buildAbility);
		expect((await callApi("PUT", "p1", source("X"))).status).toBe(403);

		h.actor = actorFor("author1", buildAbility);
		expect((await callApi("PUT", "p1", source("P1-v2"))).status).toBe(200);

		h.actor = actorFor("admin", buildAbility);
		expect((await callApi("PUT", "admin1", source("A1-v2"))).status).toBe(200);

		h.actor = actorFor("author2", buildAbility);
		expect((await callApi("PUT", "new-post", source("N"))).status).toBe(200);
		expect((await getPostOwner(h.env as never, "new-post"))?.author_id).toBe(
			"u2",
		);

		h.actor = actorFor("anon", buildAbility);
		expect((await callApi("PUT", "anon-post", source("Y"))).status).toBe(401);
	});

	it("DELETE：非本人 403，本人与站长可删", async () => {
		await upsertPost(h.env as never, "p1", source("P1"), "u1");
		await upsertPost(h.env as never, "admin1", source("A1"), "u-admin");
		const { buildAbility } = await import("@server/auth/perms");

		h.actor = actorFor("author2", buildAbility);
		expect((await callApi("DELETE", "p1")).status).toBe(403);

		h.actor = actorFor("author1", buildAbility);
		expect((await callApi("DELETE", "p1")).status).toBe(200);
		expect(await deletePost(h.env as never, "p1")).toBe(false);

		h.actor = actorFor("admin", buildAbility);
		expect((await callApi("DELETE", "admin1")).status).toBe(200);
	});
});
