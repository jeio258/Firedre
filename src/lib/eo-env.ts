// EdgeOne Makers 运行时适配：把 Cloudflare 的 D1 / R2 / caches.default 映射到
// 可通过 HTTP 访问的服务，使 server 层保持原有 `env.DB` / `env.BUCKET` 调用方式。
//
// - DB：Cloudflare D1 HTTP API（/accounts/{account}/d1/database/{db}/query）
// - BUCKET：S3 兼容 API（Cloudflare R2 或任意 S3）
// - caches.default：进程内 Map（提供 match / put / delete）
import { AwsClient } from "aws4fetch";
import { loadAdminEnv } from "../../server/auth/loadAdminEnv";

loadAdminEnv();

const P = process.env;
const HTTP_TIMEOUT_MS = 10_000;

function need(name: string): string {
	const v = P[name];
	if (!v) throw new Error(`EdgeOne 运行时缺少环境变量 ${name}`);
	return v;
}

// ---------------- D1 ----------------

interface D1ResultRow {
	[key: string]: unknown;
}

interface D1QueryItem {
	results?: D1ResultRow[];
	success?: boolean;
	meta?: Record<string, unknown>;
}

async function d1Request(
	body:
		| { sql: string; params: unknown[] }
		| { sql: string; params: unknown[] }[],
): Promise<{
	items: D1QueryItem[];
	status: number;
	ok: boolean;
	error?: string;
}> {
	const account = need("CF_ACCOUNT_ID");
	const dbId = need("D1_DATABASE_ID");
	const token = need("CF_API_TOKEN");
	const normalize = (p: unknown[]) =>
		p.map((v) => (v === undefined ? null : v));
	const payload = Array.isArray(body)
		? body.map((q) => ({ sql: q.sql, params: normalize(q.params) }))
		: { sql: body.sql, params: normalize(body.params) };
	const res = await fetch(
		P.D1_API_URL ||
			`https://api.cloudflare.com/client/v4/accounts/${account}/d1/database/${dbId}/query`,
		{
			method: "POST",
			headers: {
				Authorization: `Bearer ${token}`,
				"content-type": "application/json",
			},
			body: JSON.stringify(payload),
			signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
		},
	);
	const text = await res.text();
	let data: {
		success?: boolean;
		errors?: { message?: string }[];
		result?: D1QueryItem[];
	};
	try {
		data = JSON.parse(text);
	} catch {
		throw new Error(`D1 HTTP ${res.status}: ${text.slice(0, 120)}`);
	}
	if (!res.ok || !data.success) {
		return {
			items: [],
			status: res.status,
			ok: false,
			error: data.errors?.[0]?.message ?? `HTTP ${res.status}`,
		};
	}
	return { items: data.result ?? [], status: res.status, ok: true };
}

async function d1Query(
	sql: string,
	params: unknown[],
): Promise<{ results: D1ResultRow[]; meta: Record<string, unknown> }> {
	const r = await d1Request({ sql, params });
	if (!r.ok) throw new Error(`D1 error: ${r.error}`);
	const first = r.items[0];
	if (first?.success === false) {
		throw new Error(`D1 statement failed: ${sql.slice(0, 120)}`);
	}
	return {
		results: (first?.results ?? []) as D1ResultRow[],
		meta: (first?.meta ?? {}) as Record<string, unknown>,
	};
}

class EoStatement {
	readonly sql: string;
	readonly params: unknown[];

	constructor(sql: string, params: unknown[] = []) {
		this.sql = sql;
		this.params = params;
	}

	bind(...args: unknown[]) {
		return new EoStatement(this.sql, args);
	}

	async all<T = D1ResultRow>() {
		const r = await d1Query(this.sql, this.params);
		return { results: r.results as T[], success: true, meta: r.meta };
	}

	async first<T = D1ResultRow>(col?: string): Promise<T | null> {
		const r = await d1Query(this.sql, this.params);
		const row = r.results[0];
		if (!row) return null;
		return (col ? row[col] : row) as T;
	}

	async run() {
		const r = await d1Query(this.sql, this.params);
		return { success: true, meta: r.meta };
	}

	async raw<T = unknown[]>() {
		const r = await d1Query(this.sql, this.params);
		return r.results.map((row) => Object.values(row)) as T[];
	}
}

const DB = {
	prepare(sql: string) {
		return new EoStatement(sql);
	},
	async batch(stmts: EoStatement[]) {
		if (!stmts.length) return [];
		// 优先走 D1 HTTP API 原生数组批量（服务端单事务原子执行，逐条返回 meta.changes）
		const r = await d1Request(
			stmts.map((s) => ({ sql: s.sql, params: s.params })),
		);
		if (r.ok && r.items.length === stmts.length) {
			return r.items.map((item, i) => {
				if (item.success === false) {
					throw new Error(
						`D1 batch item ${i} failed: ${stmts[i].sql.slice(0, 120)}`,
					);
				}
				return {
					results: (item.results ?? []) as D1ResultRow[],
					success: true,
					meta: item.meta ?? {},
				};
			});
		}
		if (r.ok) {
			throw new Error(
				`D1 batch result count mismatch: expected ${stmts.length}, got ${r.items.length}`,
			);
		}
		// 数组批量不被支持时按顺序执行并检查每步结果，失败立即抛出
		const out: unknown[] = [];
		for (let i = 0; i < stmts.length; i++) {
			try {
				out.push(await stmts[i].all());
			} catch (err) {
				throw new Error(
					`D1 batch failed at statement ${i} (${stmts[i].sql.slice(0, 80)}): ${
						err instanceof Error ? err.message : String(err)
					}`,
				);
			}
		}
		return out;
	},
	async exec(sql: string) {
		const parts = sql
			.split(";")
			.map((x) => x.trim())
			.filter(Boolean);
		for (const part of parts) await d1Query(part, []);
		return { count: parts.length, duration: 0 };
	},
};

// ---------------- R2 (S3 API) ----------------

let s3Client: AwsClient | null = null;

function s3(): AwsClient {
	if (!s3Client) {
		s3Client = new AwsClient({
			accessKeyId: need("S3_ACCESS_KEY_ID"),
			secretAccessKey: need("S3_ACCESS_KEY_SECRET"),
			service: "s3",
			region: P.S3_REGION || "auto",
		});
	}
	return s3Client;
}

function s3Base(): string {
	const endpoint = need("S3_ENDPOINT").replace(/\/+$/, "");
	const bucket = P.S3_BUCKET || "firedre-blog";
	return `${endpoint}/${bucket}`;
}

function s3ObjectUrl(key: string): string {
	return `${s3Base()}/${key
		.split("/")
		.map((s) => encodeURIComponent(s))
		.join("/")}`;
}

class EoR2Object {
	readonly key: string;
	private res: Response;

	constructor(key: string, res: Response) {
		this.key = key;
		this.res = res;
	}

	get size() {
		return Number(this.res.headers.get("content-length") ?? 0);
	}

	get httpMetadata() {
		return {
			contentType: this.res.headers.get("content-type") ?? undefined,
		};
	}

	get customMetadata() {
		return {};
	}

	get body() {
		return this.res.body;
	}

	writeHttpMetadata(headers: Headers) {
		const contentType = this.res.headers.get("content-type");
		const contentLength = this.res.headers.get("content-length");
		const etag = this.res.headers.get("etag");
		if (contentType) headers.set("content-type", contentType);
		if (contentLength) headers.set("content-length", contentLength);
		if (etag) headers.set("etag", etag);
	}

	async text() {
		return this.res.text();
	}

	async json<T = unknown>() {
		return (await this.res.json()) as T;
	}

	async arrayBuffer() {
		return this.res.arrayBuffer();
	}

	async blob() {
		return this.res.blob();
	}
}

async function s3PutRaw(
	key: string,
	body: BodyInit,
	contentType?: string,
): Promise<void> {
	const headers: Record<string, string> = {};
	if (contentType) headers["content-type"] = contentType;
	const res = await s3().fetch(s3ObjectUrl(key), {
		method: "PUT",
		body,
		headers,
		signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
	});
	if (!res.ok) throw new Error(`R2 PUT ${res.status}: ${key}`);
}

const BUCKET = {
	async get(key: string) {
		const res = await s3().fetch(s3ObjectUrl(key), {
			method: "GET",
			signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
		});
		if (res.status === 404) return null;
		if (!res.ok) throw new Error(`R2 GET ${res.status}: ${key}`);
		return new EoR2Object(key, res);
	},

	async head(key: string) {
		const res = await s3().fetch(s3ObjectUrl(key), {
			method: "HEAD",
			signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
		});
		if (!res.ok) return null;
		return new EoR2Object(key, res);
	},

	async put(
		key: string,
		value: string | ArrayBuffer | Uint8Array | ReadableStream | Blob,
		options?: {
			httpMetadata?: { contentType?: string };
			customMetadata?: Record<string, string>;
		},
	) {
		let body: BodyInit;
		if (typeof value === "string") body = value;
		else if (value instanceof Uint8Array) body = new Uint8Array(value).buffer;
		else if (value instanceof ArrayBuffer) body = value;
		else body = value as BodyInit;
		await s3PutRaw(key, body, options?.httpMetadata?.contentType);
	},

	async delete(key: string | string[]) {
		const keys = Array.isArray(key) ? key : [key];
		if (!keys.length) return;
		if (keys.length > 1) {
			const xml = `<?xml version="1.0" encoding="UTF-8"?><Delete>${keys
				.map(
					(k) =>
						`<Object><Key>${k
							.replace(/&/g, "&amp;")
							.replace(/</g, "&lt;")
							.replace(/>/g, "&gt;")}</Key></Object>`,
				)
				.join("")}</Delete>`;
			const res = await s3().fetch(`${s3Base()}?delete`, {
				method: "POST",
				headers: { "content-type": "application/xml" },
				body: xml,
				signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
			});
			if (res.ok) {
				const bodyXml = await res.text();
				if (!bodyXml.includes("<Error>")) return;
			}
			// 批量删除不被支持或部分失败时回退逐个删除
		}
		for (const k of keys) {
			const res = await s3().fetch(s3ObjectUrl(k), {
				method: "DELETE",
				signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
			});
			if (!res.ok && res.status !== 404)
				throw new Error(`R2 DELETE ${res.status}: ${k}`);
		}
	},

	async list(options?: { prefix?: string; cursor?: string; limit?: number }) {
		const params = new URLSearchParams({ "list-type": "2" });
		if (options?.prefix) params.set("prefix", options.prefix);
		if (options?.cursor) params.set("continuation-token", options.cursor);
		if (options?.limit) params.set("max-keys", String(options.limit));
		const res = await s3().fetch(`${s3Base()}?${params.toString()}`, {
			method: "GET",
			signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
		});
		if (!res.ok) throw new Error(`R2 LIST ${res.status}`);
		const xml = await res.text();
		const objects: { key: string; size: number; uploaded: Date }[] = [];
		for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
			const block = m[1];
			const key = block.match(/<Key>([\s\S]*?)<\/Key>/)?.[1] ?? "";
			const size = Number(block.match(/<Size>(\d+)<\/Size>/)?.[1] ?? 0);
			const uploaded = new Date(
				block.match(/<LastModified>([^<]+)<\/LastModified>/)?.[1] ?? 0,
			);
			objects.push({
				key: decodeXmlEntities(key),
				size,
				uploaded,
			});
		}
		const truncated = /<IsTruncated>true<\/IsTruncated>/.test(xml);
		const rawCursor =
			xml.match(
				/<NextContinuationToken>([^<]+)<\/NextContinuationToken>/,
			)?.[1] ?? undefined;
		const cursor = rawCursor ? decodeXmlEntities(rawCursor) : undefined;
		return { objects, truncated, cursor };
	},
};

// ---------------- caches.default（进程内） ----------------

interface CacheEntry {
	expires: number;
	body: ArrayBuffer;
	status: number;
	headers: [string, string][];
}

function decodeXmlEntities(s: string): string {
	return s
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&apos;/g, "'")
		.replace(/&amp;/g, "&");
}

const cacheStore = new Map<string, CacheEntry>();
const CACHE_MAX_ENTRIES = 200;
const CACHE_MAX_ENTRY_BYTES = 2 * 1024 * 1024;
const CACHE_MAX_TOTAL_BYTES = 32 * 1024 * 1024;
let cacheTotalBytes = 0;

function cacheKeyOf(req: Request | string): string {
	return typeof req === "string" ? req : req.url;
}

function parseCacheTtlMs(header: string | null): number {
	if (!header) return 0;
	const sMaxAge = header.match(/(?:^|,)\s*s-maxage="?(\d+)/i)?.[1];
	const maxAge = header.match(/(?:^|,)\s*max-age="?(\d+)/i)?.[1];
	const seconds = Number(sMaxAge ?? maxAge ?? 0);
	return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0;
}

function deleteCacheEntry(key: string) {
	const existing = cacheStore.get(key);
	if (existing) {
		cacheTotalBytes -= existing.body.byteLength;
		cacheStore.delete(key);
	}
}

function evictLru() {
	while (
		cacheStore.size >= CACHE_MAX_ENTRIES ||
		cacheTotalBytes > CACHE_MAX_TOTAL_BYTES
	) {
		const oldestKey = cacheStore.keys().next().value;
		if (oldestKey === undefined) break;
		deleteCacheEntry(oldestKey);
	}
}

const defaultCache = {
	async match(req: Request | string): Promise<Response | null> {
		const key = cacheKeyOf(req);
		const entry = cacheStore.get(key);
		if (!entry) return null;
		if (Date.now() >= entry.expires) {
			deleteCacheEntry(key);
			return null;
		}
		// 刷新 LRU 顺序
		cacheStore.delete(key);
		cacheStore.set(key, entry);
		return new Response(entry.body.slice(0), {
			status: entry.status,
			headers: entry.headers,
		});
	},
	async put(req: Request | string, res: Response): Promise<void> {
		const key = cacheKeyOf(req);
		const ttlMs = parseCacheTtlMs(res.headers.get("cache-control"));
		if (ttlMs <= 0) {
			deleteCacheEntry(key);
			return;
		}
		const body = await res.arrayBuffer();
		if (body.byteLength > CACHE_MAX_ENTRY_BYTES) return;
		deleteCacheEntry(key);
		cacheStore.set(key, {
			expires: Date.now() + ttlMs,
			body,
			status: res.status,
			headers: [...res.headers.entries()],
		});
		cacheTotalBytes += body.byteLength;
		evictLru();
	},
	async delete(req: Request | string): Promise<boolean> {
		const key = cacheKeyOf(req);
		const existed = cacheStore.has(key);
		deleteCacheEntry(key);
		return existed;
	},
};

export const caches = { default: defaultCache };

// middleware 等代码直接使用全局 `caches.default`（Cloudflare 运行时提供），
// Node 环境没有该全局，这里补上同一实现
if (typeof (globalThis as { caches?: unknown }).caches === "undefined") {
	(globalThis as { caches?: unknown }).caches = caches;
}
const pendingTasks = new Set<Promise<unknown>>();

function trackWaitUntil(p: Promise<unknown>) {
	const tracked = Promise.resolve(p)
		.catch((err) => {
			console.error("[eo-env] waitUntil task rejected:", err);
		})
		.finally(() => {
			pendingTasks.delete(tracked);
		});
	pendingTasks.add(tracked);
}

/** 请求收尾或进程退出前可调用以等待所有后台任务完成 */
export async function flushWaitUntil(): Promise<void> {
	while (pendingTasks.size > 0) {
		await Promise.all([...pendingTasks]);
	}
}

export const context = {
	waitUntil(p: Promise<unknown>) {
		trackWaitUntil(p);
	},
	passThroughOnException() {},
};

// ---------------- env ----------------

const baseEnv: Record<string, unknown> = { DB, BUCKET };

/** CloudflareEnv 兼容对象：DB/BUCKET 为适配访问，其余字符串直接取 process.env */
export const env = new Proxy(baseEnv, {
	get(target, key) {
		if (typeof key !== "string") return undefined;
		if (key in target) return target[key];
		return P[key];
	},
	has() {
		return true;
	},
});
