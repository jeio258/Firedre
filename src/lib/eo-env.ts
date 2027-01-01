// EdgeOne Makers 运行时适配：把 Cloudflare 的 D1 / R2 / caches.default 映射到
// 可通过 HTTP 访问的服务，使 server 层保持原有 `env.DB` / `env.BUCKET` 调用方式。
//
// - DB：Cloudflare D1 HTTP API（/accounts/{account}/d1/database/{db}/query）
// - BUCKET：S3 兼容 API（Cloudflare R2 或任意 S3）
// - caches.default：进程内 Map（提供 match / put / delete）
import { AwsClient } from "aws4fetch";

const P = process.env;

function need(name: string): string {
	const v = P[name];
	if (!v) throw new Error(`EdgeOne 运行时缺少环境变量 ${name}`);
	return v;
}

// ---------------- D1 ----------------

interface D1ResultRow {
	[key: string]: unknown;
}

async function d1Query(
	sql: string,
	params: unknown[],
): Promise<{ results: D1ResultRow[]; meta: Record<string, unknown> }> {
	const account = need("CF_ACCOUNT_ID");
	const dbId = need("D1_DATABASE_ID");
	const token = need("CF_API_TOKEN");
	const res = await fetch(
		`https://api.cloudflare.com/client/v4/accounts/${account}/d1/database/${dbId}/query`,
		{
			method: "POST",
			headers: {
				Authorization: `Bearer ${token}`,
				"content-type": "application/json",
			},
			body: JSON.stringify({
				sql,
				params: params.map((v) => (v === undefined ? null : v)),
			}),
		},
	);
	const text = await res.text();
	let data: {
		success?: boolean;
		errors?: { message?: string }[];
		result?: {
			results?: D1ResultRow[];
			success?: boolean;
			meta?: Record<string, unknown>;
		}[];
	};
	try {
		data = JSON.parse(text);
	} catch {
		throw new Error(`D1 HTTP ${res.status}: ${text.slice(0, 120)}`);
	}
	if (!res.ok || !data.success) {
		throw new Error(
			`D1 error: ${data.errors?.[0]?.message ?? `HTTP ${res.status}`}`,
		);
	}
	const first = data.result?.[0];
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
		const out: unknown[] = [];
		for (const s of stmts) out.push(await s.all());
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
	});
	if (!res.ok) throw new Error(`R2 PUT ${res.status}: ${key}`);
}

const BUCKET = {
	async get(key: string) {
		const res = await s3().fetch(s3ObjectUrl(key), { method: "GET" });
		if (res.status === 404) return null;
		if (!res.ok) throw new Error(`R2 GET ${res.status}: ${key}`);
		return new EoR2Object(key, res);
	},

	async head(key: string) {
		const res = await s3().fetch(s3ObjectUrl(key), { method: "HEAD" });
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
		else if (value instanceof Uint8Array) body = value;
		else if (value instanceof ArrayBuffer) body = value;
		else body = value as BodyInit;
		await s3PutRaw(key, body, options?.httpMetadata?.contentType);
	},

	async delete(key: string | string[]) {
		const keys = Array.isArray(key) ? key : [key];
		for (const k of keys) {
			const res = await s3().fetch(s3ObjectUrl(k), { method: "DELETE" });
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
				key: key
					.replace(/&amp;/g, "&")
					.replace(/&lt;/g, "<")
					.replace(/&gt;/g, ">"),
				size,
				uploaded,
			});
		}
		const truncated = /<IsTruncated>true<\/IsTruncated>/.test(xml);
		const cursor =
			xml.match(/<NextContinuationToken>([^<]+)<\/NextContinuationToken>/)?.[1] ??
			undefined;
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

const cacheStore = new Map<string, CacheEntry>();

function cacheKeyOf(req: Request | string): string {
	return typeof req === "string" ? req : req.url;
}

const defaultCache = {
	async match(req: Request | string): Promise<Response | null> {
		const key = cacheKeyOf(req);
		const entry = cacheStore.get(key);
		if (!entry) return null;
		if (entry.expires && Date.now() > entry.expires) {
			cacheStore.delete(key);
			return null;
		}
		return new Response(entry.body.slice(0), {
			status: entry.status,
			headers: entry.headers,
		});
	},
	async put(req: Request | string, res: Response): Promise<void> {
		if (cacheStore.size > 200) cacheStore.clear();
		const key = cacheKeyOf(req);
		const body = await res.arrayBuffer();
		const maxAge = Number(
			(res.headers.get("cache-control") || "").match(/max-age=(\d+)/)?.[1] ?? 0,
		);
		cacheStore.set(key, {
			expires: maxAge ? Date.now() + maxAge * 1000 : 0,
			body,
			status: res.status,
			headers: [...res.headers.entries()],
		});
	},
	async delete(req: Request | string): Promise<boolean> {
		return cacheStore.delete(cacheKeyOf(req));
	},
};

export const caches = { default: defaultCache };

// middleware 等代码直接使用全局 `caches.default`（Cloudflare 运行时提供），
// Node 环境没有该全局，这里补上同一实现
if (typeof (globalThis as { caches?: unknown }).caches === "undefined") {
	(globalThis as { caches?: unknown }).caches = caches;
}
export const context = {
	waitUntil(_p: Promise<unknown>) {},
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
