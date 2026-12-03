import { DatabaseSync } from "node:sqlite";
import bcrypt from "bcryptjs";
import { beforeEach, describe, expect, it } from "vitest";
import {
	ADMIN_SESSION_COOKIE,
	buildClearAdminSessionCookie,
	hasAdminRole,
	isBcryptHash,
	verifyAdminRequest,
} from "../server/auth/adminSession";
import {
	createSessionToken,
	USER_SESSION_COOKIE,
} from "../server/auth/userSession";
import type { CloudflareEnv } from "../types/env";
import { makeD1 } from "./helpers/d1";
import { applyMigrations } from "./helpers/migrations";

const SECRET = "test-user-session-secret-0123456789abcdef";

let db: DatabaseSync;

beforeEach(() => {
	db = new DatabaseSync(":memory:");
	applyMigrations(db);
	db.exec("DELETE FROM admin_users");
	db.exec("DELETE FROM users");
});

function testEnv(): CloudflareEnv {
	return {
		DB: makeD1(db),
		USER_SESSION_SECRET: SECRET,
	} as unknown as CloudflareEnv;
}

function seedUser(role = "user", banned = 0): string {
	const id = crypto.randomUUID();
	db.prepare(
		"INSERT INTO users (id, email, email_verified, name, password, role, banned) VALUES (?, ?, 1, ?, ?, ?, ?)",
	).run(id, `${id}@example.com`, `昵称-${id}`, "hash-1", role, banned);
	return id;
}

function requestWithCookie(name: string, value: string): Request {
	return new Request("https://example.com/admin/", {
		headers: { Cookie: `${name}=${value}` },
	});
}

describe("isBcryptHash", () => {
	it("should return true for valid bcrypt hashes", async () => {
		const hash = await bcrypt.hash("test-password", 10);
		expect(isBcryptHash(hash)).toBe(true);
	});

	it("should return false for plaintext passwords", () => {
		expect(isBcryptHash("my-secret-password")).toBe(false);
		expect(isBcryptHash("admin123")).toBe(false);
		expect(isBcryptHash("")).toBe(false);
	});

	it("should return false for truncated or malformed hashes", () => {
		expect(isBcryptHash("$2b$10$abcdefghijklmnopqrstuv")).toBe(false);
		expect(isBcryptHash("$2b$10$x")).toBe(false);
	});

	it("should recognize all bcrypt variants", async () => {
		const hash2b = await bcrypt.hash("test", 10);
		expect(hash2b.startsWith("$2b$")).toBe(true);
		expect(isBcryptHash(hash2b)).toBe(true);
	});
});

describe("verifyAdminRequest 只认 users.role='admin'", () => {
	it("未带会话 → 拒绝", async () => {
		await expect(
			verifyAdminRequest(new Request("https://example.com/admin/"), testEnv()),
		).resolves.toBe(false);
	});

	it("普通用户 → 拒绝", async () => {
		const id = seedUser("user");
		const token = await createSessionToken(id, "user", testEnv());
		await expect(
			verifyAdminRequest(
				requestWithCookie(USER_SESSION_COOKIE, token),
				testEnv(),
			),
		).resolves.toBe(false);
	});

	it("users.role='admin' → 通过", async () => {
		const id = seedUser("admin");
		const token = await createSessionToken(id, "admin", testEnv());
		await expect(
			verifyAdminRequest(
				requestWithCookie(USER_SESSION_COOKIE, token),
				testEnv(),
			),
		).resolves.toBe(true);
	});

	it("被封禁的管理员 → 拒绝", async () => {
		const id = seedUser("admin", 1);
		const token = await createSessionToken(id, "admin", testEnv());
		await expect(
			verifyAdminRequest(
				requestWithCookie(USER_SESSION_COOKIE, token),
				testEnv(),
			),
		).resolves.toBe(false);
	});

	it("伪造签名的用户会话 → 拒绝", async () => {
		const id = seedUser("admin");
		const token = await createSessionToken(id, "admin", testEnv());
		const tampered = `${token.split(".")[0]}.forged`;
		await expect(
			verifyAdminRequest(
				requestWithCookie(USER_SESSION_COOKIE, tampered),
				testEnv(),
			),
		).resolves.toBe(false);
	});

	it("legacy admin_session cookie 不再被接受", async () => {
		seedUser("admin");
		await expect(
			verifyAdminRequest(
				requestWithCookie(ADMIN_SESSION_COOKIE, "legacy-token"),
				testEnv(),
			),
		).resolves.toBe(false);
	});

	it("同时带 legacy admin_session 与普通用户会话 → 仍拒绝", async () => {
		const id = seedUser("user");
		const token = await createSessionToken(id, "user", testEnv());
		const request = new Request("https://example.com/admin/", {
			headers: {
				Cookie: `${ADMIN_SESSION_COOKIE}=legacy-token; ${USER_SESSION_COOKIE}=${token}`,
			},
		});
		await expect(verifyAdminRequest(request, testEnv())).resolves.toBe(false);
	});
});

describe("hasAdminRole 统一到 users 表", () => {
	it("只有 admin_users 旧行时返回 false", async () => {
		db.prepare(
			"INSERT INTO admin_users (username, password_hash) VALUES (?, ?)",
		).run("admin", "legacy-hash");
		seedUser("user");
		await expect(
			hasAdminRole(makeD1(db) as unknown as D1Database),
		).resolves.toBe(false);
	});

	it("存在 users.role='admin' 时返回 true", async () => {
		seedUser("admin");
		await expect(
			hasAdminRole(makeD1(db) as unknown as D1Database),
		).resolves.toBe(true);
	});
});

describe("buildClearAdminSessionCookie", () => {
	it("用 Max-Age=0 清除历史 admin_session", () => {
		const cookie = buildClearAdminSessionCookie(false);
		expect(cookie).toContain(`${ADMIN_SESSION_COOKIE}=;`);
		expect(cookie).toContain("Max-Age=0");
		expect(cookie).toContain("Path=/");
		expect(cookie).toContain("HttpOnly");
		expect(cookie).not.toContain("Secure");
	});

	it("https 时带 Secure", () => {
		expect(buildClearAdminSessionCookie(true)).toContain("Secure");
	});
});
