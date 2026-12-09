#!/usr/bin/env node
// 配置一致性门禁（单一入口）：设置字段矩阵 + 运行期静态配置读取。
// 两个检查各自独立、互不依赖；任一失败即整体失败，输出保留各自前缀便于定位。
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const CHECKS = [
	["settings-matrix", "check-settings-matrix.mjs"],
	["static-config", "check-static-config.mjs"],
];

let failed = 0;
for (const [name, file] of CHECKS) {
	const script = fileURLToPath(new URL(`./lib/${file}`, import.meta.url));
	const r = spawnSync(process.execPath, [script], { stdio: "inherit" });
	if (r.status !== 0) {
		console.error(`[check-config] ✗ ${name} 未通过`);
		failed++;
	}
}
if (failed) {
	console.error(`[check-config] ${failed}/${CHECKS.length} 项未通过`);
	process.exit(1);
}
console.log(`[check-config] ✓ ${CHECKS.length} 项配置门禁通过`);
