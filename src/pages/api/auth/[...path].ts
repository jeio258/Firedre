// 前台用户认证 API（设计 DESIGN-USER-SYSTEM.md C/D.1/D.4/G.3）
// 路由只做方法/路径分发、CSRF 与限流，业务编排在 server/auth/account/*。
// OAuth（oauth/<provider>/start|callback，GET 302）仍由 server/auth/oauth.ts 处理。

import {
	adminUserAction,
	mailStatus,
	mailTest,
} from "@server/auth/account/admin";
import {
	changePassword,
	forgotPassword,
	resetPasswordAccount,
} from "@server/auth/account/password";
import { listAdminUsers, updateProfile } from "@server/auth/account/profile";
import {
	type AccountEnv,
	type AccountResult,
	getSetupStatus,
	registerAccount,
	resendAccountVerification,
	verifyAccountCode,
} from "@server/auth/account/register";
import {
	getMe,
	loginAccount,
	logoutAccount,
	oauthAccount,
} from "@server/auth/account/session";
import { isOAuthProvider } from "@server/auth/oauth";
import {
	isSameOriginRequest,
	originForbiddenResponse,
} from "@server/auth/userSession";
import { withRateLimit } from "@server/utils/rateLimiter";
import type { APIRoute } from "astro";
import { cfEnv, json, methodNotAllowed, serverError } from "../../../lib/api";
import { pathSegments } from "../../../lib/routePath";

export const prerender = false;

function jsonWithHeaders(
	data: unknown,
	status = 200,
	extraHeaders: Record<string, string | string[]> = {},
) {
	const headers = new Headers({
		"Content-Type": "application/json; charset=utf-8",
		"Cache-Control": "no-store",
	});
	for (const [name, value] of Object.entries(extraHeaders)) {
		if (Array.isArray(value)) {
			for (const one of value) headers.append(name, one);
		} else {
			headers.set(name, value);
		}
	}
	return new Response(JSON.stringify(data), { status, headers });
}

function respond(result: AccountResult | Response) {
	if (result instanceof Response) return result;
	const status = result.status ?? 200;
	if (result.noStore || result.cookie) {
		const cookies = result.cookie
			? Array.isArray(result.cookie)
				? result.cookie
				: [result.cookie]
			: [];
		return jsonWithHeaders(
			result.body,
			status,
			cookies.length ? { "Set-Cookie": cookies } : {},
		);
	}
	return json(result.body, status, result.cache ?? "default");
}

// ---------- POST ----------

export const POST: APIRoute = async ({ params, request }) => {
	const segments = pathSegments(params);
	const action = segments[0] || "";
	const accountEnv = cfEnv as AccountEnv;

	// 所有写 API 校验 Origin（设计 G.3 CSRF）
	if (!isSameOriginRequest(request)) return originForbiddenResponse();

	try {
		// ── 注册（防枚举：无论邮箱是否已存在，响应完全一致） ──
		if (action === "register") {
			return await withRateLimit(
				cfEnv,
				request,
				{
					windowMs: 60 * 60_000, // 10 次/时/IP（含校验失败；个人博客足够防滥用）
					maxRequests: 10,
					scope: "register",
				},
				async () => {
					const body = await request.json().catch(() => null);
					return respond(
						await registerAccount({
							db: cfEnv.DB,
							env: accountEnv,
							request,
							body,
						}),
					);
				},
			);
		}

		// ── 重发验证邮件（3 次/时/IP，统一响应防枚举） ──
		if (action === "resend") {
			return await withRateLimit(
				cfEnv,
				request,
				{
					windowMs: 60 * 60_000,
					maxRequests: 3,
					scope: "verify-resend",
				},
				async () => {
					const body = await request.json().catch(() => null);
					return respond(
						await resendAccountVerification({
							db: cfEnv.DB,
							env: accountEnv,
							request,
							body,
						}),
					);
				},
			);
		}

		// ── 验证码校验（10 次/时/IP；成功即签发会话；错误文案统一防枚举） ──
		if (action === "verify-code") {
			return await withRateLimit(
				cfEnv,
				request,
				{
					windowMs: 60 * 60_000,
					maxRequests: 10,
					scope: "verify-code",
				},
				async () => {
					const body = await request.json().catch(() => null);
					return respond(
						await verifyAccountCode({
							db: cfEnv.DB,
							env: accountEnv,
							request,
							body,
						}),
					);
				},
			);
		}

		// ── 登录（允许未验证账号登录；限流与后台 'login' 锁互不干扰） ──
		if (action === "login") {
			return await withRateLimit(
				cfEnv,
				request,
				{
					windowMs: 15 * 60_000, // 8 次/15 分钟/IP
					maxRequests: 8,
					scope: "user-login",
				},
				async () => {
					const body = await request.json().catch(() => null);
					return respond(
						await loginAccount({
							db: cfEnv.DB,
							env: accountEnv,
							request,
							body,
						}),
					);
				},
			);
		}

		// ── 忘记密码（防枚举：无论邮箱是否存在都返回成功） ──
		if (action === "forgot") {
			return await withRateLimit(
				cfEnv,
				request,
				{ windowMs: 60 * 60_000, maxRequests: 3, scope: "forgot" },
				async () => {
					const body = await request.json().catch(() => ({}));
					return respond(
						await forgotPassword({
							db: cfEnv.DB,
							env: accountEnv,
							request,
							body,
						}),
					);
				},
			);
		}

		// ── 重置密码（token 落地后签发会话） ──
		if (action === "reset") {
			return await withRateLimit(
				cfEnv,
				request,
				{ windowMs: 15 * 60_000, maxRequests: 10, scope: "reset" },
				async () => {
					const body = await request.json().catch(() => ({}));
					return respond(
						await resetPasswordAccount({
							db: cfEnv.DB,
							env: accountEnv,
							request,
							body,
						}),
					);
				},
			);
		}

		if (action === "logout") return respond(logoutAccount(request));

		// ── 邮件通道自检：真发一封，回显配置摘要与失败原文（管理员） ──
		if (action === "mail-test") {
			const body = await request.json().catch(() => null);
			return respond(
				await mailTest({
					db: cfEnv.DB,
					env: accountEnv,
					request,
					body,
				}),
			);
		}

		// ── 用户管理：封禁/解封（管理员鉴权；封禁=登录 403 + getAuthUser 拒绝，即时生效） ──
		if (action === "admin-users") {
			const body = await request.json().catch(() => null);
			return respond(
				await adminUserAction({
					db: cfEnv.DB,
					env: cfEnv,
					request,
					body,
				}),
			);
		}

		// ── 更新个人资料（昵称/头像/bio） ──
		if (action === "profile") {
			const body = await request.json().catch(() => null);
			return respond(
				await updateProfile({
					db: cfEnv.DB,
					env: cfEnv,
					request,
					body,
				}),
			);
		}

		// ── 修改密码（需当前密码，5 次/分钟/IP） ──
		if (action === "password") {
			return await withRateLimit(
				cfEnv,
				request,
				{
					windowMs: 60_000,
					maxRequests: 5,
					scope: "auth-password",
					failOpen: false,
				},
				async () => {
					const body = await request.json().catch(() => null);
					return respond(
						await changePassword({
							db: cfEnv.DB,
							env: accountEnv,
							request,
							body,
						}),
					);
				},
			);
		}

		// ── OAuth 只走 GET（start/callback），POST 明确拒绝 ──
		if (segments[0] === "oauth")
			return json({ message: "OAuth 登录仅支持 GET" }, 405);

		return json({ message: "Not found" }, 404);
	} catch (error) {
		return serverError(error);
	}
};

// ---------- GET ----------

export const GET: APIRoute = async ({ params, request }) => {
	const segments = pathSegments(params);
	const action = segments[0] || "";

	try {
		// ── 初始化状态：公开查询，供注册页判断是否进入「初始化站长」模式 ──
		if (action === "setup-status")
			return respond(await getSetupStatus(cfEnv.DB));

		// ── 用户管理：列表（后台面板用，管理员鉴权） ──
		if (action === "admin-users")
			return respond(
				await listAdminUsers({ db: cfEnv.DB, env: cfEnv, request }),
			);

		// ── 邮件通道状态：配置摘要 + 最近 10 条发信记录（管理员，收件人脱敏） ──
		if (action === "mail-status")
			return respond(await mailStatus({ db: cfEnv.DB, env: cfEnv, request }));

		// 登录态：未登录也返回 200 + authenticated:false（前端自查用）
		if (action === "me")
			return respond(await getMe({ db: cfEnv.DB, env: cfEnv, request }));

		// ── OAuth：start（302 授权页）/ callback（换 token → 三分支 → 登录）（D.2） ──
		if (segments[0] === "oauth") {
			const provider = segments[1] || "";
			const sub = segments[2] || "";
			if (!isOAuthProvider(provider))
				return json({ message: "不支持的登录方式" }, 404);
			// 限流复用 withRateLimit 新 scope 'oauth'（10 分钟 30 次/IP，覆盖 start+callback）
			return await withRateLimit(
				cfEnv,
				request,
				{
					windowMs: 10 * 60_000,
					maxRequests: 30,
					scope: "oauth",
				},
				async () =>
					respond(
						await oauthAccount({
							env: cfEnv,
							request,
							provider,
							sub,
						}),
					),
			);
		}

		return json({ message: "Not found" }, 404);
	} catch (error) {
		if (action === "me")
			return json({ authenticated: false, user: null }, 200, "private");
		return serverError(error);
	}
};

export const ALL: APIRoute = async () => methodNotAllowed(["GET", "POST"]);
