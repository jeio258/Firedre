// user 投影集中在 publicUser，避免登录/me/资料更新三处字段漂移。

import type { CloudflareEnv } from "../../../types/env";
import { verifyAdminRequest } from "../adminSession";
import {
	type AuthUser,
	getAuthUser,
	validateProfilePatch,
} from "../userSession";
import type { AccountResult } from "./register";

export function publicUser(u: AuthUser, extraEmails: string[] = []) {
	return {
		id: u.id,
		email: u.email,
		emails: [u.email, ...extraEmails],
		emailVerified: u.email_verified === 1,
		name: u.name,
		avatar: u.avatar,
		bio: u.bio,
		role: u.role,
		createdAt: u.created_at,
	};
}

export async function updateProfile(input: {
	db: D1Database;
	env: CloudflareEnv;
	request: Request;
	body: unknown;
}): Promise<AccountResult> {
	const { db, env, request } = input;
	const me = await getAuthUser(request, env);
	if (!me) return { status: 401, body: { message: "请先登录" } };

	const body = input.body as {
		name?: string;
		avatar?: string;
		bio?: string;
	} | null;
	if (!body) return { status: 400, body: { message: "请求体格式错误" } };

	const patchErr = validateProfilePatch({
		name: body.name,
		avatar: body.avatar,
		bio: body.bio,
	});
	if (patchErr) return { status: 400, body: { message: patchErr } };

	await db
		.prepare(
			`UPDATE users SET name = ?, avatar = ?, bio = ?, updated_at = datetime('now')
         WHERE id = ?`,
		)
		.bind(
			(body.name ?? me.name).trim(),
			String(body.avatar ?? me.avatar).trim(),
			String(body.bio ?? me.bio).trim(),
			me.id,
		)
		.run();

	const updated = await getAuthUser(request, env);
	return {
		noStore: true,
		body: { ok: true, user: updated ? publicUser(updated) : null },
	};
}

/** 用户管理列表（后台面板用，管理员鉴权） */
export async function listAdminUsers(input: {
	db: D1Database;
	env: CloudflareEnv;
	request: Request;
}): Promise<AccountResult> {
	const { db, env, request } = input;
	const isAdmin = await verifyAdminRequest(request, env);
	if (!isAdmin) return { status: 401, body: { message: "未授权" } };

	const url = new URL(request.url);
	const page = Math.max(1, Number(url.searchParams.get("page") || 1));
	const pageSize = Math.min(
		100,
		Math.max(1, Number(url.searchParams.get("pageSize") || 20)),
	);
	const q = String(url.searchParams.get("q") || "").trim();
	const like = `%${q.replace(/([\\%_])/g, "\\$&")}%`;

	const where = q
		? "WHERE email LIKE ? ESCAPE '\\' OR name LIKE ? ESCAPE '\\'"
		: "";
	const params = q ? [like, like] : [];

	const total = await db
		.prepare(`SELECT count(*) AS n FROM users ${where}`)
		.bind(...params)
		.first<{ n: number }>();

	const { results } = await db
		.prepare(
			`SELECT u.id, u.email, u.name, u.avatar, u.email_verified, u.banned, u.role,
			        u.created_at,
			        (SELECT count(*) FROM oauth_accounts o WHERE o.user_id = u.id) AS oauth_count,
			        (SELECT count(*) FROM comments c WHERE c.user_id = u.id AND c.status != 'deleted') AS comment_count
			 FROM users u ${where}
				 ORDER BY u.created_at DESC
				 LIMIT ? OFFSET ?`,
		)
		.bind(...params, pageSize, (page - 1) * pageSize)
		.all();

	return {
		cache: "private",
		body: {
			users: (results || []).map((r0: unknown) => {
				const row = r0 as Record<string, unknown>;
				return {
					...row,
					email_verified: Number(row.email_verified),
					banned: Number(row.banned),
				};
			}),
			total: total?.n ?? 0,
			page,
			pageSize,
		},
	};
}
