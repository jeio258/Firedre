import type { CloudflareEnv } from "../../types/env";
import { sha256Hex } from "../utils/hash";
import { getAdminEnvFromProcess, loadAdminEnv } from "./loadAdminEnv";
import {
	base64urlDecode,
	base64urlEncode,
	parseCookies,
	signPayload,
	verifyPayload,
} from "./sessionCrypto";

export const ADMIN_SESSION_COOKIE = "admin_session";

export const ADMIN_SESSION_MAX_AGE = 60 * 60 * 4; // 4 hours

// 密码哈希实现只在 password.ts 一处，这里保留旧导出名供既有调用方使用
export { BCRYPT_ROUNDS, hashPassword, isBcryptHash } from "./password";

export interface AdminAuthEnv {
	SESSION_SECRET?: string;
}

export function getSecret(env: AdminAuthEnv): string {
	const secret = env.SESSION_SECRET?.trim();
	if (!secret) {
		throw new Error(
			"SESSION_SECRET 未配置。该密钥是会话签名密钥，后台无法登录。请在 Cloudflare Secrets 中设置 SESSION_SECRET。",
		);
	}
	return secret;
}

export async function createSessionToken(
	username: string,
	env: AdminAuthEnv,
	fingerprint = "",
) {
	const secret = getSecret(env);
	if (!secret) throw new Error("未配置 SESSION_SECRET");

	const exp = Date.now() + ADMIN_SESSION_MAX_AGE * 1000;
	const payload = base64urlEncode(
		JSON.stringify({
			u: username,
			exp,
			...(fingerprint ? { v: fingerprint } : {}),
		}),
	);
	const sig = await signPayload(payload, secret);
	return `${payload}.${sig}`;
}

// 密码哈希指纹：会话 token 携带，校验时与当前 password_hash 比对——改密即吊销旧会话
export async function passwordFingerprint(
	passwordHash: string,
): Promise<string> {
	return (await sha256Hex(passwordHash)).slice(0, 16);
}

export async function verifySessionToken(token: string, env: AdminAuthEnv) {
	const user = await getSessionUser(token, env);
	return Boolean(user);
}

export interface SessionPayload {
	u?: string;
	exp?: number;
	v?: string;
}

// 验签 + 有效期校验后返回完整 payload（含密码指纹 v）
export async function decodeSessionPayload(
	token: string,
	env: AdminAuthEnv,
): Promise<SessionPayload | null> {
	let secret: string;
	try {
		secret = getSecret(env);
	} catch {
		// secret 缺失时 GET 侧降级为未认证，避免公开路由 500；登录侧保留显式报错
		return null;
	}
	if (!secret || !token) return null;

	const [payload, sig] = token.split(".");
	if (!payload || !sig) return null;

	if (!(await verifyPayload(payload, sig, secret))) return null;

	try {
		const data = JSON.parse(base64urlDecode(payload)) as SessionPayload;
		if (!data.exp || Date.now() > data.exp) return null;
		return data;
	} catch {
		return null;
	}
}

export async function getSessionUser(token: string, env: AdminAuthEnv) {
	const data = await decodeSessionPayload(token, env);
	return data?.u || null;
}

export function getCookieValue(
	cookieHeader: string | null | undefined,
	name: string,
): string | null {
	return parseCookies(cookieHeader)[name] ?? null;
}

export function buildSessionCookie(token: string, secure: boolean) {
	const parts = [
		`${ADMIN_SESSION_COOKIE}=${encodeURIComponent(token)}`,
		"Path=/",
		"HttpOnly",
		"SameSite=Lax",
		`Max-Age=${ADMIN_SESSION_MAX_AGE}`,
	];
	if (secure) parts.push("Secure");
	return parts.join("; ");
}

export function resolveAdminEnv(env?: CloudflareEnv): AdminAuthEnv {
	if (env?.SESSION_SECRET) return env;

	loadAdminEnv();
	return getAdminEnvFromProcess();
}

export async function getAuthenticatedAdminUsername(
	request: Request,
	env?: CloudflareEnv,
): Promise<string | null> {
	const token = getCookieValue(
		request.headers.get("Cookie"),
		ADMIN_SESSION_COOKIE,
	);
	if (!token) return null;

	const adminEnv = resolveAdminEnv(env);
	const payload = await decodeSessionPayload(token, adminEnv);
	const username = payload?.u || null;
	if (!username) return null;

	if (env?.DB) {
		let row: { enabled: number; password_hash: string } | null;
		try {
			row = await env.DB.prepare(
				"SELECT enabled, password_hash FROM admin_users WHERE username = ?",
			)
				.bind(username)
				.first<{ enabled: number; password_hash: string }>();
		} catch {
			return null;
		}
		if (row?.enabled !== 1) return null;
		// 会话吊销：token 携带的密码指纹须与当前哈希一致（改密即失效）
		const fp = await passwordFingerprint(row.password_hash);
		if (!payload?.v || payload.v !== fp) return null;
	}

	return username;
}

export async function verifyAdminRequest(
	request: Request,
	env?: CloudflareEnv,
) {
	if (await getAuthenticatedAdminUsername(request, env)) return true;

	// 统一身份：users.role='admin' 即站长
	try {
		const { getAuthUser } = await import("./userSession");
		const me = await getAuthUser(request, env);
		return me?.role === "admin";
	} catch {
		return false;
	}
}

/** 旧库是否还存在 admin_users 行（首次初始化认领用） */
export async function hasLegacyAdmin(db: D1Database): Promise<boolean> {
	try {
		const row = await db
			.prepare("SELECT id FROM admin_users LIMIT 1")
			.first<{ id: string }>();
		return Boolean(row);
	} catch {
		return false;
	}
}
