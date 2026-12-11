// 限流窗口与内存边界：合并自 rate-limit / rate-limiter-bound。
import { DatabaseSync } from "node:sqlite";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
	createD1LoginRateLimit,
	LOGIN_MAX_ATTEMPTS,
} from "../../server/auth/loginRateLimit";
import {
	checkD1RateLimit,
	checkMemoryRateLimit,
	MEMORY_STORE_MAX,
} from "../../server/utils/rateLimiter";
import { makeD1 } from "../helpers/d1";
import { applyMigrations } from "../helpers/migrations";

let db: DatabaseSync;

function openDb(): void {
	db = new DatabaseSync(":memory:");
	applyMigrations(db);
}

function clearLimits(): void {
	db.exec("DELETE FROM rate_limits");
}

describe("checkD1RateLimit 原子窗口限流", () => {
	beforeAll(openDb);
	beforeEach(clearLimits);

	it("达到上限前放行，第 max+1 次拒绝", async () => {
		const d1 = makeD1(db);
		const cfg = { windowMs: 60_000, maxRequests: 3 };
		expect((await checkD1RateLimit(d1, "k", cfg)).allowed).toBe(true);
		expect((await checkD1RateLimit(d1, "k", cfg)).allowed).toBe(true);
		expect((await checkD1RateLimit(d1, "k", cfg)).allowed).toBe(true);
		const denied = await checkD1RateLimit(d1, "k", cfg);
		expect(denied.allowed).toBe(false);
		expect(denied.retryAfterSec).toBeGreaterThan(0);
	});

	it("窗口滚动后重新放行且计数归位", async () => {
		const d1 = makeD1(db);
		const cfg = { windowMs: 60_000, maxRequests: 2 };
		await checkD1RateLimit(d1, "k", cfg);
		await checkD1RateLimit(d1, "k", cfg);
		expect((await checkD1RateLimit(d1, "k", cfg)).allowed).toBe(false);
		db.prepare(
			"UPDATE rate_limits SET window_started_at = window_started_at - ? WHERE key = 'k'",
		).run(cfg.windowMs);
		expect((await checkD1RateLimit(d1, "k", cfg)).allowed).toBe(true);
	});
});

describe("loginRateLimit 原子失败计数", () => {
	beforeAll(openDb);
	beforeEach(clearLimits);

	it("累计达到上限后锁定", async () => {
		const store = createD1LoginRateLimit(makeD1(db));
		for (let i = 0; i < LOGIN_MAX_ATTEMPTS - 1; i++) {
			await store.recordFailure("1.1.1.1");
		}
		expect((await store.check("1.1.1.1")).allowed).toBe(true);
		await store.recordFailure("1.1.1.1");
		const after = await store.check("1.1.1.1");
		expect(after.allowed).toBe(false);
		expect(after.retryAfterSec).toBeGreaterThan(0);
	});
});

describe("checkMemoryRateLimit 内存有界（P9）", () => {
	it("超过上限触发清理 → 早期 key 被重置（不再无界增长）", () => {
		const cfg = { windowMs: 60_000, maxRequests: 5 };
		// 填超过上限：应触发清理（无过期项则整体清空）
		for (let i = 0; i <= MEMORY_STORE_MAX; i++) {
			checkMemoryRateLimit(`bound.k${i}`, cfg);
		}
		// 早期 key 已被清理 → 再次访问视为新窗口（remaining = max-1）
		const r = checkMemoryRateLimit("bound.k0", cfg);
		expect(r.remaining).toBe(4);
	});
});
