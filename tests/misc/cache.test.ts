import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getNotice } from "../../server/notice/service";
import { bumpContentVersion } from "../../server/settings/service";
import {
	edgeCacheGet,
	edgeCacheGetResponse,
	edgeCachePutResponse,
	edgeCacheSet,
} from "../../server/utils/edgeCache";
import {
	readIsolateCache,
	writeIsolateCache,
} from "../../server/utils/isolateCache";
import { createLruTtlCache } from "../../server/utils/lruTtlCache";
import {
	buildHitHeaders,
	buildStoredHeaders,
	isCacheableResponse,
	withProxyGuard,
} from "../../src/lib/proxyCache";
import type { CloudflareEnv } from "../../types/env";

const CACHE_ORIGIN = "https://x/__c__";
const originalCaches = (globalThis as { caches?: unknown }).caches;

describe("edgeCache：Cache API 读写与降级", () => {
	const store = new Map<string, Response>();

	const installCacheApi = (impl?: {
		match(key: string): Promise<Response | undefined>;
		put(key: string, response: Response): Promise<void>;
	}) => {
		(globalThis as { caches?: unknown }).caches = {
			default: impl ?? {
				async match(key: string) {
					// 真实 Cache API 返回可读副本，原条目仍在
					return store.get(key)?.clone();
				},
				async put(key: string, response: Response) {
					store.set(key, response);
				},
			},
		};
	};

	beforeEach(() => {
		store.clear();
		installCacheApi();
	});

	afterEach(() => {
		(globalThis as { caches?: unknown }).caches = originalCaches;
	});

	it("写入后读回同一 body/status，cacheControl 覆盖 Cache-Control 且其余头保留", async () => {
		await edgeCachePutResponse(
			`${CACHE_ORIGIN}/1`,
			new Response("{}", {
				headers: {
					"Content-Type": "application/json; charset=utf-8",
					"Cache-Control": "private, no-store",
				},
			}),
			"public, max-age=0, s-maxage=60",
		);
		const hit = await edgeCacheGetResponse(`${CACHE_ORIGIN}/1`);
		expect(hit?.headers.get("Cache-Control")).toBe(
			"public, max-age=0, s-maxage=60",
		);
		expect(hit?.headers.get("Content-Type")).toBe(
			"application/json; charset=utf-8",
		);
		expect(store.size).toBe(1);

		await edgeCachePutResponse(
			`${CACHE_ORIGIN}/2`,
			new Response("hello", { status: 200 }),
		);
		const plain = await edgeCacheGetResponse(`${CACHE_ORIGIN}/2`);
		expect(plain?.status).toBe(200);
		expect(await plain?.text()).toBe("hello");
	});

	it("未命中/无 Cache API/Cache API 抛错 → 读 null、写静默跳过", async () => {
		expect(await edgeCacheGetResponse(`${CACHE_ORIGIN}/miss`)).toBeNull();

		(globalThis as { caches?: unknown }).caches = undefined;
		await expect(
			edgeCachePutResponse(`${CACHE_ORIGIN}/3`, new Response("x")),
		).resolves.toBeUndefined();
		expect(await edgeCacheGetResponse(`${CACHE_ORIGIN}/3`)).toBeNull();

		installCacheApi({
			async match(): Promise<Response> {
				throw new Error("boom");
			},
			async put(): Promise<void> {
				throw new Error("boom");
			},
		});
		await expect(
			edgeCachePutResponse(`${CACHE_ORIGIN}/4`, new Response("x")),
		).resolves.toBeUndefined();
		expect(await edgeCacheGetResponse(`${CACHE_ORIGIN}/4`)).toBeNull();
	});

	it("JSON 包装往返，validate 不通过返回 null", async () => {
		await edgeCacheSet("json:1", { a: 1 }, "public, max-age=60");
		const ok = await edgeCacheGet<{ a: number }>(
			"json:1",
			(v): v is { a: number } => typeof (v as { a: number }).a === "number",
		);
		expect(ok).toEqual({ a: 1 });

		await edgeCacheSet("json:2", { a: "x" }, "public, max-age=60");
		const bad = await edgeCacheGet<{ a: number }>(
			"json:2",
			(v): v is { a: number } => typeof (v as { a: number }).a === "number",
		);
		expect(bad).toBeNull();
	});
});

describe("isolateCache：版本化 + TTL", () => {
	it("版本命中返回值，版本或 TTL 变化 → miss", async () => {
		writeIsolateCache("t.hit", "v1", { a: 1 });
		expect(readIsolateCache("t.hit", "v1", 1000)).toEqual({ a: 1 });
		expect(readIsolateCache("t.hit", "v2", 1000)).toBeUndefined();

		writeIsolateCache("t.ttl", "v1", "x");
		await new Promise((r) => setTimeout(r, 20));
		expect(readIsolateCache("t.ttl", "v1", 5)).toBeUndefined();
	});

	it("slot 相互隔离", () => {
		writeIsolateCache("t.a", "v1", "A");
		writeIsolateCache("t.b", "v1", "B");
		expect(readIsolateCache("t.a", "v1")).toBe("A");
		expect(readIsolateCache("t.b", "v1")).toBe("B");
	});
});

describe("createLruTtlCache：LRU 淘汰、TTL 与失效", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("超容量淘汰最久未使用项，同键覆盖不增长", () => {
		const c = createLruTtlCache<number>(2);
		c.set("a", 1);
		c.set("b", 2);
		c.get("a"); // a 变最近使用
		c.set("c", 3);
		expect(c.get("a")).toBe(1);
		expect(c.get("b")).toBeUndefined();
		expect(c.get("c")).toBe(3);

		c.set("a", 2);
		expect(c.get("a")).toBe(2);
	});

	it("TTL 到期即 miss；条目级 TTL 覆盖缺省，<=0 永不过期", () => {
		vi.useFakeTimers();
		const c = createLruTtlCache<string>(4, 1000);
		c.set("k", "v");
		c.set("short", "s", 100);
		c.set("forever", "f", 0);
		vi.advanceTimersByTime(999);
		expect(c.get("k")).toBe("v");
		expect(c.get("short")).toBeUndefined();
		vi.advanceTimersByTime(10 * 60_000);
		expect(c.get("k")).toBeUndefined();
		expect(c.get("forever")).toBe("f");
	});

	it("invalidate 无参清空，前缀只清匹配项", () => {
		const c = createLruTtlCache<number>(8);
		c.set("admin:user:1", 1);
		c.set("admin:post:1", 3);
		c.invalidate("admin:user:");
		expect(c.get("admin:user:1")).toBeUndefined();
		expect(c.get("admin:post:1")).toBe(3);

		c.invalidate();
		expect(c.get("admin:post:1")).toBeUndefined();
	});
});

describe("proxyCache：可缓存判定、头还原与限流", () => {
	const res = (status: number) => new Response(null, { status });

	it("仅 2xx 可缓存，3xx/4xx/5xx 不入缓存", () => {
		for (const status of [200, 201, 204, 206]) {
			expect(isCacheableResponse(res(status))).toBe(true);
		}
		for (const status of [301, 304, 400, 403, 404, 429, 500, 503]) {
			expect(isCacheableResponse(res(status))).toBe(false);
		}
	});

	it("存储改用边缘 TTL 并另存原 Cache-Control，命中还原且不泄漏内部头", () => {
		const origin = (cc?: string) => {
			const h = new Headers({ "Content-Type": "application/json" });
			if (cc) h.set("Cache-Control", cc);
			return h;
		};

		const stored = buildStoredHeaders(origin("private, no-store"));
		expect(stored.get("Cache-Control")).toBe("public, max-age=300");
		expect(stored.get("X-Firedre-Origin-Cache-Control")).toBe(
			"private, no-store",
		);

		const hit = buildHitHeaders(stored);
		expect(hit.get("Cache-Control")).toBe("private, no-store");
		expect(hit.get("X-Firedre-Origin-Cache-Control")).toBeNull();
		expect(hit.get("X-Firedre-Cache")).toBe("HIT");

		// 旧条目：handler 未设 Cache-Control 时保持边缘 TTL
		const legacyHit = buildHitHeaders(buildStoredHeaders(origin()));
		expect(legacyHit.get("Cache-Control")).toBe("public, max-age=300");
	});

	it("withProxyGuard 原样返回 handler 响应（错误不被吞掉）", async () => {
		const url = () => new URL("https://example.com/api/bilibili?uid=guard");
		const ok = await withProxyGuard(
			new Request(url()),
			url(),
			async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
		);
		expect(ok.status).toBe(200);
		expect(await ok.text()).toContain("ok");

		const bad = await withProxyGuard(
			new Request(url()),
			url(),
			async () => new Response(JSON.stringify({ error: "x" }), { status: 400 }),
		);
		expect(bad.status).toBe(400);
	});

	it("同 IP 第 31 次请求返回 429 且不再执行 handler", async () => {
		const ip = "203.0.113.9";
		const req = () =>
			new Request("https://example.com/api/bilibili?uid=300s", {
				headers: { "CF-Connecting-IP": ip },
			});
		const url = new URL("https://example.com/api/bilibili?uid=300s");
		let handlerCalls = 0;
		const handler = async () => {
			handlerCalls += 1;
			return new Response("{}", { status: 200 });
		};
		for (let i = 0; i < 30; i++) {
			expect((await withProxyGuard(req(), url, handler)).status).toBe(200);
		}
		const blocked = await withProxyGuard(req(), url, handler);
		expect(blocked.status).toBe(429);
		expect(await blocked.text()).toContain("请求过于频繁");
		expect(handlerCalls).toBe(30);
	});
});

describe("getNotice：版本化缓存", () => {
	function makeEnv(row: unknown | null) {
		let calls = 0;
		const env = {
			DB: {
				prepare() {
					calls++;
					return {
						bind() {
							return { first: async () => row };
						},
					};
				},
			},
		} as unknown as CloudflareEnv;
		return { env, calls: () => calls };
	}

	const ROW = {
		id: 1,
		title: "公告",
		sections_json: JSON.stringify([{ label: "", lines: [{ text: "hi" }] }]),
		updated_at: "2026-01-01",
	};

	it("首次查 D1，同版本命中缓存；版本变化重新查", async () => {
		const { env, calls } = makeEnv(ROW);
		const a = await getNotice(env, "n.v1");
		expect(calls()).toBe(1);
		expect(a?.title).toBe("公告");
		expect(await getNotice(env, "n.v1")).toEqual(a);
		expect(calls()).toBe(1);
		await getNotice(env, "n.v2");
		expect(calls()).toBe(2);
	});

	it("无公告行（null）也缓存，避免每页白查", async () => {
		const { env, calls } = makeEnv(null);
		expect(await getNotice(env, "n.v4")).toBeNull();
		expect(await getNotice(env, "n.v4")).toBeNull();
		expect(calls()).toBe(1);
	});
});

describe("bumpContentVersion：容错与缓存失效", () => {
	it("版本递增失败不抛出（不拖垮已成功的主写）", async () => {
		const env = {
			DB: {
				prepare: () => {
					throw new Error("simulated d1 failure");
				},
			},
		} as unknown as Parameters<typeof bumpContentVersion>[0];
		await expect(bumpContentVersion(env)).resolves.toBeUndefined();
	});

	it("版本递增成功时清空 isolate 版本缓存", async () => {
		const g = globalThis as unknown as { __FIREDRE_VER_CACHE__?: unknown };
		g.__FIREDRE_VER_CACHE__ = { value: "1", at: Date.now() };
		const env = {
			DB: {
				prepare: () => ({
					bind: () => ({
						run: async () => ({
							success: true,
							meta: { changes: 1, last_row_id: 0 },
						}),
					}),
				}),
			},
		} as unknown as Parameters<typeof bumpContentVersion>[0];
		await bumpContentVersion(env);
		expect(g.__FIREDRE_VER_CACHE__).toBeUndefined();
	});
});
