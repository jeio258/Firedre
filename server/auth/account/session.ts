// 会话签发与身份解析集中在此，路由不再直接碰 Cookie 与用户查询。

import type { CloudflareEnv } from "../../../types/env";
import { buildClearAdminSessionCookie } from "../adminSession";
import { getRequestClientIp } from "../loginRateLimit";
import {
	handleOauthCallback,
	handleOauthStart,
	type OAuthProviderId,
} from "../oauth";
import { listUserPerms, PERM_IDS } from "../perms";
import { resolveUserEmail, verifyTurnstile } from "../register";
import {
	type AuthUser,
	buildClearUserSessionCookie,
	buildUserSessionCookie,
	createSessionToken,
	getAuthUser,
	sessionMaxAge,
	verifyPassword,
} from "../userSession";
import { publicUser } from "./profile";
import type { AccountEnv, AccountResult } from "./register";

export async function loginAccount(input: {
	db: D1Database;
	env: AccountEnv;
	request: Request;
	body: unknown;
}): Promise<AccountResult> {
	const { db, env, request } = input;
	const body = input.body as {
		email?: string;
		password?: string;
		remember?: boolean;
		turnstileToken?: string;
	} | null;
	if (!body) return { status: 400, body: { message: "请求体格式错误" } };

	const turnstile = await verifyTurnstile(
		env,
		String(body.turnstileToken || ""),
		getRequestClientIp(request),
		new URL(request.url).hostname,
	);
	if (!turnstile.ok)
		return {
			status: 403,
			body: { message: turnstile.message || "人机验证未通过" },
		};

	const email = String(body.email || "")
		.trim()
		.toLowerCase();
	const password = String(body.password || "");
	if (!email || !password)
		return { status: 400, body: { message: "邮箱与密码不能为空" } };

	// 先经别名解析（主邮箱或 user_emails 别名 → user_id），再按 id 取用户
	const resolvedId = await resolveUserEmail(db, email);
	const user = resolvedId
		? await db
				.prepare(
					`SELECT id, email, email_verified, name, avatar, bio, role, banned, created_at, password
             FROM users WHERE id = ?`,
				)
				.bind(resolvedId)
				.first<AuthUser & { password: string }>()
		: null;

	// 统一失败文案（不区分邮箱不存在/密码错误）
	if (!user) return { status: 401, body: { message: "邮箱或密码错误" } };

	// 明文兼容：若该账号的密码是手工写库时填的明文，比对通过后自动升级为 bcrypt 哈希
	const valid = await verifyPassword(password, user.password, async (hash) => {
		await db
			.prepare("UPDATE users SET password = ? WHERE id = ?")
			.bind(hash, user.id)
			.run();
	});
	if (!valid) return { status: 401, body: { message: "邮箱或密码错误" } };

	if (user.banned === 1)
		return { status: 403, body: { message: "该账号已被封禁" } };

	const token = await createSessionToken(user.id, user.role, env);
	const remember = body.remember !== false;
	return {
		noStore: true,
		body: { ok: true, user: publicUser(user) },
		cookie: buildUserSessionCookie(
			token,
			new URL(request.url).protocol === "https:",
			remember,
			sessionMaxAge(user.role),
		),
	};
}

export function logoutAccount(request: Request): AccountResult {
	// 旧版 admin_session 已不再被接受；一并清除，避免历史 cookie 长期残留
	const secure = new URL(request.url).protocol === "https:";
	return {
		noStore: true,
		body: { ok: true },
		cookie: [
			buildClearUserSessionCookie(secure),
			buildClearAdminSessionCookie(secure),
		],
	};
}

export async function getMe(input: {
	db: D1Database;
	env: CloudflareEnv;
	request: Request;
}): Promise<AccountResult> {
	const { db, env, request } = input;
	const me = await getAuthUser(request, env);
	if (!me)
		return {
			body: { authenticated: false, user: null },
			cache: "private",
		};

	// 别名邮箱一并返回（多邮箱身份，0007 user_emails）
	const aliasRows = await db
		.prepare(
			"SELECT email FROM user_emails WHERE user_id = ? ORDER BY created_at",
		)
		.bind(me.id)
		.all<{ email: string }>();
	return {
		body: {
			authenticated: true,
			user: publicUser(
				me,
				(aliasRows.results || []).map((r: { email: string }) => r.email),
			),
			isAdmin: me.role === "admin",
			canAccess:
				me.role === "admin" || (await listUserPerms(db, me.id)).length > 0,
			perms:
				me.role === "admin" ? [...PERM_IDS] : await listUserPerms(db, me.id),
		},
		cache: "private",
	};
}

export async function oauthAccount(input: {
	env: CloudflareEnv;
	request: Request;
	provider: OAuthProviderId;
	sub: string;
}): Promise<Response | AccountResult> {
	const { env, request, provider, sub } = input;
	if (sub === "start") return handleOauthStart(env, request, provider);
	if (sub === "callback") return handleOauthCallback(env, request, provider);
	return { status: 404, body: { message: "Not found" } };
}
