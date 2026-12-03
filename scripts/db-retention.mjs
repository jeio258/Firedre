#!/usr/bin/env node
// 只增不减表的留存清理：email_verifications 过期超 7 天、mail_log 超 90 天、rate_limits 静默超 7 天的行。
// 建议每周跑一次（手动或 CI），不要放进请求路径；wrangler.toml 无 cron。
// 用法：node scripts/db-retention.mjs [--dry-run]。风险：DELETE 不可恢复，先 --dry-run 核对行数。
import { execFileSync } from "node:child_process";

const DB = "firedre-blog";
const DRY_RUN = process.argv.includes("--dry-run");

// 表名/列名依据 migrations/0001_init.sql：email_verifications 248-256、mail_log 324-331、rate_limits 92-99
const TASKS = [
	{
		name: "email_verifications",
		where: "expires_at < datetime('now', '-7 days')",
		note: "过期 7 天以上的验证/重置 token（保留最近一周用于排障）",
	},
	{
		name: "mail_log",
		where: "created_at < datetime('now', '-90 days')",
		note: "90 天前的发信审计记录",
	},
	{
		name: "rate_limits",
		where: "updated_at < datetime('now', '-7 days')",
		note: "静默 7 天以上的限流残留行（与 rateLimiter.ts:113,120 的窗口清理互补）",
	},
];

function d1Json(sql) {
	const out = execFileSync(
		"npx",
		[
			"wrangler",
			"d1",
			"execute",
			DB,
			"--remote",
			"--yes",
			"--command",
			sql,
			"--json",
		],
		{ encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
	);
	const text = out.slice(out.indexOf("["));
	return JSON.parse(text);
}

function countRows(task) {
	const sql = `SELECT COUNT(*) AS n FROM ${task.name} WHERE ${task.where}`;
	const rows = d1Json(sql)[0].results;
	return { sql, count: Number(rows[0].n) };
}

function runTask(task) {
	const before = countRows(task);
	console.log(`\n== ${task.name} — ${task.note}`);
	console.log(`   count sql : ${before.sql}`);
	console.log(`   rows now  : ${before.count}`);

	const deleteSql = `DELETE FROM ${task.name} WHERE ${task.where}`;
	if (DRY_RUN) {
		console.log(`   delete sql: ${deleteSql}`);
		console.log(`   would delete: ${before.count}`);
		return;
	}

	console.log(`   delete sql: ${deleteSql}`);
	d1Json(deleteSql);
	const after = countRows({ name: task.name, where: task.where });
	console.log(`   rows after : ${after.count}`);
	console.log(`   deleted    : ${before.count - after.count}`);
}

console.log(`db-retention ${DRY_RUN ? "[dry-run] " : ""}target=${DB} (remote)`);
let exitCode = 0;
for (const task of TASKS) {
	try {
		runTask(task);
	} catch (error) {
		exitCode = 1;
		console.error(`\n!! ${task.name} 失败：${error.message}`);
		break;
	}
}
console.log(`\n${exitCode === 0 ? "ok" : "failed"}`);
process.exit(exitCode);
