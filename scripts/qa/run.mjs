#!/usr/bin/env node
// QA 单一入口：按套件批量执行，替代 8 个分散的 qa:* 命令。
// 用法: node scripts/qa/run.mjs <smoke|visual|audit|baseline|hydrate> [base-url]
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SUITES = {
	// 回归必需：渲染、后台写入、软导航监听器、面板矩阵
	smoke: ["render-smoke.mjs", "admin-crud.mjs", "swup-listeners.mjs", "panel.mjs"],
	// 后台水合耗时：按轮测量并给出 p50/p95/max 与 PASS/FAIL
	hydrate: ["admin-hydrate.mjs"],
	// 视觉门禁：几何+像素、计算样式指纹、像素级对比度
	visual: ["visual.mjs", "style-snapshot.mjs", "contrast-pixel.mjs"],
	// 人工审计：全站、后台、全功能、线上只读采样
	audit: ["site-audit.mjs", "admin-audit.mjs", "full-audit.mjs", "live-audit.mjs"],
	// 存量冻结：biome 诊断、@ts-nocheck/as any
	baseline: ["biome-baseline.mjs", "nocheck-baseline.mjs"],
};

const [suite, ...rest] = process.argv.slice(2);
const files = SUITES[suite];
if (!files) {
	console.error(
		`[qa] 未知套件: ${suite || "(空)"}；可用: ${Object.keys(SUITES).join(" / ")}`,
	);
	process.exit(1);
}

const failed = [];
for (const file of files) {
	const script = fileURLToPath(new URL(`./${file}`, import.meta.url));
	console.log(`\n[qa:${suite}] ▶ ${file}`);
	const r = spawnSync(process.execPath, [script, ...rest], { stdio: "inherit" });
	if (r.status !== 0) failed.push(file);
}
if (failed.length) {
	console.error(`\n[qa:${suite}] ✗ 未通过: ${failed.join(", ")}`);
	process.exit(1);
}
console.log(`\n[qa:${suite}] ✓ ${files.length} 个脚本全部通过`);
