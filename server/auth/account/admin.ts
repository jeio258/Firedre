// 管理员写操作与邮件诊断集中在此，鉴权失败统一返回 401。

import type { CloudflareEnv } from "../../../types/env";
import { describeMailConfig, sendMail } from "../../mail";
import { verifyAdminRequest } from "../adminSession";
import { isValidEmail, type RegisterEnv } from "../register";
import { getAuthUser } from "../userSession";
import type { AccountResult } from "./register";
import { type AccountEnv, siteNameOf } from "./register";

/** 用户管理：封禁/解封（封禁=登录 403 + getAuthUser 拒绝，即时生效） */
export async function adminUserAction(input: {
	db: D1Database;
	env: CloudflareEnv;
	request: Request;
	body: unknown;
}): Promise<AccountResult> {
	const { db, env, request } = input;
	const isAdmin = await verifyAdminRequest(request, env);
	if (!isAdmin) return { status: 401, body: { message: "未授权" } };

	const body = input.body as { id?: string; action?: string } | null;
	if (!body?.id) return { status: 400, body: { message: "缺少用户 id" } };
	if (
		body.action !== "ban" &&
		body.action !== "unban" &&
		body.action !== "delete"
	)
		return { status: 400, body: { message: "未知的用户管理动作" } };

	const exists = await db
		.prepare("SELECT id, role FROM users WHERE id = ?")
		.bind(String(body.id))
		.first<{ id: string; role: string }>();
	if (!exists) return { status: 404, body: { message: "用户不存在" } };

	// 封禁防护：role=admin 的账号一律不可封禁。
	// 负负得正的风险很实际——管理员点自己的「封禁」会把自己锁在用户体系后台之外，
	// 且封禁是每请求校验 banned，解封也需要后台权限，容易变成自锁。
	if (exists.role === "admin" && body.action !== "delete")
		return {
			status: 403,
			body: { message: "管理员账号不可封禁，请先调整其角色" },
		};

	// ── 删除账号：.likes/绑定/权限级联清除，评论按 FK 置空保留为匿名内容 ──
	if (body.action === "delete") {
		const me = await getAuthUser(request, env);
		if (me?.id === String(body.id))
			return { status: 400, body: { message: "不能删除当前登录的账号" } };
		if (exists.role === "admin")
			return { status: 403, body: { message: "管理员账号不可删除" } };
		await db
			.prepare("DELETE FROM users WHERE id = ?")
			.bind(String(body.id))
			.run();
		return { body: { ok: true, deleted: true } };
	}

	const banned = body.action === "ban" ? 1 : 0;
	await db
		.prepare(
			"UPDATE users SET banned = ?, updated_at = datetime('now') WHERE id = ?",
		)
		.bind(banned, String(body.id))
		.run();

	return { body: { ok: true, banned } };
}

/** 邮件通道自检：真发一封，回显配置摘要与失败原文（注册接口吞结果的缺口靠这里暴露） */
export async function mailTest(input: {
	db: D1Database;
	env: AccountEnv;
	request: Request;
	body: unknown;
}): Promise<AccountResult> {
	const { db, env, request } = input;
	const isAdmin = await verifyAdminRequest(request, env);
	if (!isAdmin) return { status: 401, body: { message: "未授权" } };

	const body = input.body as { to?: string; provider?: string } | null;
	const to = String(body?.to || "").trim();
	if (!isValidEmail(to))
		return { status: 400, body: { message: "收件邮箱格式不正确" } };

	// provider 可覆盖线上默认通道，用于单独验证 SMTP/Brevo 而不改动生产配置。
	// SMTP 的 From 必须等于登录账号，否则 QQ 判伪造，故此处强制对齐 SMTP_USER。
	const chan = String(body?.provider || "")
		.trim()
		.toLowerCase();
	const testEnv =
		chan === "smtp"
			? {
					...env,
					MAIL_PROVIDER: "smtp",
					MAIL_FROM: env.SMTP_USER || env.MAIL_FROM,
				}
			: chan === "brevo"
				? { ...env, MAIL_PROVIDER: "brevo" }
				: env;

	const config = describeMailConfig(testEnv);
	const result = await sendMail(testEnv, {
		to,
		subject: `邮件通道自检 - ${await siteNameOf(db)}`,
		html: "<p>这是一封站点后台发出的邮件通道自检信，收到即表示发信通道可用。</p>",
	});
	return {
		status: result.ok && !result.skipped ? 200 : 502,
		cache: "private",
		body: {
			ok: result.ok && !result.skipped,
			channel: config.provider,
			skipped: result.skipped ?? false,
			reason: result.reason ?? null,
			error: result.error ?? null,
			config,
		},
	};
}

/** 邮件通道状态：配置摘要 + 最近 10 条发信记录（收件人脱敏） */
export async function mailStatus(input: {
	db: D1Database;
	env: CloudflareEnv;
	request: Request;
}): Promise<AccountResult> {
	const { db, env, request } = input;
	const isAdmin = await verifyAdminRequest(request, env);
	if (!isAdmin) return { status: 401, body: { message: "未授权" } };

	const { results } = await db
		.prepare(
			`SELECT created_at, status, subject, detail,
				        substr(to_email, 1, 1) || '***' AS to_masked
				 FROM mail_log ORDER BY created_at DESC LIMIT 10`,
		)
		.all();
	// Brevo 的 2xx 只代表"已接收"，真正投递结果在它自己的事件流里；
	// 用 Worker 出站身份查询（本机 IP 通常不在账号白名单内，查不到）
	let brevoEvents: unknown = null;
	if (env.MAIL_PROVIDER === "brevo" && env.BREVO_API_KEY) {
		try {
			const r = await fetch(
				"https://api.brevo.com/v3/smtp/statistics/events?limit=8&sort=desc",
				{
					headers: {
						"api-key": String(env.BREVO_API_KEY),
						accept: "application/json",
					},
					signal: AbortSignal.timeout(8000),
				},
			);
			brevoEvents = r.ok
				? ((await r.json()) as { events?: unknown }).events
				: {
						error: `HTTP ${r.status}`,
						body: (await r.text()).slice(0, 200),
					};
		} catch (e) {
			brevoEvents = { error: (e as Error).message };
		}
	}
	return {
		cache: "private",
		body: {
			config: describeMailConfig(env as RegisterEnv),
			recent: results || [],
			brevoEvents,
		},
	};
}
