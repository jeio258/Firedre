#!/usr/bin/env node
// 部署后预热：按固定路径表顺序各 GET 一次，把边缘缓存从冷变热
//（实测冷 TTFB 769–2303ms，热 266–291ms）。
// 用法：node scripts/warmup.mjs [baseUrl]（也可用环境变量 WARMUP_BASE_URL）
import { performance } from "node:perf_hooks";

const DEFAULT_BASE_URL = "https://firedre.994613.xyz";
const POST_SAMPLE_SIZE = 3;

const baseUrl = (
	process.argv[2] ??
	process.env.WARMUP_BASE_URL ??
	DEFAULT_BASE_URL
).replace(/\/+$/, "");

async function fetchPostPaths() {
	const res = await fetch(
		`${baseUrl}/api/posts/?page=1&pageSize=${POST_SAMPLE_SIZE}`,
		{ headers: { accept: "application/json" } },
	);
	if (!res.ok) throw new Error(`文章列表接口返回 HTTP ${res.status}`);
	const data = await res.json();
	return (data.posts ?? [])
		.slice(0, POST_SAMPLE_SIZE)
		.map((post) => `/posts/${encodeURIComponent(String(post.slug))}/`);
}

function errorMessage(error) {
	return error instanceof Error ? error.message : String(error);
}

async function warm(path) {
	const started = performance.now();
	try {
		const res = await fetch(`${baseUrl}${path}`, {
			headers: { accept: "text/html" },
		});
		const ttfb = performance.now() - started;
		// 读尽响应体：HTML 生成/传输与边缘缓存写入都在此完成，只拿头不算热
		const body = await res.text();
		return {
			path,
			status: res.status,
			ttfb,
			// 字节数按 UTF-8 计：body.length 是 UTF-16 单元数，中文页会少算约 1/3
			bytes: new TextEncoder().encode(body).length,
			cacheStatus: res.headers.get("cf-cache-status") ?? "-",
			internal: res.headers.get("x-firedre-cache") ?? "-",
			error: res.ok ? "" : `HTTP ${res.status}`,
		};
	} catch (error) {
		return {
			path,
			status: 0,
			ttfb: performance.now() - started,
			bytes: 0,
			cacheStatus: "-",
			internal: "-",
			error: errorMessage(error),
		};
	}
}

function printTable(rows) {
	const header = [
		"路径".padEnd(46),
		"状态".padStart(4),
		"TTFB(ms)".padStart(10),
		"cf-cache-status".padStart(16),
		"x-firedre-cache".padStart(16),
		"字节".padStart(9),
	];
	console.log(header.join(" "));
	for (const row of rows) {
		console.log(
			[
				row.path.padEnd(46),
				String(row.status).padStart(4),
				row.ttfb.toFixed(1).padStart(10),
				row.cacheStatus.padStart(16),
				row.internal.padStart(16),
				String(row.bytes).padStart(9),
			].join(" "),
		);
		if (row.error) console.error(`  ✗ ${row.path} ${row.error}`);
	}
}

const paths = ["/", "/archive/", "/gallery/"];
try {
	paths.push(...(await fetchPostPaths()));
} catch (error) {
	console.error(`[warmup] 取文章 slug 失败：${errorMessage(error)}`);
	process.exitCode = 1;
}

console.log(`[warmup] base=${baseUrl} 路径数=${paths.length}`);
const rows = [];
for (const path of paths) rows.push(await warm(path));
printTable(rows);

const failed = rows.filter((row) => row.error);
const totalMs = rows.reduce((sum, row) => sum + row.ttfb, 0);
console.log(
	`[warmup] 完成：${rows.length} 条，失败 ${failed.length} 条，TTFB 合计 ${totalMs.toFixed(1)}ms`,
);
if (failed.length > 0) process.exitCode = 1;
