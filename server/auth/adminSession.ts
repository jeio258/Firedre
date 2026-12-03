import type { CloudflareEnv } from "../../types/env";
import { getAuthUser } from "./userSession";

// 后台身份唯一来源是 users.role（管理员也是用户）；admin_session 仅保留命名，
// 用于在登出时清除历史遗留 cookie，不再签发或解析。
export const ADMIN_SESSION_COOKIE = "admin_session";

// 密码哈希实现只在 password.ts 一处，这里保留旧导出名供既有调用方使用
export { BCRYPT_ROUNDS, hashPassword, isBcryptHash } from "./password";

/** 清除历史遗留的 admin_session cookie（不迁移、不读表，只让旧 cookie 立即失效） */
export function buildClearAdminSessionCookie(secure: boolean) {
	const parts = [
		`${ADMIN_SESSION_COOKIE}=`,
		"Path=/",
		"HttpOnly",
		"SameSite=Lax",
		"Max-Age=0",
	];
	if (secure) parts.push("Secure");
	return parts.join("; ");
}

export async function verifyAdminRequest(
	request: Request,
	env?: CloudflareEnv,
) {
	// 只认 users 会话：getAuthUser 已校验签名、有效期、封禁与密码指纹
	try {
		const me = await getAuthUser(request, env);
		return me?.role === "admin";
	} catch {
		return false;
	}
}

/**
 * setup-status 的 hasLegacyAdmin 字段保留原响应名，但语义已统一为
 * 「是否已存在 users.role='admin'」，不再读取 admin_users。
 */
export async function hasAdminRole(db: D1Database): Promise<boolean> {
	try {
		const row = await db
			.prepare("SELECT id FROM users WHERE role = 'admin' LIMIT 1")
			.first<{ id: string }>();
		return Boolean(row);
	} catch {
		return false;
	}
}

/** @deprecated 旧导出名，仅为兼容既有引用；语义已统一到 users.role */
export const hasLegacyAdmin = hasAdminRole;
