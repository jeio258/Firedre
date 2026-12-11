// 数据层服务：合并自 comments-overview / crud-factory / likes-atomic / search-posts。
import { DatabaseSync } from "node:sqlite";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
	getAdminCommentsOverview,
	listCommentsForAdmin,
	moderateComment,
	submitComment,
} from "../../server/comments/service";
import { toggleLike } from "../../server/likes/service";
import { searchPosts } from "../../server/posts/service";
import { createCrudService } from "../../server/utils/crud";
import { UserError } from "../../server/utils/userError";
import { type D1Like, type D1StmtLike, makeD1 } from "../helpers/d1";
import { applyMigrations } from "../helpers/migrations";

// ---------------------------------------------------------------------------
// comments/service：评论概览
// ---------------------------------------------------------------------------

const h = vi.hoisted(() => ({
	admin: true,
	env: {} as Record<string, unknown>,
}));

vi.mock("../../src/lib/api", async () => {
	const { UserError: ServiceError } = await import(
		"../../server/utils/userError"
	);
	const json = (data: unknown, status = 200) =>
		new Response(JSON.stringify(data), {
			status,
			headers: { "Content-Type": "application/json; charset=utf-8" },
		});
	return {
		cfEnv: h.env,
		json,
		notFound: (message = "Not found") => json({ message }, 404),
		badRequest: (message: string) => json({ message }, 400),
		unauthorized: () => json({ message: "未授权" }, 401),
		methodNotAllowed: () => json({ message: "Method not allowed" }, 405),
		serverError: (e: unknown) =>
			json(
				{ message: e instanceof ServiceError ? e.message : "服务器错误" },
				500,
			),
		fromServiceError: (e: unknown) =>
			e instanceof ServiceError
				? json({ message: e.message }, 400)
				: json({ message: "服务器错误" }, 500),
	};
});

vi.mock("@server/auth/adminSession", () => ({
	verifyAdminRequest: async () => h.admin,
}));

const TARGET = "/posts/hello";

let commentsDb: DatabaseSync;
let commentsD1: D1Database;

// 在基础 D1 桩上补 batch()，并记录往返次数：真实 D1 的 batch 是「多条语句一次往返」
function withBatch(base: D1Like) {
	const state = { calls: 0, statements: 0 };
	const dbLike = {
		prepare: base.prepare,
		async batch(stmts: Array<{ all(): Promise<{ results: unknown[] }> }>) {
			state.calls += 1;
			state.statements += stmts.length;
			const out: Array<{ results: unknown[]; success: boolean }> = [];
			for (const s of stmts)
				out.push({ results: (await s.all()).results, success: true });
			return out;
		},
	};
	return { db: dbLike as unknown as D1Database, state };
}

async function seedComments(): Promise<void> {
	commentsDb
		.prepare(
			"INSERT INTO users (id, email, name, avatar) VALUES ('u1','u1@example.com','阿泽','/avatar/u1.png')",
		)
		.run();
	const member = { id: "u1", name: "阿泽", avatar: "/avatar/u1.png" };

	await submitComment(
		commentsD1,
		{ target: TARGET, content: "待审一", guestName: "路人甲" },
		null,
	);
	await submitComment(
		commentsD1,
		{ target: TARGET, content: "待审二", guestName: "路人乙" },
		null,
	);
	await submitComment(commentsD1, { target: TARGET, content: "已通过" }, member);
	const spam = await submitComment(
		commentsD1,
		{ target: TARGET, content: "广告" },
		member,
	);
	await moderateComment(commentsD1, spam.comment.id, "spam");
	const removed = await submitComment(
		commentsD1,
		{ target: TARGET, content: "将删除" },
		member,
	);
	await moderateComment(commentsD1, removed.comment.id, "delete");
}

async function freshCommentsDb(): Promise<void> {
	h.admin = true;
	commentsDb = new DatabaseSync(":memory:");
	applyMigrations(commentsDb);
	commentsD1 = makeD1(commentsDb) as unknown as D1Database;
	h.env.DB = commentsD1;
	await seedComments();
}

describe("getAdminCommentsOverview：一次往返返回计数+列表", () => {
	beforeEach(freshCommentsDb);

	it("计数覆盖四种状态，列表只含指定状态，total 与计数一致", async () => {
		const { db: batched, state } = withBatch(makeD1(commentsDb));
		const out = await getAdminCommentsOverview(batched, {
			status: "pending",
			page: 1,
			pageSize: 20,
		});

		expect(out.counts).toEqual({
			pending: 2,
			approved: 1,
			spam: 1,
			deleted: 1,
		});
		expect(out.status).toBe("pending");
		expect(out.total).toBe(2);
		expect(out.items).toHaveLength(2);
		expect(out.items.every((c) => c.status === "pending")).toBe(true);
		// 分组计数 + 当页列表 = 一次 batch 往返
		expect(state.calls).toBe(1);
		expect(state.statements).toBe(2);
	});

	it("分页与筛选语义与原后台列表一致", async () => {
		const list = await listCommentsForAdmin(commentsD1, {
			status: "pending",
			page: 2,
			pageSize: 1,
		});
		const out = await getAdminCommentsOverview(
			withBatch(makeD1(commentsDb)).db,
			{
				status: "pending",
				page: 2,
				pageSize: 1,
			},
		);
		expect(out.items.map((c) => c.id)).toEqual(list.items.map((c) => c.id));
		expect(out.total).toBe(list.total);
		expect(out.page).toBe(2);
		expect(out.pageSize).toBe(1);
	});

	it("空库返回四个 0 计数与空列表", async () => {
		const empty = new DatabaseSync(":memory:");
		applyMigrations(empty);
		const out = await getAdminCommentsOverview(withBatch(makeD1(empty)).db, {
			status: "deleted",
		});
		expect(out.counts).toEqual({
			pending: 0,
			approved: 0,
			spam: 0,
			deleted: 0,
		});
		expect(out.total).toBe(0);
		expect(out.items).toEqual([]);
	});

	it("非法状态被拒绝（两条路径一致）", async () => {
		await expect(
			getAdminCommentsOverview(commentsD1, { status: "bogus" }),
		).rejects.toBeInstanceOf(UserError);
		await expect(
			listCommentsForAdmin(commentsD1, { status: "bogus" }),
		).rejects.toBeInstanceOf(UserError);
	});
});

describe("GET /api/comments/admin/overview/ 路由", () => {
	beforeEach(freshCommentsDb);

	function call(path: string, search = "") {
		const url = new URL(`https://x/api/comments/${path}?${search}`);
		return {
			params: { path },
			request: new Request(url),
			url,
		} as never;
	}

	it("无后台权限 → 401，与原后台列表接口一致", async () => {
		const mod = await import("../../src/pages/api/comments/[...path].ts");
		h.admin = false;
		expect(
			(await mod.GET(call("admin/overview", "status=pending"))).status,
		).toBe(401);
		expect((await mod.GET(call("admin", "status=pending"))).status).toBe(401);
	});

	it("有权限 → 200 且返回 counts/status/items/total/page/pageSize", async () => {
		const mod = await import("../../src/pages/api/comments/[...path].ts");
		const res = await mod.GET(
			call("admin/overview", "status=spam&page=1&pageSize=20"),
		);
		expect(res.status).toBe(200);
		const body = (await res.json()) as Record<string, unknown>;
		expect(body.counts).toEqual({
			pending: 2,
			approved: 1,
			spam: 1,
			deleted: 1,
		});
		expect(body.status).toBe("spam");
		expect(body.total).toBe(1);
		expect(body.page).toBe(1);
		expect(body.pageSize).toBe(20);
		expect((body.items as unknown[]).length).toBe(1);
	});

	it("非法状态 → 400（UserError 语义不变）", async () => {
		const mod = await import("../../src/pages/api/comments/[...path].ts");
		const res = await mod.GET(call("admin/overview", "status=bogus"));
		expect(res.status).toBe(400);
	});
});

// ---------------------------------------------------------------------------
// createCrudService：通用增删改查
// ---------------------------------------------------------------------------

const PROBE_DDL = `
CREATE TABLE IF NOT EXISTS crud_probe (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  url TEXT NOT NULL DEFAULT '',
  location TEXT NOT NULL DEFAULT 'navbar',
  sort_order INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
)`;

interface ProbeRecord {
	id: number;
	name: string;
	url: string;
	location: string;
	sort_order: number;
	enabled: number;
	updated_at: string;
}

interface ProbeInput {
	name?: string;
	url?: string;
	location?: string;
	sortOrder?: number;
	enabled?: boolean;
}

interface ProbeNormalized {
	name: string;
	url: string;
	location: string;
	sortOrder: number;
	enabled: number;
}

interface ProbeView {
	id: number;
	name: string;
	url: string;
	location: string;
	sortOrder: number;
	enabled: boolean;
}

function normalizeProbe(raw: ProbeInput): ProbeNormalized {
	const name = String(raw.name ?? "").trim();
	if (!name) throw new UserError("探针名称不能为空");
	return {
		name,
		url: String(raw.url ?? "").trim(),
		location: String(raw.location ?? "navbar"),
		sortOrder: Number.isFinite(Number(raw.sortOrder))
			? Math.max(0, Math.round(Number(raw.sortOrder)))
			: 0,
		enabled: raw.enabled === false ? 0 : 1,
	};
}

function toParamsProbe(input: ProbeNormalized): unknown[] {
	return [
		input.name,
		input.url,
		input.location,
		input.sortOrder,
		input.enabled,
	];
}

function toViewProbe(row: ProbeRecord): ProbeView {
	return {
		id: row.id,
		name: row.name,
		url: row.url,
		location: row.location,
		sortOrder: row.sort_order,
		enabled: row.enabled === 1,
	};
}

// orderBy.list 与 orderBy.enabled 刻意取不同排序串：两个真实消费方
// （friends / siteLinks）的两种排序串字符串完全相同，既有测试无法发现
// 「方法用错 orderBy」，此处显式区分以钉住该契约
const ORDER_BY = {
	list: "sort_order DESC, id ASC",
	enabled: "sort_order ASC, id DESC",
};

const BASE_CONFIG = {
	table: "crud_probe",
	columns: ["name", "url", "location", "sort_order", "enabled"],
	normalize: normalizeProbe,
	toParams: toParamsProbe,
	orderBy: ORDER_BY,
	notFoundMessage: "探针不存在",
};

const viewed = createCrudService<
	ProbeRecord,
	ProbeInput,
	ProbeNormalized,
	ProbeView
>({
	...BASE_CONFIG,
	toView: toViewProbe,
});

const filtered = createCrudService<
	ProbeRecord,
	ProbeInput,
	ProbeNormalized,
	ProbeView
>({
	...BASE_CONFIG,
	toView: toViewProbe,
	enabledFilter: (raw) =>
		raw === "navbar" || raw === "footer"
			? { sql: " AND location = ?", bind: [raw] }
			: null,
});

let crudDb: DatabaseSync;
let crudEnv: { DB: ReturnType<typeof makeD1> };

function openCrudDb(): void {
	crudDb = new DatabaseSync(":memory:");
	crudDb.exec(PROBE_DDL);
	// bumpContentVersion 写 site_settings，与生产迁移 0001 的 DDL 对齐
	crudDb.exec(`CREATE TABLE IF NOT EXISTS site_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
)`);
	crudEnv = { DB: makeD1(crudDb) };
}

function clearCrudRows(): void {
	crudDb.exec("DELETE FROM crud_probe;");
}

function seedCrud(opts: {
	name: string;
	url?: string;
	location?: string;
	sortOrder?: number;
	enabled?: number;
}): number {
	const info = crudDb
		.prepare(
			"INSERT INTO crud_probe (name, url, location, sort_order, enabled) VALUES (?, ?, ?, ?, ?)",
		)
		.run(
			opts.name,
			opts.url ?? `https://${opts.name}.test`,
			opts.location ?? "navbar",
			opts.sortOrder ?? 0,
			opts.enabled ?? 1,
		);
	return Number(info.lastInsertRowid);
}

describe("createCrudService — list", () => {
	beforeAll(openCrudDb);
	beforeEach(clearCrudRows);

	it("全量返回，并按 orderBy.list 排序", async () => {
		seedCrud({ name: "a", sortOrder: 1 });
		seedCrud({ name: "b", sortOrder: 3 });
		seedCrud({ name: "c", sortOrder: 2 });

		const rows = await viewed.list(crudEnv as never);
		expect(rows.map((r) => r.name)).toEqual(["b", "c", "a"]);
	});

	it("空表返回空数组", async () => {
		expect(await viewed.list(crudEnv as never)).toEqual([]);
	});

	it("配置 toView 时返回视图形状", async () => {
		const id = seedCrud({ name: "a", sortOrder: 2 });
		const rows = await viewed.list(crudEnv as never);
		expect(rows).toEqual([
			{
				id,
				name: "a",
				url: "https://a.test",
				location: "navbar",
				sortOrder: 2,
				enabled: true,
			},
		]);
	});
});

describe("createCrudService — listEnabled", () => {
	beforeAll(openCrudDb);
	beforeEach(clearCrudRows);

	it("排除停用项，并按 orderBy.enabled 排序", async () => {
		seedCrud({ name: "a", sortOrder: 1 });
		seedCrud({ name: "b", sortOrder: 3 });
		seedCrud({ name: "c", sortOrder: 2 });
		seedCrud({ name: "d", sortOrder: 0, enabled: 0 });

		const rows = await viewed.listEnabled(crudEnv as never);
		expect(rows.map((r) => r.name)).toEqual(["a", "c", "b"]);
	});

	it("enabledFilter 返回 SQL 片段时按参过滤", async () => {
		seedCrud({ name: "a", location: "navbar", sortOrder: 1 });
		seedCrud({ name: "b", location: "footer", sortOrder: 2 });
		seedCrud({ name: "c", location: "navbar", sortOrder: 3, enabled: 0 });

		const rows = await filtered.listEnabled(crudEnv as never, "navbar");
		expect(rows.map((r) => r.name)).toEqual(["a"]);
	});
});

describe("createCrudService — get", () => {
	beforeAll(openCrudDb);
	beforeEach(clearCrudRows);

	it("按 id 返回单行（含 toView）", async () => {
		const id = seedCrud({ name: "a", sortOrder: 5 });
		expect(await viewed.get(crudEnv as never, id)).toEqual({
			id,
			name: "a",
			url: "https://a.test",
			location: "navbar",
			sortOrder: 5,
			enabled: true,
		});
	});

	it("id 不存在返回 null", async () => {
		expect(await viewed.get(crudEnv as never, 99999)).toBeNull();
	});
});

describe("createCrudService — create", () => {
	beforeAll(openCrudDb);
	beforeEach(clearCrudRows);

	it("normalize 生效、列与参数顺序一致，并回读完整行", async () => {
		const created = await viewed.create(crudEnv as never, {
			name: "  spaced  ",
			url: "  https://x.test  ",
			location: "footer",
			sortOrder: 2.6,
			enabled: false,
		});

		expect(created.name).toBe("spaced");
		expect(created.url).toBe("https://x.test");
		expect(created.location).toBe("footer");
		expect(created.sortOrder).toBe(3);
		expect(created.enabled).toBe(false);

		// 落库后各列落在对应字段：列顺序与 toParams 顺序不一致时会在此暴露
		const raw = crudDb
			.prepare("SELECT * FROM crud_probe WHERE id = ?")
			.get(created.id) as ProbeRecord;
		expect(raw.location).toBe("footer");
		expect(raw.sort_order).toBe(3);
		expect(raw.enabled).toBe(0);
		expect(raw.updated_at).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
	});

	it("normalize 抛 UserError 时透传且不写入任何行", async () => {
		await expect(
			viewed.create(crudEnv as never, { name: "   " }),
		).rejects.toThrow(UserError);
		const row = crudDb
			.prepare("SELECT COUNT(*) AS c FROM crud_probe")
			.get() as { c: number };
		expect(row.c).toBe(0);
	});
});

describe("createCrudService — update", () => {
	beforeAll(openCrudDb);
	beforeEach(clearCrudRows);

	it("存在时全量替换并刷新 updated_at", async () => {
		const id = seedCrud({ name: "old", sortOrder: 9 });
		crudDb
			.prepare(
				"UPDATE crud_probe SET updated_at = '2000-01-01 00:00:00' WHERE id = ?",
			)
			.run(id);

		const updated = await viewed.update(crudEnv as never, id, {
			name: "new",
			url: "https://new.test",
			location: "footer",
			sortOrder: 4,
			enabled: false,
		});

		expect(updated.name).toBe("new");
		expect(updated.sortOrder).toBe(4);
		expect(updated.enabled).toBe(false);

		const raw = crudDb
			.prepare("SELECT updated_at FROM crud_probe WHERE id = ?")
			.get(id) as { updated_at: string };
		expect(raw.updated_at).not.toBe("2000-01-01 00:00:00");
		expect(raw.updated_at).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
	});

	it("全量替换语义：未传字段被 normalize 默认值覆盖", async () => {
		const id = seedCrud({
			name: "old",
			sortOrder: 9,
			location: "footer",
			enabled: 0,
		});

		const updated = await viewed.update(crudEnv as never, id, {
			name: "only-name",
		});
		expect(updated).toEqual({
			id,
			name: "only-name",
			url: "",
			location: "navbar",
			sortOrder: 0,
			enabled: true,
		});
	});

	it("id 不存在时抛 notFoundMessage 文案且不写入", async () => {
		seedCrud({ name: "keep" });

		await expect(
			viewed.update(crudEnv as never, 99999, { name: "x" }),
		).rejects.toThrow("探针不存在");

		const rows = crudDb.prepare("SELECT name FROM crud_probe").all() as Array<{
			name: string;
		}>;
		expect(rows.map((r) => r.name)).toEqual(["keep"]);
	});

	it("normalize 抛错时透传，且无写入", async () => {
		const id = seedCrud({ name: "keep", sortOrder: 7 });

		await expect(
			viewed.update(crudEnv as never, id, { name: "" }),
		).rejects.toThrow(UserError);

		const raw = crudDb
			.prepare("SELECT name, sort_order FROM crud_probe WHERE id = ?")
			.get(id) as { name: string; sort_order: number };
		expect(raw.name).toBe("keep");
		expect(raw.sort_order).toBe(7);
	});
});

describe("createCrudService — remove", () => {
	beforeAll(openCrudDb);
	beforeEach(clearCrudRows);

	it("id 存在时删除并返回 true", async () => {
		const id = seedCrud({ name: "gone" });

		expect(await viewed.remove(crudEnv as never, id)).toBe(true);
		expect(await viewed.get(crudEnv as never, id)).toBeNull();
	});

	it("id 不存在时返回 false 且不抛错", async () => {
		expect(await viewed.remove(crudEnv as never, 99999)).toBe(false);
	});
});

// ---------------------------------------------------------------------------
// likes/service：点赞原子切换
// ---------------------------------------------------------------------------

const SLUG = "published-post";
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

interface TxOptions {
	/** 每条写语句执行前让出事件循环，给并发请求交错的机会 */
	yieldBeforeWrite?: boolean;
	/** 命中该正则的语句抛错，用于验证事务回滚 */
	failOn?: RegExp;
}

/**
 * 事务版 D1 桩：batch() 内部包 BEGIN/COMMIT，并发的 batch 用互斥队列串行化
 * —— 与真实 D1（batch 即一个 SQL 事务、单写者串行提交）一致。
 * 非 batch 的写语句会被记账，用来断言写路径没有绕开事务。
 */
function makeTxD1(target: DatabaseSync, options: TxOptions = {}) {
	const base = makeD1(target);
	let inBatch = false;
	let writesOutsideBatch = 0;
	let batchCalls = 0;
	let tail: Promise<unknown> = Promise.resolve();

	const wrap = (sql: string): D1StmtLike => {
		let args: unknown[] = [];
		const chain: D1StmtLike = {
			bind(...more: unknown[]) {
				args = [...args, ...more];
				return chain;
			},
			async run() {
				const isWrite = /^\s*(INSERT|UPDATE|DELETE)\b/i.test(sql);
				if (isWrite && !inBatch) writesOutsideBatch += 1;
				if (options.yieldBeforeWrite && isWrite) await tick();
				if (options.failOn?.test(sql)) throw new Error("boom");
				return base
					.prepare(sql)
					.bind(...args)
					.run();
			},
			async first<T = Record<string, unknown>>() {
				return base
					.prepare(sql)
					.bind(...args)
					.first<T>();
			},
			async all<T = Record<string, unknown>>() {
				return base
					.prepare(sql)
					.bind(...args)
					.all<T>();
			},
		};
		return chain;
	};

	async function runBatch(stmts: D1StmtLike[]) {
		target.exec("BEGIN");
		try {
			const results: unknown[] = [];
			for (const stmt of stmts) results.push(await stmt.run());
			target.exec("COMMIT");
			return results;
		} catch (error) {
			target.exec("ROLLBACK");
			throw error;
		}
	}

	return {
		prepare: wrap,
		async batch(stmts: D1StmtLike[]) {
			batchCalls += 1;
			const run = async () => {
				inBatch = true;
				try {
					return await runBatch(stmts);
				} finally {
					inBatch = false;
				}
			};
			const pending = tail.then(run, run);
			tail = pending.then(
				() => undefined,
				() => undefined,
			);
			return pending;
		},
		stats: () => ({ batchCalls, writesOutsideBatch }),
	};
}

let likesDb: DatabaseSync;

function openLikesDb(): void {
	likesDb = new DatabaseSync(":memory:");
	applyMigrations(likesDb);
}

function seedLikes(): void {
	likesDb.exec("DELETE FROM post_likes; DELETE FROM posts; DELETE FROM users;");
	likesDb.exec(
		`INSERT INTO posts (slug, title, date, published, r2_key)
		 VALUES ('${SLUG}', 'Published', '2026-01-01', 1, 'posts/published.md')`,
	);
	likesDb.exec(
		`INSERT INTO users (id, email, name) VALUES
		 ('u1', 'u1@test.local', 'U1'),
		 ('u2', 'u2@test.local', 'U2'),
		 ('u3', 'u3@test.local', 'U3')`,
	);
}

function likeRows(): number {
	const row = likesDb.prepare("SELECT COUNT(*) AS n FROM post_likes").get() as {
		n: number;
	};
	return Number(row.n);
}

/** 每次切换的响应自洽：单用户下 liked 只取决于自己那一行是否存在 */
function expectSelfConsistent(state: { count: number; liked: boolean }) {
	expect(state.count).toBe(state.liked ? 1 : 0);
}

describe("toggleLike 原子性", () => {
	beforeAll(openLikesDb);
	beforeEach(seedLikes);

	it("写操作全部在 batch 事务内完成，没有裸语句", async () => {
		const d1 = makeTxD1(likesDb, { yieldBeforeWrite: true });

		await toggleLike(d1 as never, SLUG, "u1");
		await toggleLike(d1 as never, SLUG, "u1");

		expect(d1.stats()).toEqual({ batchCalls: 2, writesOutsideBatch: 0 });
		expect(likeRows()).toBe(0);
	});

	it("同一用户两次并发切换 = 两次翻转，最终回到未点赞", async () => {
		const d1 = makeTxD1(likesDb, { yieldBeforeWrite: true });

		const states = await Promise.all([
			toggleLike(d1 as never, SLUG, "u1"),
			toggleLike(d1 as never, SLUG, "u1"),
		]);

		for (const state of states) expectSelfConsistent(state);
		expect(likeRows()).toBe(0);
	});

	it("不同用户并发点赞各自保留，最终计数一致", async () => {
		const d1 = makeTxD1(likesDb, { yieldBeforeWrite: true });

		const states = await Promise.all([
			toggleLike(d1 as never, SLUG, "u1"),
			toggleLike(d1 as never, SLUG, "u2"),
			toggleLike(d1 as never, SLUG, "u3"),
		]);

		for (const state of states) expect(state.liked).toBe(true);
		expect(likeRows()).toBe(3);
		const final = await toggleLike(d1 as never, SLUG, "u1");
		expect(final).toEqual({ count: 2, liked: false });
		expect(likeRows()).toBe(2);
	});

	it("事务内第二条语句失败时整体回滚，不会留下半次切换", async () => {
		likesDb.exec(
			`INSERT INTO post_likes (post_slug, user_id) VALUES ('${SLUG}', 'u1')`,
		);
		const d1 = makeTxD1(likesDb, { failOn: /INSERT INTO post_likes/i });

		await expect(toggleLike(d1 as never, SLUG, "u1")).rejects.toThrow("boom");
		expect(likeRows()).toBe(1);
		expect(d1.stats().writesOutsideBatch).toBe(0);
	});
});

// ---------------------------------------------------------------------------
// posts/service：搜索
// ---------------------------------------------------------------------------

// 双通道（FTS trigram + LIKE 兜底）后，mock 记录全部 bind 首参按序断言：
// [0] 是 FTS MATCH 短语，FTS 空结果时 [1] 是 LIKE 兜底模式
function makeDbMock(capture: { queries: string[] }) {
	return {
		prepare(_sql: string) {
			return {
				bind: (...args: unknown[]) => {
					capture.queries.push(args[0] as string);
					return {
						all: async () => ({ results: [] }),
					};
				},
			};
		},
	};
}

describe("searchPosts 关键词 FTS 转义（P2-3）", () => {
	it("双引号在关键词内被转义（防 FTS 语法注入）", async () => {
		const capture: { queries: string[] } = { queries: [] };
		const env = { DB: makeDbMock(capture) } as never;
		await searchPosts(env, 'say "hi"');
		// FTS5 中 "" 表示字面双引号，不会成为语法
		expect(capture.queries[0]).toBe('"say" AND """hi"""');
	});

	it("≥3 字 FTS 未命中时回退 LIKE 子串查询", async () => {
		const capture: { queries: string[] } = { queries: [] };
		const env = { DB: makeDbMock(capture) } as never;
		await searchPosts(env, "hello world");
		// 第一次是 FTS 短语，回退后第二次是 LIKE 模式
		expect(capture.queries[1]).toBe("%hello world%");
	});

	it("<3 字关键词直接走 LIKE 不查 FTS", async () => {
		const capture: { queries: string[] } = { queries: [] };
		const env = { DB: makeDbMock(capture) } as never;
		await searchPosts(env, "湿巾");
		expect(capture.queries).toHaveLength(1);
		expect(capture.queries[0]).toBe("%湿巾%");
	});

	it("空关键词不发起查询", async () => {
		const env = { DB: { prepare: vi.fn() } } as never;
		const result = await searchPosts(env, "   ");
		expect(result).toEqual([]);
		expect(
			(env.DB as { prepare: ReturnType<typeof vi.fn> }).prepare,
		).not.toHaveBeenCalled();
	});
});
