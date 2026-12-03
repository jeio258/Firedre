// 注册/验证码/初始化集中在此：防枚举响应文案只允许一处维护，避免各路由各写一份。

import type { CloudflareEnv } from "../../../types/env";
import { describeMailConfig } from "../../mail";
import { hasAdminRole } from "../adminSession";
import { getRequestClientIp } from "../loginRateLimit";
import {
	bootstrapOwner,
	type RegisterEnv,
	registerUser,
	resendVerification,
	verifySignupCode,
	verifyTurnstile,
} from "../register";
import { buildUserSessionCookie, createSessionToken } from "../userSession";

/** 认证服务同时需要邮件配置与 D1/会话密钥 */
export type AccountEnv = CloudflareEnv & RegisterEnv;

/** 路由负责把服务结果渲染成 Response；服务只决定状态、响应体与 Cookie。 */
export interface AccountResult {
	status?: number;
	body: unknown;
	/** 可返回多条 Set-Cookie（如登出同时清理 user_session 与历史 admin_session） */
	cookie?: string | string[];
	noStore?: boolean;
	cache?: "list" | "default" | "private";
}

/** 站点名（邮件主题用），读失败回退 Firedre */
export async function siteNameOf(db: D1Database): Promise<string> {
	try {
		const row = await db
			.prepare("SELECT value FROM site_settings WHERE key = 'basic'")
			.first<{ value: string }>();
		if (row?.value) {
			const v = JSON.parse(row.value) as { title?: string };
			if (v.title?.trim()) return v.title.trim();
		}
	} catch {
		// 忽略，用默认名
	}
	return "Firedre";
}

/**
 * 邮件通道是否就绪。只看服务端配置，与收件邮箱无关，
 * 因此用它改注册文案不会破坏「注册接口对已存在邮箱返回相同响应」的防枚举约束。
 */
export function mailReadiness(env: RegisterEnv): {
	ready: boolean;
	missing: string[];
} {
	const cfg = describeMailConfig(env);
	return { ready: cfg.missing.length === 0, missing: cfg.missing };
}

export async function isRegistrationAllowed(db: D1Database): Promise<boolean> {
	try {
		const row = await db
			.prepare("SELECT value FROM site_settings WHERE key = 'basic'")
			.first<{ value: string }>();
		if (!row?.value) return true;
		const v = JSON.parse(row.value) as { allowRegistration?: unknown };
		return v.allowRegistration !== false;
	} catch {
		return true;
	}
}

export async function needsSetup(db: D1Database): Promise<boolean> {
	try {
		const row = await db.prepare("SELECT id FROM users LIMIT 1").first();
		return !row;
	} catch {
		return false;
	}
}

/** 供注册页判断是否进入「初始化站长」模式 */
export async function getSetupStatus(db: D1Database): Promise<AccountResult> {
	return {
		body: {
			needsSetup: await needsSetup(db),
			// 字段名沿用前端契约，语义已改为 users.role='admin'（不再读 admin_users）
			hasLegacyAdmin: await hasAdminRole(db),
			allowRegistration: await isRegistrationAllowed(db),
		},
		cache: "private",
	};
}

/** 注册（防枚举：无论邮箱是否已存在，响应完全一致） */
export async function registerAccount(input: {
	db: D1Database;
	env: AccountEnv;
	request: Request;
	body: unknown;
}): Promise<AccountResult> {
	const { db, env, request } = input;
	const body = input.body as {
		email?: string;
		name?: string;
		password?: string;
		turnstileToken?: string;
		legacyPassword?: string;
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

	const firstUser = !(await db.prepare("SELECT id FROM users LIMIT 1").first());
	if (firstUser) {
		const boot = await bootstrapOwner(
			db,
			env,
			{
				email: String(body.email || ""),
				name: String(body.name || ""),
				password: String(body.password || ""),
				legacyPassword: body.legacyPassword
					? String(body.legacyPassword)
					: undefined,
			},
			new URL(request.url).origin,
			await siteNameOf(db),
		);
		if (!boot.ok)
			return {
				status: 400,
				body: { message: boot.message || "初始化失败", reason: boot.reason },
			};
		const token = await createSessionToken(boot.userId, "admin", env);
		return {
			body: { ok: true, setup: true },
			noStore: true,
			cookie: buildUserSessionCookie(
				token,
				new URL(request.url).protocol === "https:",
				true,
			),
		};
	}

	if (!(await isRegistrationAllowed(db)))
		return { status: 403, body: { message: "本站暂未开放注册" } };

	const outcome = await registerUser(
		db,
		env,
		{
			email: String(body.email || ""),
			name: String(body.name || ""),
			password: String(body.password || ""),
		},
		new URL(request.url).origin,
		await siteNameOf(db),
	);

	if (outcome.kind === "invalid")
		return { status: 400, body: { message: outcome.message } };

	// created 与 duplicate 同响应（防枚举）
	const mail = mailReadiness(env);
	if (!mail.ready)
		console.error(
			"[register] 邮件通道未就绪，验证信不会送达:",
			mail.missing.join("、"),
		);
	// 通道配好了也可能被服务端拒信（如 QQ SMTP 535 授权码失效/风控），
	// 这种失败必须如实告诉用户，否则用户等一封永远不来的信
	const mailFailed = outcome.kind === "created" && outcome.mailSent === false;
	if (mailFailed)
		console.error(
			"[register] 验证邮件发送失败，账号已创建但投递未成功:",
			body.email,
		);
	return {
		noStore: true,
		body: {
			ok: true,
			mailState: !mail.ready ? "not_ready" : mailFailed ? "failed" : "sent",
			message: !mail.ready
				? "注册已提交，但本站邮件服务暂未就绪，验证码可能发不出去，请联系站长处理。"
				: mailFailed
					? "账号已创建，但验证码邮件投递失败（发信服务器拒绝），请点「重新发送」重试，或联系站长处理。"
					: "注册提交成功！我们已向你的邮箱发送 6 位验证码，请查收并在下方输入（10 分钟内有效）。",
			// 仅调试：MAIL_DEBUG=1 时回显验证码明文，联调用，生产不配置该变量
			...(env.MAIL_DEBUG === "1" && outcome.kind === "created" && outcome.code
				? { devCode: outcome.code }
				: {}),
		},
	};
}

/** 重发验证邮件（统一响应防枚举） */
export async function resendAccountVerification(input: {
	db: D1Database;
	env: AccountEnv;
	request: Request;
	body: unknown;
}): Promise<AccountResult> {
	const { db, env, request } = input;
	const body = input.body as { email?: string } | null;
	if (!body || !String(body.email || "").trim())
		return { status: 400, body: { message: "请输入邮箱" } };

	await resendVerification(
		db,
		env,
		String(body.email),
		new URL(request.url).origin,
		await siteNameOf(db),
	);
	const mail = mailReadiness(env);
	if (!mail.ready)
		console.error(
			"[resend] 邮件通道未就绪，验证信不会送达:",
			mail.missing.join("、"),
		);
	return {
		noStore: true,
		body: {
			ok: true,
			message: mail.ready
				? "如果该邮箱已注册且尚未验证，验证码已发送，请查收。"
				: "如果该邮箱已注册且尚未验证，本站邮件服务暂未就绪，验证码可能发不出去，请联系站长处理。",
		},
	};
}

/** 验证码校验（成功即签发会话；错误文案统一防枚举） */
export async function verifyAccountCode(input: {
	db: D1Database;
	env: AccountEnv;
	request: Request;
	body: unknown;
}): Promise<AccountResult> {
	const { db, env, request } = input;
	const body = input.body as { email?: string; code?: string } | null;
	if (!body) return { status: 400, body: { message: "请求体格式错误" } };

	const result = await verifySignupCode(
		db,
		String(body.email || ""),
		String(body.code || ""),
	);
	// 不区分「码错/过期/已作废」，响应一致防枚举
	if (!result.ok)
		return {
			status: 400,
			body: { message: "验证码错误或已过期，请重试或重新获取" },
		};

	const user = await db
		.prepare("SELECT id, role FROM users WHERE id = ?")
		.bind(result.userId)
		.first<{ id: string; role: string }>();
	if (!user)
		return {
			status: 400,
			body: { message: "验证码错误或已过期，请重试或重新获取" },
		};

	const token = await createSessionToken(user.id, user.role, env);
	return {
		noStore: true,
		body: { ok: true, loggedIn: true },
		cookie: buildUserSessionCookie(
			token,
			new URL(request.url).protocol === "https:",
			true,
		),
	};
}
