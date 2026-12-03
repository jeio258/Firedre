import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	edgeCacheGet,
	edgeCacheGetResponse,
	edgeCachePutResponse,
	edgeCacheSet,
} from "../server/utils/edgeCache";

const store = new Map<string, Response>();
const originalCaches = (globalThis as { caches?: unknown }).caches;

function installCacheApi(): void {
	(globalThis as { caches?: unknown }).caches = {
		default: {
			async match(key: string) {
				// 真实 Cache API 返回可读副本，原条目仍在
				return store.get(key)?.clone();
			},
			async put(key: string, response: Response) {
				store.set(key, response);
			},
		},
	};
}

beforeEach(() => {
	store.clear();
	installCacheApi();
});

afterEach(() => {
	(globalThis as { caches?: unknown }).caches = originalCaches;
});

describe("edgeCacheGetResponse / edgeCachePutResponse", () => {
	it("写入后读回同一 body 与 status", async () => {
		await edgeCachePutResponse(
			"https://x/__c__/1",
			new Response("hello", { status: 200 }),
		);
		const hit = await edgeCacheGetResponse("https://x/__c__/1");
		expect(hit?.status).toBe(200);
		expect(await hit?.text()).toBe("hello");
	});

	it("cacheControl 覆盖 Cache-Control，其余头保留", async () => {
		await edgeCachePutResponse(
			"https://x/__c__/2",
			new Response("{}", {
				headers: {
					"Content-Type": "application/json; charset=utf-8",
					"Cache-Control": "private, no-store",
				},
			}),
			"public, max-age=0, s-maxage=60",
		);
		const hit = await edgeCacheGetResponse("https://x/__c__/2");
		expect(hit?.headers.get("Cache-Control")).toBe(
			"public, max-age=0, s-maxage=60",
		);
		expect(hit?.headers.get("Content-Type")).toBe(
			"application/json; charset=utf-8",
		);
	});

	it("不给 cacheControl 时保持原头（代理路径自行构造 headers）", async () => {
		await edgeCachePutResponse(
			"https://x/__c__/3",
			new Response("b", {
				headers: { "Cache-Control": "public, max-age=300" },
			}),
		);
		const hit = await edgeCacheGetResponse("https://x/__c__/3");
		expect(hit?.headers.get("Cache-Control")).toBe("public, max-age=300");
	});

	it("未命中 → null", async () => {
		expect(await edgeCacheGetResponse("https://x/__c__/miss")).toBeNull();
	});

	it("无 caches 环境 → 读 null、写静默跳过", async () => {
		(globalThis as { caches?: unknown }).caches = undefined;
		await expect(
			edgeCachePutResponse("https://x/__c__/4", new Response("x")),
		).resolves.toBeUndefined();
		expect(await edgeCacheGetResponse("https://x/__c__/4")).toBeNull();
	});

	it("Cache API 抛错 → 读 null、写不抛", async () => {
		(globalThis as { caches?: unknown }).caches = {
			default: {
				async match(): Promise<Response> {
					throw new Error("boom");
				},
				async put(): Promise<void> {
					throw new Error("boom");
				},
			},
		};
		await expect(
			edgeCachePutResponse("https://x/__c__/5", new Response("x")),
		).resolves.toBeUndefined();
		expect(await edgeCacheGetResponse("https://x/__c__/5")).toBeNull();
	});
});

describe("edgeCacheGet / edgeCacheSet（JSON 包装保持不变）", () => {
	it("往返 + validate 通过", async () => {
		await edgeCacheSet("json:1", { a: 1 }, "public, max-age=60");
		const value = await edgeCacheGet<{ a: number }>(
			"json:1",
			(v): v is { a: number } => typeof (v as { a: number }).a === "number",
		);
		expect(value).toEqual({ a: 1 });
	});

	it("validate 不通过 → null", async () => {
		await edgeCacheSet("json:2", { a: "not-number" }, "public, max-age=60");
		const value = await edgeCacheGet<{ a: number }>(
			"json:2",
			(v): v is { a: number } => typeof (v as { a: number }).a === "number",
		);
		expect(value).toBeNull();
	});
});
