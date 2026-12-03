// 幂等基线迁移（IF NOT EXISTS）：空库首次访问时自动建表，见 ensureSchema
import initSql from "../../migrations/0001_init.sql?raw";
import authorSql from "../../migrations/0002_post_author.sql?raw";
// 构建时内联默认文章源文（Workers 运行时无文件系统）
import firedreSource from "../../posts/firedre.md?raw";
import type { CloudflareEnv } from "../../types/env";
import { edgeCacheGet, edgeCacheSet } from "../utils/edgeCache";
import { sha256Hex } from "../utils/hash";
import { upsertPost } from "./service";

// 本 isolate 内已确认 schema 就绪（标记命中或本 isolate 探测通过），后续请求零额外往返
let schemaReady = false;
// 引导失败时间戳：冷却期内不重试 batch（防持久性故障逐请求重试），冷却后允许重试以自愈瞬时故障
let schemaFailedAt = 0;
const SCHEMA_RETRY_COOLDOWN_MS = 30_000;

// 「schema 已就绪」需跨 isolate 生效：只存内存布尔时，isolate 一回收，下一个访客又要多打一次
// D1 探针（跨区约 0.3s）。键里带迁移清单指纹，迁移一变键就变，旧标记自然失效无需清理。
// 键必须为绝对 URL——workerd 的 Cache API 对相对字符串抛 TypeError（同 posts/service 的用法）
const SCHEMA_CACHE_BASE = "https://firedre.invalid/__schema_ready__";
const SCHEMA_MARKER_CACHE_CONTROL = "public, max-age=0, s-maxage=86400";

// 指纹 = SHA-256(迁移文件名:内容字节数)：不用文件 mtime，Workers 运行时也无文件系统，
// ?raw 内联内容与字节数足以区分迁移版本（内容字节数按 UTF-8 编码后计，中文注释改动也能识别）
let schemaMarkerKey: Promise<string> | undefined;
function getSchemaMarkerKey(): Promise<string> {
	schemaMarkerKey ??= sha256Hex(
		[
			["0001_init.sql", initSql],
			["0002_post_author.sql", authorSql],
		]
			.map(([name, sql]) => `${name}:${new TextEncoder().encode(sql).length}`)
			.join("|"),
	).then((fingerprint) => `${SCHEMA_CACHE_BASE}/${fingerprint}`);
	return schemaMarkerKey;
}

// 引号感知的 SQL 语句拆分：D1.exec 按换行截断多行语句，无法执行本迁移文件；
// 分号仅在字符串字面量之外才视为语句结束（SQL 字符串用 '' 转义，成对翻转恰好正确）
function splitSqlStatements(sql: string): string[] {
	const statements: string[] = [];
	let current = "";
	let inString = false;
	for (const line of sql.split("\n")) {
		const trimmed = line.trimStart();
		if (!inString && (trimmed === "" || trimmed.startsWith("--"))) continue;
		for (const ch of line) {
			if (ch === "'") inString = !inString;
			else if (ch === ";" && !inString) {
				statements.push(current);
				current = "";
				continue;
			}
			current += ch;
		}
		current += "\n";
	}
	if (current.trim()) statements.push(current);
	return statements.map((s) => s.trim()).filter((s) => s.length > 0);
}

// 数据库 schema 引导：缺表（全新库未跑迁移）时执行幂等基线迁移，避免渲染层查询 500
export async function ensureSchema(env: CloudflareEnv): Promise<void> {
	if (schemaReady) return;
	// 命中跨 isolate 标记即视为就绪，跳过 D1 探针；Cache API 不可用时读失败返回 null，
	// 自然落回下面的探针路径（即原来的纯内存布尔行为）
	const markerKey = await getSchemaMarkerKey();
	const marker = await edgeCacheGet<{ ready: true }>(markerKey);
	if (marker?.ready === true) {
		schemaReady = true;
		return;
	}
	if (schemaFailedAt && Date.now() - schemaFailedAt < SCHEMA_RETRY_COOLDOWN_MS)
		return;
	let bootstrapFailed = false;
	try {
		await env.DB.prepare("SELECT 1 FROM site_settings LIMIT 1").run();
	} catch {
		// 表缺失 → 引导建表
		try {
			const statements = splitSqlStatements(initSql).map((sql) =>
				env.DB.prepare(sql),
			);
			await env.DB.batch(statements);
			console.log(
				`[bootstrap] 空库已自动应用基线迁移（${statements.length} 条语句）`,
			);
		} catch (e) {
			bootstrapFailed = true;
			console.warn("[bootstrap] 数据库初始化失败，页面将以空数据渲染", e);
		}
	}
	// 0001 基线不含 author_id（禁改既有迁移），单独探测补列：覆盖既有库升级与空库新装两条路径
	if (!bootstrapFailed) {
		try {
			await env.DB.prepare("SELECT author_id FROM posts LIMIT 1").run();
		} catch {
			try {
				const statements = splitSqlStatements(authorSql).map((sql) =>
					env.DB.prepare(sql),
				);
				await env.DB.batch(statements);
				console.log(
					`[bootstrap] 已应用文章归属迁移 0002（${statements.length} 条语句）`,
				);
			} catch (e) {
				bootstrapFailed = true;
				console.warn("[bootstrap] 0002 迁移应用失败", e);
			}
		}
	}
	if (bootstrapFailed) {
		schemaFailedAt = Date.now();
		return;
	}
	schemaReady = true;
	await edgeCacheSet(markerKey, { ready: true }, SCHEMA_MARKER_CACHE_CONTROL);
}

export async function ensureDefaultPosts(env: CloudflareEnv): Promise<void> {
	await ensureSchema(env);
	try {
		const row = await env.DB.prepare("SELECT COUNT(*) AS c FROM posts").first<{
			c: number;
		}>();
		if (row && Number(row.c) > 0) return;
		await upsertPost(env, "firedre", firedreSource);
	} catch {
		// seed 失败不影响渲染（页面以空数据兜底）
	}
}
