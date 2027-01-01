// 密码流程集中在此，避免路由各自处理过期/重放与改密指纹。

import {
	requestPasswordReset,
	resetPassword,
	validatePassword,
} from "../register";
import {
	buildUserSessionCookie,
	createSessionToken,
	getAuthUser,
	hashPassword,
	reissueUserSessionCookie,
	verifyPassword,
} from "../userSession";
import {
	type AccountEnv,
	type AccountResult,
	mailReadiness,
	siteNameOf,
} from "./register";

export async function forgotPassword(input: {
	db: D1Database;
	env: AccountEnv;
	request: Request;
	body: unknown;
}): Promise<AccountResult> {
	const { db, env, request } = input;
	const body = input.body as { email?: string };

	await requestPasswordReset(
		db,
		env,
		String(body.email || ""),
		new URL(request.url).origin,
		await siteNameOf(db),
	);
	const mail = mailReadiness(env);
	if (!mail.ready)
		console.error(
			"[forgot] 邮件通道未就绪，重置信不会送达:",
			mail.missing.join("、"),
		);
	return {
		body: {
			ok: true,
			message: mail.ready
				? "如果该邮箱已注册，重置邮件已发送"
				: "如果该邮箱已注册，本站邮件服务暂未就绪，重置邮件可能发不出去，请联系站长处理。",
		},
	};
}

export async function resetPasswordAccount(input: {
	db: D1Database;
	env: AccountEnv;
	request: Request;
	body: unknown;
}): Promise<AccountResult> {
	const { db, env, request } = input;
	const body = input.body as { token?: string; password?: string };

	const result = await resetPassword(
		db,
		String(body.token || ""),
		String(body.password || ""),
	);
	if (!result.ok)
		return {
			status: 400,
			body: {
				message:
					result.reason === "expired"
						? "重置链接已失效，请重新申请"
						: "重置链接无效",
			},
		};

	const user = await db
		.prepare("SELECT id, role FROM users WHERE id = ?")
		.bind(result.userId)
		.first<{ id: string; role: string }>();
	if (!user) return { status: 400, body: { message: "用户不存在" } };

	const token = await createSessionToken(user.id, user.role, env);
	return {
		noStore: true,
		body: { ok: true },
		cookie: buildUserSessionCookie(
			token,
			new URL(request.url).protocol === "https:",
			true,
		),
	};
}

/** 修改密码（需当前密码；改密后旧密码指纹立即失效，当前会话 Cookie 重签保持登录） */
export async function changePassword(input: {
	db: D1Database;
	env: AccountEnv;
	request: Request;
	body: unknown;
}): Promise<AccountResult> {
	const { db, env, request } = input;
	const me = await getAuthUser(request, env);
	if (!me) return { status: 401, body: { message: "请先登录" } };

	const body = input.body as {
		currentPassword?: string;
		newPassword?: string;
	} | null;
	if (!body) return { status: 400, body: { message: "请求体格式错误" } };

	const current = String(body.currentPassword || "");
	const next = String(body.newPassword || "");
	if (!current || !next)
		return {
			status: 400,
			body: { message: "当前密码与新密码不能为空" },
		};

	const pwErr = validatePassword(next);
	if (pwErr) return { status: 400, body: { message: pwErr } };

	const row = await db
		.prepare("SELECT password FROM users WHERE id = ?")
		.bind(me.id)
		.first<{ password: string }>();
	if (!row) return { status: 401, body: { message: "请先登录" } };

	const valid = await verifyPassword(current, row.password);
	if (!valid) return { status: 403, body: { message: "当前密码不正确" } };
	if (current === next)
		return { status: 400, body: { message: "新密码不能与当前密码相同" } };

	await db
		.prepare(
			"UPDATE users SET password = ?, updated_at = datetime('now') WHERE id = ?",
		)
		.bind(await hashPassword(next), me.id)
		.run();

	return {
		noStore: true,
		body: { ok: true, message: "密码已更新" },
		cookie: await reissueUserSessionCookie(me.id, me.role, env, request),
	};
}
