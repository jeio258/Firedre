#!/usr/bin/env node
// 构建收尾（单一入口）：_routes.json 折叠 + _worker.js 压缩。
// 两步都在 astro build 之后执行，顺序不可颠倒（先折叠路由，再压缩 worker）。
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { transformSync } from "esbuild";

const dist = (p) => fileURLToPath(new URL(`../dist/${p}`, import.meta.url));

/** 折叠 _routes.json：静态前缀合并为通配；超上限直接失败，不静默截断 */
function collapseRoutes() {
	const routesFile = dist("_routes.json");
	const COLLAPSE_PREFIXES = ["/assets/", "/favicon/", "/katex/"];
	const MAX_RULES = 100;

	const routes = JSON.parse(readFileSync(routesFile, "utf8"));
	const exclude = Array.isArray(routes.exclude) ? routes.exclude : [];
	const underPrefix = (rule) =>
		COLLAPSE_PREFIXES.some((p) => rule === p.slice(0, -1) || rule.startsWith(p));
	const merged = [
		...COLLAPSE_PREFIXES.map((p) => `${p}*`),
		...exclude.filter((rule) => !underPrefix(rule)),
	];

	if (merged.length > MAX_RULES) {
		console.error(
			`[postbuild] ✗ 折叠后规则数 ${merged.length} 超过上限 ${MAX_RULES}，拒绝静默截断。超出项：`,
		);
		for (const rule of merged.slice(MAX_RULES)) console.error(`      ${rule}`);
		process.exit(1);
	}
	routes.exclude = merged;
	writeFileSync(routesFile, `${JSON.stringify(routes, null, 2)}\n`, "utf8");
}

/** 压缩 _worker.js：esbuild transform（非 bundle），保留外部导入 */
function minifyWorker() {
	const workerFile = dist("_worker.js/index.js");
	let src;
	try {
		src = readFileSync(workerFile, "utf8");
	} catch {
		console.error(
			"[postbuild] ✗ 未找到 dist/_worker.js/index.js（构建产物结构可能已变）",
		);
		process.exit(1);
	}

	const out = transformSync(src, {
		minify: true,
		// 此处关闭 keepNames：开启后它会把类字段改写为 static{} 块，Cloudflare 发布阶段会抛
		// Object.defineProperty called on non-object；下方断言兜底。
		format: "esm",
		target: "esnext",
		legalComments: "none",
	}).code;

	const staticBlocks = (out.match(/static\s*\{/g) || []).length;
	if (staticBlocks > 0) {
		console.error(
			`[postbuild] ✗ 压缩后出现 ${staticBlocks} 个 static 块（keepNames 的典型副作用），已中止构建。`,
		);
		process.exit(1);
	}

	const mb = (n) => `${(n / 1024 / 1024).toFixed(2)} MB`;
	if (out.length >= src.length) {
		console.log(`[postbuild] 压缩无收益，保留原文件（${mb(src.length)}）`);
		return;
	}
	writeFileSync(workerFile, out);
	statSync(workerFile);
	console.log(
		`[postbuild] ✓ _worker.js/index.js ${mb(src.length)} → ${mb(out.length)}` +
			`（-${(100 - (out.length / src.length) * 100).toFixed(0)}%）`,
	);
}

collapseRoutes();
minifyWorker();
