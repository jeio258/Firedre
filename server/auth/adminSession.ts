import type { CloudflareEnv } from "../../types/env";
import { getAuthUser } from "./userSession";

// 后台身份唯一来源是 users.role（管理员也是用户）；旧 admin_session 已整体移除。

// 密码哈希实现只在 password.ts 一处，这里保留旧导出名供既有调用方使用
export { BCRYPT_ROUNDS, hashPassword, isBcryptHash } from "./password";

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

/** 是否已存在 users.role='admin'（初始化状态判定） */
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

