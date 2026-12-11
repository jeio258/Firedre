import { DatabaseSync } from "node:sqlite";
import bcrypt from "bcryptjs";
import { beforeEach, describe, expect, it } from "vitest";
import { isBcryptHash } from "../../server/auth/password";
import {
	buildAbility,
	isKnownPerm,
	listRequestsForAdmin,
	listUserPerms,
	PERM_IDS,
	requestPerm,
	resolveBackendActor,
	reviewPermRequest,
	revokePerm,
} from "../../server/auth/perms";
import {
	bootstrapOwner,
	type RegisterEnv,
	registerUser,
	resendVerification,
	resetPassword,
	verifySignupCode,
} from "../../server/auth/register";
import {
	createSessionToken,
	USER_SESSION_COOKIE,
} from "../../server/auth/userSession";
import type { CloudflareEnv } from "../../types/env";
import { makeD1 } from "../helpers/d1";
import { applyMigrations } from "../helpers/migrations";

const ORIGIN = "https://site.test";
const SITE_NAME = "Firedre 测试站";

let db: DatabaseSync;

function freshDb(): DatabaseSync {
	db = new DatabaseSync(":memory:");
	applyMigrations(db);
	return db;
}

const d1 = () => makeD1(db);

// ENVIRONMENT=dev 让 sendMail 只打日志 + 写 mail_log，测试不打外网
const authEnv = () =>
	({ DB: d1(), ENVIRONMENT: "dev" }) as unknown as RegisterEnv;

async function sha256Hex(input: string): Promise<string> {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(input),
	);
	return [...new Uint8Array(digest)]
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");
}

function latestSignup(userId: string) {
	return db
		.prepare(
			`SELECT id, token_hash, used_at, expires_at, created_at FROM email_verifications
       WHERE user_id = ? AND purpose = 'signup'
       ORDER BY created_at DESC, rowid DESC LIMIT 1`,
		)
		.get(userId) as
		| {
				id: string;
				token_hash: string;
				used_at: string | null;
				expires_at: string;
				created_at: string;
		  }
		| undefined;
}

async function insertVerification(opts: {
	userId: string;
	token: string;
	purpose: "signup" | "reset";
	expiresAt: string;
}) {
	db.prepare(
		`INSERT INTO email_verifications (id, user_id, token_hash, purpose, expires_at)
     VALUES (?, ?, ?, ?, ?)`,
	).run(
		crypto.randomUUID(),
		opts.userId,
		await sha256Hex(opts.token),
		opts.purpose,
		opts.expiresAt,
	);
}

async function seedAuthUser(opts: {
	email?: string;
	verified?: number;
	password?: string;
	role?: string;
}) {
	const id = crypto.randomUUID();
	const email = opts.email ?? `${id}@example.com`;
	const password = opts.password ?? (await bcrypt.hash("initial-password", 4));
	db.prepare(
		`INSERT INTO users (id, email, email_verified, name, password, role, banned)
     VALUES (?, ?, ?, ?, ?, ?, 0)`,
	).run(id, email, opts.verified ?? 1, "tester", password, opts.role ?? "user");
	return { id, email, password };
}

const countUsers = () =>
	(db.prepare("SELECT COUNT(*) AS n FROM users").get() as { n: number }).n;

describe("注册与防枚举", () => {
	beforeEach(() => {
		freshDb();
	});

	it("新邮箱建号（邮箱归一化、未验证）并签发 10 分钟内有效的 6 位码", async () => {
		const outcome = await registerUser(
			d1(),
			authEnv(),
			{ email: "New@Example.com", name: "新人", password: "password123" },
			ORIGIN,
			SITE_NAME,
		);

		expect(outcome.kind).toBe("created");
		expect((outcome as { code?: string }).code).toMatch(/^\d{6}$/);
		expect(countUsers()).toBe(1);
		const row = db
			.prepare("SELECT id, email, email_verified, role FROM users")
			.get() as {
			id: string;
			email: string;
			email_verified: number;
			role: string;
		};
		expect(row.email).toBe("new@example.com");
		expect(row.email_verified).toBe(0);
		expect(row.role).toBe("user");

		const token = latestSignup(row.id);
		if (!token) throw new Error("signup token 未写入");
		expect(token.used_at).toBeNull();
		const expires = new Date(
			`${token.expires_at.replace(" ", "T")}Z`,
		).getTime();
		const created = new Date(
			`${token.created_at.replace(" ", "T")}Z`,
		).getTime();
		expect(expires - created).toBe(10 * 60_000);
	});

	it("重复注册返回 duplicate 且不新增用户；已验证账号不再发信", async () => {
		const input = {
			email: "dup@example.com",
			name: "重复",
			password: "password123",
		};
		await registerUser(d1(), authEnv(), input, ORIGIN, SITE_NAME);
		const userId = (db.prepare("SELECT id FROM users").get() as { id: string })
			.id;
		const firstHash = latestSignup(userId)?.token_hash;

		const second = await registerUser(
			d1(),
			authEnv(),
			input,
			ORIGIN,
			SITE_NAME,
		);
		expect(second.kind).toBe("duplicate");
		expect(countUsers()).toBe(1);
		const rows = db
			.prepare(
				"SELECT token_hash FROM email_verifications WHERE purpose = 'signup'",
			)
			.all() as { token_hash: string }[];
		expect(rows).toHaveLength(1);
		expect(rows[0].token_hash).not.toBe(firstHash);

		const { id: verifiedId } = await seedAuthUser({
			email: "done@example.com",
			verified: 1,
		});
		const again = await registerUser(
			d1(),
			authEnv(),
			{ email: "done@example.com", name: "已验", password: "password123" },
			ORIGIN,
			SITE_NAME,
		);
		expect(again.kind).toBe("duplicate");
		expect(latestSignup(verifiedId)).toBeUndefined();
	});

	it("非法邮箱 / 短密码 / 空昵称均不建号", async () => {
		for (const input of [
			{ email: "not-an-email", name: "x", password: "password123" },
			{ email: "ok@example.com", name: "x", password: "short" },
			{ email: "ok@example.com", name: "   ", password: "password123" },
		]) {
			const outcome = await registerUser(
				d1(),
				authEnv(),
				input,
				ORIGIN,
				SITE_NAME,
			);
			expect(outcome.kind).toBe("invalid");
		}
		expect(countUsers()).toBe(0);
	});
});

describe("密码重置", () => {
	beforeEach(() => {
		freshDb();
	});

	it("有效 reset token 改写密码并标记已用，重放被拒", async () => {
		const { id, password: oldHash } = await seedAuthUser({ verified: 1 });
		const token = "e".repeat(64);
		await insertVerification({
			userId: id,
			token,
			purpose: "reset",
			expiresAt: "2999-01-01 00:00:00",
		});

		expect(await resetPassword(d1(), token, "brand-new-password")).toEqual({
			ok: true,
			userId: id,
		});
		const row = db
			.prepare("SELECT password FROM users WHERE id = ?")
			.get(id) as {
			password: string;
		};
		expect(row.password).not.toBe(oldHash);
		expect(isBcryptHash(row.password)).toBe(true);
		expect(await bcrypt.compare("brand-new-password", row.password)).toBe(true);

		expect(await resetPassword(d1(), token, "another-password")).toEqual({
			ok: false,
			reason: "invalid",
		});
	});

	it("过期 reset token 返回 expired 且不改密码", async () => {
		const { id, password: oldHash } = await seedAuthUser({ verified: 1 });
		const token = "g".repeat(64);
		await insertVerification({
			userId: id,
			token,
			purpose: "reset",
			expiresAt: "2000-01-01 00:00:00",
		});

		expect(await resetPassword(d1(), token, "brand-new-password")).toEqual({
			ok: false,
			reason: "expired",
		});
		expect(
			(
				db.prepare("SELECT password FROM users WHERE id = ?").get(id) as {
					password: string;
				}
			).password,
		).toBe(oldHash);
	});

	it("signup token 不能当 reset token 用", async () => {
		const { id } = await seedAuthUser({ verified: 0 });
		const token = "h".repeat(64);
		await insertVerification({
			userId: id,
			token,
			purpose: "signup",
			expiresAt: "2999-01-01 00:00:00",
		});
		expect(await resetPassword(d1(), token, "brand-new-password")).toEqual({
			ok: false,
			reason: "invalid",
		});
	});
});

describe("首次初始化站长（bootstrapOwner）", () => {
	const input = {
		email: "Owner@Example.com",
		name: "站长",
		password: "owner-password",
	};

	beforeEach(() => {
		freshDb();
	});

	it("users 为空时直接建 admin（已验证、bcrypt）", async () => {
		expect(
			(await bootstrapOwner(d1(), authEnv(), input, ORIGIN, SITE_NAME)).ok,
		).toBe(true);
		const row = db
			.prepare("SELECT email, role, email_verified, password FROM users")
			.get() as {
			email: string;
			role: string;
			email_verified: number;
			password: string;
		};
		expect(row.email).toBe("owner@example.com");
		expect(row.role).toBe("admin");
		expect(row.email_verified).toBe(1);
		expect(isBcryptHash(row.password)).toBe(true);
	});

	it("已有用户时拒绝重复初始化；参数非法时不建号", async () => {
		await seedAuthUser({});
		expect(
			await bootstrapOwner(d1(), authEnv(), input, ORIGIN, SITE_NAME),
		).toEqual({
			ok: false,
			reason: "exists",
			message: "站点已初始化",
		});

		freshDb();
		expect(
			(
				await bootstrapOwner(
					d1(),
					authEnv(),
					{ ...input, email: "nope" },
					ORIGIN,
					SITE_NAME,
				)
			).ok,
		).toBe(false);
		expect(
			(
				await bootstrapOwner(
					d1(),
					authEnv(),
					{ ...input, password: "123" },
					ORIGIN,
					SITE_NAME,
				)
			).ok,
		).toBe(false);
		expect(countUsers()).toBe(0);
	});
});

describe("验证码签发与校验", () => {
	beforeEach(() => {
		freshDb();
	});

	async function register(email = "coder@example.com") {
		const outcome = await registerUser(
			d1(),
			authEnv(),
			{ email, name: "收码人", password: "password123" },
			ORIGIN,
			SITE_NAME,
		);
		expect(outcome.kind).toBe("created");
		const userId = (db.prepare("SELECT id FROM users").get() as { id: string })
			.id;
		const code = (outcome as { kind: "created"; code?: string }).code;
		if (!code) throw new Error("注册未签发验证码");
		return { code, userId };
	}

	it("正确验证码通过：置 verified=1、标记已用；重放失效", async () => {
		const { code, userId } = await register();
		expect(await verifySignupCode(d1(), "Coder@Example.com", code)).toEqual({
			ok: true,
			userId,
		});
		expect(
			(
				db
					.prepare("SELECT email_verified FROM users WHERE id = ?")
					.get(userId) as {
					email_verified: number;
				}
			).email_verified,
		).toBe(1);
		expect(latestSignup(userId)?.used_at).not.toBeNull();

		expect(await verifySignupCode(d1(), "coder@example.com", code)).toEqual({
			ok: false,
			reason: "invalid",
		});
	});

	it("过期码返回 expired 且不激活账号", async () => {
		const { code, userId } = await register();
		db.prepare(
			"UPDATE email_verifications SET expires_at = '2000-01-01 00:00:00' WHERE purpose = 'signup'",
		).run();
		expect(await verifySignupCode(d1(), "coder@example.com", code)).toEqual({
			ok: false,
			reason: "expired",
		});
		expect(
			(
				db
					.prepare("SELECT email_verified FROM users WHERE id = ?")
					.get(userId) as {
					email_verified: number;
				}
			).email_verified,
		).toBe(0);
	});

	it("连错 5 次当前码作废；4 次以内正确码仍可通过", async () => {
		const first = await register();
		for (let i = 0; i < 5; i++) {
			expect(
				await verifySignupCode(d1(), "coder@example.com", "000000"),
			).toMatchObject({ ok: false });
		}
		expect(latestSignup(first.userId)).toBeUndefined();
		expect(
			await verifySignupCode(d1(), "coder@example.com", first.code),
		).toEqual({
			ok: false,
			reason: "invalid",
		});

		freshDb();
		const second = await register();
		for (let i = 0; i < 4; i++) {
			await verifySignupCode(d1(), "coder@example.com", "111111");
		}
		expect(
			await verifySignupCode(d1(), "coder@example.com", second.code),
		).toMatchObject({ ok: true });
	});

	it("格式非法与不存在邮箱均返回 invalid", async () => {
		await register();
		for (const code of ["12345", "12a456"]) {
			expect(await verifySignupCode(d1(), "coder@example.com", code)).toEqual({
				ok: false,
				reason: "invalid",
			});
		}
		expect(
			await verifySignupCode(d1(), "nobody@example.com", "123456"),
		).toEqual({
			ok: false,
			reason: "invalid",
		});
	});

	it("重发后旧码失效、新码可用，未使用记录只有一条", async () => {
		const { code: oldCode, userId } = await register();
		await resendVerification(
			d1(),
			authEnv(),
			"coder@example.com",
			ORIGIN,
			SITE_NAME,
		);

		const rows = db
			.prepare(
				"SELECT id FROM email_verifications WHERE user_id = ? AND purpose = 'signup' AND used_at IS NULL",
			)
			.all(userId) as { id: string }[];
		expect(rows).toHaveLength(1);

		expect(await verifySignupCode(d1(), "coder@example.com", oldCode)).toEqual({
			ok: false,
			reason: "invalid",
		});
		const oldHashCount = db
			.prepare(
				"SELECT COUNT(*) AS n FROM email_verifications WHERE user_id = ? AND token_hash = ?",
			)
			.get(userId, await sha256Hex(oldCode)) as { n: number };
		expect(oldHashCount.n).toBe(0);
	});
});

describe("权限点：能力构建、申请审批与身份解析", () => {
	const env = () =>
		({
			DB: makeD1(db),
			SESSION_SECRET: "test-admin-secret",
		}) as unknown as CloudflareEnv;

	beforeEach(() => {
		freshDb();
		db.exec(
			"DELETE FROM user_permissions; DELETE FROM permission_requests; DELETE FROM users;",
		);
	});

	function seedPermUser(
		id: string,
		role = "user",
		banned = 0,
		password = "hash-1",
	): void {
		db.prepare(
			"INSERT INTO users (id, email, name, password, role, banned) VALUES (?, ?, ?, ?, ?, ?)",
		).run(id, `${id}@example.com`, `昵称-${id}`, password, role, banned);
	}

	function grant(userId: string, perm: string, by = "admin"): void {
		db.prepare(
			"INSERT INTO user_permissions (user_id, perm, granted_by) VALUES (?, ?, ?)",
		).run(userId, perm, by);
	}

	function pendingRequest(userId: string, perm: string): string {
		const id = `req-${userId}-${perm}`;
		db.prepare(
			"INSERT INTO permission_requests (id, user_id, perm, status) VALUES (?, ?, ?, 'pending')",
		).run(id, userId, perm);
		return id;
	}

	const backendRequest = (token: string) =>
		new Request("https://example.com/api/backend/me/", {
			headers: { Cookie: `${USER_SESSION_COOKIE}=${token}` },
		});

	it("buildAbility：admin 全能力，post:create 可写不可删后台，无权限进不了后台", () => {
		const admin = buildAbility("admin", []);
		expect(admin.can("manage", "all")).toBe(true);
		expect(admin.can("delete", "Backend")).toBe(true);

		const author = buildAbility("user", ["post:create"]);
		expect(author.can("create", "Post")).toBe(true);
		expect(author.can("update", "Post")).toBe(true);
		expect(author.can("read", "Backend")).toBe(true);
		expect(author.can("delete", "Backend")).toBe(false);

		const plain = buildAbility("user", []);
		expect(plain.can("read", "Backend")).toBe(false);
		expect(plain.can("create", "Post")).toBe(false);
	});

	it("listUserPerms 只返回目录内权限点", async () => {
		seedPermUser("u1");
		grant("u1", "post:create");
		grant("u1", "legacy:unknown");
		expect(PERM_IDS).toContain("post:create");
		expect(isKnownPerm("post:delete")).toBe(false);
		await expect(listUserPerms(makeD1(db) as never, "u1")).resolves.toEqual([
			"post:create",
		]);
	});

	it("requestPerm：拒绝未知权限，重复 pending 与已授予去重", async () => {
		seedPermUser("u1");
		expect(
			(await requestPerm(makeD1(db) as never, "u1", "post:delete")).ok,
		).toBe(false);

		const first = await requestPerm(
			makeD1(db) as never,
			"u1",
			"post:create",
			"想投稿",
		);
		expect(first.ok).toBe(true);
		expect(
			db
				.prepare(
					"SELECT status, note FROM permission_requests WHERE user_id = ?",
				)
				.get("u1"),
		).toEqual({ status: "pending", note: "想投稿" });
		expect(
			(await requestPerm(makeD1(db) as never, "u1", "post:create")).ok,
		).toBe(false);

		grant("u1", "post:create");
		expect(
			(await requestPerm(makeD1(db) as never, "u1", "post:create")).ok,
		).toBe(false);
	});

	it("reviewPermRequest：通过写授权并记录审批人，重复审批失败；拒绝不写授权", async () => {
		seedPermUser("u1");
		const id = pendingRequest("u1", "post:create");
		expect(
			await reviewPermRequest(makeD1(db) as never, id, "approve", "boss"),
		).toEqual({ ok: true, perm: "post:create" });
		expect(
			db
				.prepare(
					"SELECT status, reviewed_by FROM permission_requests WHERE id = ?",
				)
				.get(id),
		).toEqual({ status: "approved", reviewed_by: "boss" });
		expect(
			(
				db
					.prepare(
						"SELECT granted_by FROM user_permissions WHERE user_id = ? AND perm = ?",
					)
					.get("u1", "post:create") as { granted_by: string }
			).granted_by,
		).toBe("boss");
		expect(
			(await reviewPermRequest(makeD1(db) as never, id, "approve", "boss2")).ok,
		).toBe(false);

		seedPermUser("u2");
		const denyId = pendingRequest("u2", "post:create");
		expect(
			(await reviewPermRequest(makeD1(db) as never, denyId, "deny", "boss")).ok,
		).toBe(true);
		expect(
			(
				db
					.prepare(
						"SELECT COUNT(*) AS n FROM user_permissions WHERE user_id = 'u2'",
					)
					.get() as { n: number }
			).n,
		).toBe(0);
		expect(
			(await reviewPermRequest(makeD1(db) as never, "nope", "approve", "boss"))
				.ok,
		).toBe(false);
	});

	it("revokePerm 撤销后权限消失，审批列表 granted 同步", async () => {
		seedPermUser("u1");
		const id = pendingRequest("u1", "post:create");
		await reviewPermRequest(makeD1(db) as never, id, "approve", "boss");
		expect(
			(await listRequestsForAdmin(makeD1(db) as never, { status: "all" }))
				.items[0].granted,
		).toBe(true);

		await revokePerm(makeD1(db) as never, "u1", "post:create");
		await expect(listUserPerms(makeD1(db) as never, "u1")).resolves.toEqual([]);
		expect(
			(await listRequestsForAdmin(makeD1(db) as never, { status: "all" }))
				.items[0].granted,
		).toBe(false);
	});

	it("resolveBackendActor：无会话/无权限/封禁/伪造签名拒绝，管理员与持权限用户放行", async () => {
		await expect(
			resolveBackendActor(
				new Request("https://example.com/api/backend/me/"),
				env(),
			),
		).resolves.toBeNull();

		seedPermUser("u1");
		const plainToken = await createSessionToken("u1", "user", env());
		await expect(
			resolveBackendActor(backendRequest(plainToken), env()),
		).resolves.toBeNull();

		grant("u1", "post:create");
		const actor = await resolveBackendActor(backendRequest(plainToken), env());
		expect(actor?.isAdmin).toBe(false);
		expect(actor?.perms).toEqual(["post:create"]);
		expect(actor?.ability.can("create", "Post")).toBe(true);

		seedPermUser("root", "admin");
		const rootToken = await createSessionToken("root", "admin", env());
		const root = await resolveBackendActor(backendRequest(rootToken), env());
		expect(root?.isAdmin).toBe(true);
		expect(root?.ability.can("manage", "all")).toBe(true);

		seedPermUser("banned1", "user", 1);
		const bannedToken = await createSessionToken("banned1", "user", env());
		await expect(
			resolveBackendActor(backendRequest(bannedToken), env()),
		).resolves.toBeNull();

		const tampered = `${rootToken.split(".")[0]}.forged`;
		await expect(
			resolveBackendActor(backendRequest(tampered), env()),
		).resolves.toBeNull();
	});
});
