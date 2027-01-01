#!/usr/bin/env node
// EdgeOne 部署收尾：@edgeone/astro 复制 node_modules 时会漏掉 pnpm 符号链接依赖，
// 这里把产物里被 external 的包（目前是 @iconify/utils）及其依赖真实复制进去。
import {
	cpSync,
	existsSync,
	readdirSync,
	readFileSync,
	realpathSync,
} from "node:fs";
import { isBuiltin } from "node:module";
import { resolve } from "node:path";

const root = process.cwd();
const targetNm = resolve(root, ".edgeone/cloud-functions/ssr-node/node_modules");
const seen = new Set();
const missing = new Set();

function copyPkg(name, parentReal, optional = false) {
	if (seen.has(name)) return;
	seen.add(name);
	const dest = resolve(targetNm, name);
	const already = existsSync(dest) && readdirSync(dest).length > 0;
	const candidates = [];
	// pnpm：依赖与父包同处 .pnpm/<pkg>/node_modules/（取父包所在的 node_modules 根）
	if (parentReal) {
		const m = parentReal.match(/^(.*[/\\]node_modules)[/\\]/);
		if (m) candidates.push(resolve(m[1], name));
	}
	candidates.push(resolve(root, "node_modules", name));
	const src = candidates.find((c) => existsSync(c));
	if (!src) {
		if (!optional) missing.add(name);
		return;
	}
	const real = realpathSync(src);
	if (!already) cpSync(real, dest, { recursive: true, dereference: true });
	try {
		const pkg = JSON.parse(readFileSync(resolve(real, "package.json"), "utf8"));
		const optionalDeps = new Set(Object.keys(pkg.optionalDependencies || {}));
		for (const d of Object.keys(pkg.dependencies || {})) {
			copyPkg(d, real, optionalDeps.has(d));
		}
		for (const d of optionalDeps) copyPkg(d, real, true);
	} catch {}
}

// 扫描产物里的 bare import，所有 external 包都补进 node_modules
const fnDir = resolve(root, ".edgeone/cloud-functions/ssr-node");
const files = [];
for (const d of [fnDir, ...["chunks"].map((sub) => resolve(fnDir, sub))]) {
	if (!existsSync(d)) continue;
	for (const f of readdirSync(d)) if (f.endsWith(".mjs") || f.endsWith(".js")) files.push(resolve(d, f));
}
const bare = new Set();
for (const f of files) {
	const code = readFileSync(f, "utf8");
	for (const m of code.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)["']([^"']+)["']/g)) {
		const spec = m[1];
		// 排除相对/绝对路径、# 内部 imports、URL 与协议前缀（https:、node:、cloudflare: 等）
		if (/^(?:[./#]|[a-zA-Z][a-zA-Z0-9+.-]*:)/.test(spec)) continue;
		const pkg = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0];
		if (pkg && !isBuiltin(pkg)) bare.add(pkg);
	}
}
for (const name of bare) copyPkg(name);

let rootOptional = {};
try {
	rootOptional = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")).optionalDependencies || {};
} catch {}
for (const name of Object.keys(rootOptional)) copyPkg(name, undefined, true);

console.log(`[eo-postbuild] copied packages: ${seen.size} (${[...seen].join(", ")})`);
if (missing.size > 0) {
	console.error(`[eo-postbuild] missing packages (${missing.size}): ${[...missing].join(", ")}`);
	process.exit(1);
}
