#!/usr/bin/env node
// QA 单一入口：按套件批量执行，替代分散的 qa:* 命令。
// 用法: node tests/e2e/run.mjs <smoke|visual|audit|baseline> [base-url]
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SUITES = {
	// 回归必需：SSR 渲染、后台写入、软导航监听器、面板矩阵
	smoke: ["smoke.mjs"],
	// 视觉门禁：几何+像素、计算样式指纹、像素级对比度
	visual: ["visual.mjs"],
	// 人工审计：全站、后台、全功能、线上只读采样
	audit: ["audit.mjs"],
	// 存量冻结：biome 诊断、@ts-nocheck/as any、陈旧类选择器
	baseline: ["baseline.mjs"],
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
	const r = spawnSync(process.execPath, [script, ...rest], {
		stdio: "inherit",
	});
	if (r.status !== 0) failed.push(file);
}
if (failed.length) {
	console.error(`\n[qa:${suite}] ✗ 未通过: ${failed.join(", ")}`);
	process.exit(1);
}
console.log(`\n[qa:${suite}] ✓ ${files.length} 个入口全部通过`);
