#!/usr/bin/env node
// 存量冻结套件（合并 biome-baseline / nocheck-baseline / stale-class-refs）：
// biome 诊断只减不增、@ts-nocheck 与 as any 只减不增、字符串类选择器无改名残留。
// 用法: node tests/e2e/baseline.mjs [--update]
//   --update：重写 biome 基线（tests/e2e/biome-baseline.txt）
import { execFileSync, execSync } from "node:child_process";
import {
	existsSync,
	readFileSync,
	readdirSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { check, isMainModule, runSuites, summary } from "./lib.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

// ===== biome-baseline =====
const BIOME_BASELINE = fileURLToPath(
	new URL("./biome-baseline.txt", import.meta.url),
);
// 与 package.json 的 lint 脚本范围保持一致；上限取消防截断；JSON 输出全类别可靠解析
const BIOME_ARGS = [
	"biome",
	"check",
	"./src",
	"./server",
	"./shared",
	"./types",
	"--max-diagnostics=none",
	"--reporter=json",
	"--no-errors-on-unmatched",
];

function runBiome() {
	try {
		const out = execFileSync("npx", BIOME_ARGS, {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			maxBuffer: 64 * 1024 * 1024,
		});
		return JSON.parse(out);
	} catch (e) {
		// biome 发现诊断时退出码非 0，JSON 在 stdout
		try {
			return JSON.parse(String(e.stdout || ""));
		} catch {
			throw new Error(
				`biome 输出无法解析为 JSON，无法判定：${String(e.stderr || e.message || "").slice(0, 800)}`,
			);
		}
	}
}

// 基线粒度：文件 + 诊断类别 的出现次数（行号变化不误报；同文件同类别新增会被拦截）。
// 语法错误（parse/*）不进基线：出现即失败。
function countBiomeDiagnostics(json) {
	const counts = new Map();
	for (const d of json.diagnostics || []) {
		if (d.category.startsWith("parse/")) {
			throw new Error(
				`发现语法错误（不在基线范围，必须修复）：${d.location?.path} ${d.message}`,
			);
		}
		const key = `${d.location?.path} ${d.category}`;
		counts.set(key, (counts.get(key) || 0) + 1);
	}
	const sum = [...counts.values()].reduce((a, b) => a + b, 0);
	const total =
		(json.summary?.errors || 0) +
		(json.summary?.warnings || 0) +
		(json.summary?.infos || 0);
	if (total !== sum || (json.summary?.diagnosticsNotPrinted || 0) > 0) {
		throw new Error(
			`诊断完整性校验失败：summary 总数 ${total}，解析 ${sum} 条（diagnosticsNotPrinted=${json.summary?.diagnosticsNotPrinted}）`,
		);
	}
	return { counts, total };
}

export async function biomeBaseline(update) {
	let counts;
	let total;
	try {
		({ counts, total } = countBiomeDiagnostics(runBiome()));
	} catch (e) {
		check("biome 诊断可解析", false, String(e.message).slice(0, 300));
		return summary();
	}

	if (update) {
		const lines = [...counts.entries()]
			.sort(([a], [b]) => (a < b ? -1 : 1))
			.map(([k, n]) => `${k} ${n}`);
		writeFileSync(BIOME_BASELINE, lines.join("\n") + "\n");
		console.log(
			`基线已更新：${counts.size} 个文件/类别组合，共 ${total} 条诊断`,
		);
		check("biome 基线更新", true, `${counts.size} 组合 / ${total} 条`);
		return summary();
	}

	if (!existsSync(BIOME_BASELINE)) {
		check(
			"biome 基线文件存在",
			false,
			`未找到 ${BIOME_BASELINE}，请先运行 --update`,
		);
		return summary();
	}

	const base = new Map();
	for (const line of readFileSync(BIOME_BASELINE, "utf8")
		.split("\n")
		.filter(Boolean)) {
		const idx = line.lastIndexOf(" ");
		base.set(line.slice(0, idx), Number(line.slice(idx + 1)));
	}

	const added = [];
	for (const [k, n] of counts) {
		const b = base.get(k) || 0;
		if (n > b) added.push(`${k}: ${b} -> ${n}`);
	}
	if (added.length) {
		console.error("发现新增 biome 违规（基线冻结拦截）：");
		for (const a of added) console.error("  " + a);
		console.error("如属存量清理确认后的变化，请运行 --update");
	}
	check(
		"biome 无新增违规",
		added.length === 0,
		added.length
			? added.join("; ")
			: `当前 ${counts.size} 组合 / ${total} 条诊断`,
	);
	return summary();
}

// ===== nocheck-baseline =====
// 基线：首次运行时按当前存量固化（改动后同步下调，不上调）
const NOCHECK_BASELINE = {
	tsNocheckFiles: 0, // 2026-09-22 F 轮完成：全仓无 @ts-nocheck
	asAnyCount: 1, // 钉死为 1（仅剩 FontSetup 的 astro:assets 合规断言）
	// CSS 特异性债：只减不增（改样式时顺手收敛，不新增 !important）
	importantCount: 380,
};

function sh(cmd) {
	return execSync(cmd, { cwd: ROOT, encoding: "utf8" }).trim();
}

export async function nocheckBaseline() {
	const tsNocheckFiles = sh(
		`grep -rl "@ts-nocheck" src --include="*.astro" --include="*.ts" --include="*.svelte" | wc -l`,
	);
	const asAnyCount = sh(
		`grep -ro "as any" src --include="*.astro" --include="*.ts" --include="*.svelte" | wc -l`,
	);
	const importantCount = sh(`grep -ro "!important" src/styles | wc -l`);

	check(
		"@ts-nocheck 文件数不新增",
		Number(tsNocheckFiles) <= NOCHECK_BASELINE.tsNocheckFiles,
		`${tsNocheckFiles}/${NOCHECK_BASELINE.tsNocheckFiles}`,
	);
	check(
		"as any 次数不新增",
		Number(asAnyCount) <= NOCHECK_BASELINE.asAnyCount,
		`${asAnyCount}/${NOCHECK_BASELINE.asAnyCount}`,
	);
	check(
		"CSS !important 数量不新增",
		Number(importantCount) <= NOCHECK_BASELINE.importantCount,
		`${importantCount}/${NOCHECK_BASELINE.importantCount}`,
	);
	return summary();
}

// ===== stale-class-refs =====
// 防回归门禁：JS/Svelte/Astro 里「字符串形式」的类选择器在样式语料中有对应定义。
// 背景：2026-09-21 阶段2 改名把 markup 的 .dynamic-page 改为 .page-shell，
// 但 DynamicFeed.svelte 里 list.closest(".dynamic-page") 漏改 → 动态流静默不渲染。
// 本检查只盯项目命名空间（page-* / dynamic-*），避免与 Tailwind 工具类误报。
const SRC = join(ROOT, "src");

function walk(dir, extRe, acc = []) {
	for (const e of readdirSync(dir)) {
		const p = join(dir, e);
		if (statSync(p).isDirectory()) {
			walk(p, extRe, acc);
		} else if (extRe.test(e)) {
			acc.push(p);
		}
	}
	return acc;
}

// 样式语料：src/styles/** + 组件 <style> 块（Astro/Svelte）
// 组件文件只取 <style> 块——否则 JS 里的选择器字符串自己进语料（自证循环，灵敏度测试失效）
function cssCorpus() {
	const files = [
		...walk(join(SRC, "styles"), /\.(css|styl)$/),
		...walk(SRC, /\.(astro|svelte)$/),
	];
	const corpus = new Set();
	const selRe = /([.#])(page|dynamic)-[a-z0-9-]+/g;
	for (const f of files) {
		let t = readFileSync(f, "utf8");
		if (!f.startsWith(join(SRC, "styles"))) {
			t = [...t.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)]
				.map((m) => m[1])
				.join("\n");
		}
		for (const m of t.matchAll(selRe)) corpus.add(m[0]);
	}
	return corpus;
}

// 字符串选择器里的类 token（token 取完整匹配 cm[0]）
function refsInScripts() {
	const files = walk(SRC, /\.(ts|mjs|svelte|astro)$/);
	const selRe =
		/(?:querySelector|querySelectorAll|closest|matches|getElementById)\s*\(\s*[`"']([^`"']+)[`"']/g;
	const out = [];
	for (const f of files) {
		const t = readFileSync(f, "utf8");
		for (const m of t.matchAll(selRe)) {
			for (const cm of m[1].matchAll(/\.(page|dynamic)-[a-z0-9-]+/g)) {
				out.push({ file: f.replace(ROOT + "/", ""), token: cm[0] });
			}
		}
	}
	return out;
}

export async function staleClassRefs() {
	const corpus = cssCorpus();
	const refs = refsInScripts();
	// 允许列表：确为运行时动态拼接/无样式但属语义属性的可放这里（当前为空）
	const ALLOW = new Set([]);
	const stale = refs.filter((r) => !corpus.has(r.token) && !ALLOW.has(r.token));

	if (stale.length) {
		console.log("FAIL  字符串选择器引用了未定义的类名（疑似改名残留）:");
		for (const s of stale) console.log(`      ${s.file}: ${s.token}`);
	}
	check(
		"字符串选择器类名均在样式语料中",
		stale.length === 0,
		`扫描 ${refs.length} 处引用 / 语料 ${corpus.size} 条`,
	);
	return summary();
}

export async function run(argv = process.argv.slice(2)) {
	const update = argv.includes("--update");
	return runSuites("baseline", [
		["biome-baseline", () => biomeBaseline(update)],
		["nocheck-baseline", () => nocheckBaseline()],
		["stale-class-refs", () => staleClassRefs()],
	]);
}

if (isMainModule(import.meta.url)) {
	const ok = await run();
	process.exit(ok ? 0 : 1);
}
