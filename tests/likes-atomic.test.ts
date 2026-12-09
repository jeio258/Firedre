import { DatabaseSync } from "node:sqlite";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { toggleLike } from "../server/likes/service";
import { type D1StmtLike, makeD1 } from "./helpers/d1";
import { applyMigrations } from "./helpers/migrations";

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

let db: DatabaseSync;

beforeAll(() => {
	db = new DatabaseSync(":memory:");
	applyMigrations(db);
});

beforeEach(() => {
	db.exec("DELETE FROM post_likes; DELETE FROM posts; DELETE FROM users;");
	db.exec(
		`INSERT INTO posts (slug, title, date, published, r2_key)
		 VALUES ('${SLUG}', 'Published', '2026-01-01', 1, 'posts/published.md')`,
	);
	db.exec(
		`INSERT INTO users (id, email, name) VALUES
		 ('u1', 'u1@test.local', 'U1'),
		 ('u2', 'u2@test.local', 'U2'),
		 ('u3', 'u3@test.local', 'U3')`,
	);
});

function rows(): number {
	const row = db.prepare("SELECT COUNT(*) AS n FROM post_likes").get() as {
		n: number;
	};
	return Number(row.n);
}

/** 每次切换的响应必须自洽：单用户下 liked 只取决于自己那一行是否存在 */
function expectSelfConsistent(state: { count: number; liked: boolean }) {
	expect(state.count).toBe(state.liked ? 1 : 0);
}

describe("toggleLike 原子性", () => {
	it("写操作全部在 batch 事务内完成，没有裸语句", async () => {
		const d1 = makeTxD1(db, { yieldBeforeWrite: true });

		await toggleLike(d1 as never, SLUG, "u1");
		await toggleLike(d1 as never, SLUG, "u1");

		expect(d1.stats()).toEqual({ batchCalls: 2, writesOutsideBatch: 0 });
		expect(rows()).toBe(0);
	});

	it("同一用户两次并发切换 = 两次翻转，最终回到未点赞", async () => {
		const d1 = makeTxD1(db, { yieldBeforeWrite: true });

		const states = await Promise.all([
			toggleLike(d1 as never, SLUG, "u1"),
			toggleLike(d1 as never, SLUG, "u1"),
		]);

		for (const state of states) expectSelfConsistent(state);
		expect(rows()).toBe(0);
	});

	it("同一用户 10 次并发切换后仍为未点赞，响应之间不出现矛盾计数", async () => {
		const d1 = makeTxD1(db, { yieldBeforeWrite: true });

		const states = await Promise.all(
			Array.from({ length: 10 }, () => toggleLike(d1 as never, SLUG, "u1")),
		);

		for (const state of states) expectSelfConsistent(state);
		expect(rows()).toBe(0);
		expect(d1.stats().writesOutsideBatch).toBe(0);
	});

	it("不同用户并发点赞各自保留，最终计数一致", async () => {
		const d1 = makeTxD1(db, { yieldBeforeWrite: true });

		const states = await Promise.all([
			toggleLike(d1 as never, SLUG, "u1"),
			toggleLike(d1 as never, SLUG, "u2"),
			toggleLike(d1 as never, SLUG, "u3"),
		]);

		for (const state of states) expect(state.liked).toBe(true);
		expect(rows()).toBe(3);
		const final = await toggleLike(d1 as never, SLUG, "u1");
		expect(final).toEqual({ count: 2, liked: false });
		expect(rows()).toBe(2);
	});

	it("事务内第二条语句失败时整体回滚，不会留下半次切换", async () => {
		db.exec(
			`INSERT INTO post_likes (post_slug, user_id) VALUES ('${SLUG}', 'u1')`,
		);
		const d1 = makeTxD1(db, { failOn: /INSERT INTO post_likes/i });

		await expect(toggleLike(d1 as never, SLUG, "u1")).rejects.toThrow("boom");
		expect(rows()).toBe(1);
		expect(d1.stats().writesOutsideBatch).toBe(0);
	});
});
