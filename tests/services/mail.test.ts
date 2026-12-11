// 邮件通道与取数工具：合并自 mail-config / mail-secure / fetch-retry / fetch-dedup。
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchWithDedup, dedupByKey } from "../../src/utils/fetch-dedup";
import {
	describeMailConfig,
	explainMailError,
	parseSmtpSecure,
	resolveMailProvider,
	resolveSmtpSecure,
	sendMail,
} from "../../server/mail";
import { sendViaSmtp } from "../../server/mail/smtp";
import { fetchWithRetry } from "../../server/utils/fetchRetry";
import { makeD1 } from "../helpers/d1";
import { applyMigrations } from "../helpers/migrations";

const { sendMock } = vi.hoisted(() => ({ sendMock: vi.fn() }));

vi.mock("worker-mailer", () => ({ WorkerMailer: { send: sendMock } }));

const BASE = {
	SMTP_HOST: "smtp.example.com",
	SMTP_USER: "u@example.com",
	SMTP_PASS: "auth-code",
	MAIL_FROM: "站点 <no-reply@example.com>",
};

const originalFetch = globalThis.fetch;

function d1() {
	return new DatabaseSync(":memory:");
}

function resetSendMock(): void {
	sendMock.mockReset();
	sendMock.mockResolvedValue(undefined);
}

describe("describeMailConfig 配置摘要", () => {
	it("生产 SMTP 配齐时无缺失项，且不回显账号与口令", () => {
		const cfg = describeMailConfig({
			ENVIRONMENT: "prod",
			SMTP_HOST: "smtp.example.com",
			SMTP_PORT: "465",
			SMTP_USER: "auth-user@example.com",
			SMTP_PASS: "secret-auth-code",
			MAIL_FROM: "站点 <no-reply@example.com>",
		});
		expect(cfg.missing).toEqual([]);
		expect(cfg).toMatchObject({
			provider: "smtp",
			devSkip: false,
			port: 465,
			secure: true,
			userSet: true,
			passSet: true,
		});
		const dumped = JSON.stringify(cfg);
		expect(dumped).not.toContain("secret-auth-code");
		expect(dumped).not.toContain("auth-user@example.com");
	});

	it("缺 SMTP_PASS 时明确列为缺失项", () => {
		const cfg = describeMailConfig({
			ENVIRONMENT: "prod",
			SMTP_HOST: "smtp.example.com",
			SMTP_USER: "u@example.com",
			MAIL_FROM: "u@example.com",
		});
		expect(cfg.missing).toContain("SMTP_PASS");
		expect(cfg.passSet).toBe(false);
	});

	it("ENVIRONMENT 非 prod 时按只打日志处理", () => {
		const cfg = describeMailConfig({
			ENVIRONMENT: "dev",
			SMTP_HOST: "smtp.example.com",
			SMTP_USER: "u@example.com",
			SMTP_PASS: "x",
			MAIL_FROM: "u@example.com",
		});
		expect(cfg.devSkip).toBe(true);
		expect(cfg.missing.join()).toContain("ENVIRONMENT=dev");
	});

	it("没有任何通道时 provider=none 且列出缺失项", () => {
		const cfg = describeMailConfig({ ENVIRONMENT: "prod" });
		expect(cfg.provider).toBe("none");
		expect(cfg.missing.length).toBeGreaterThan(0);
	});

	it("587 端口默认走 STARTTLS", () => {
		const cfg = describeMailConfig({
			SMTP_HOST: "smtp.example.com",
			SMTP_PORT: "587",
		});
		expect(cfg.secure).toBe(false);
		expect(resolveMailProvider({ SMTP_HOST: "smtp.example.com" })).toBe("smtp");
	});
});

describe("explainMailError 处置建议", () => {
	it("535 认证失败给出授权码提示", () => {
		const hint = explainMailError(
			"Failed to plain authentication: 535 Login fail. Account is abnormal",
		);
		expect(hint).toContain("授权码");
		expect(hint).toContain("BREVO_API_KEY");
	});

	it("连接超时给出端口/TLS 提示", () => {
		expect(explainMailError("Connection timeout")).toContain("SMTP_PORT");
	});

	it("未知错误不编造建议", () => {
		expect(explainMailError("weird failure")).toBe("");
	});
});

describe("sendMail 未就绪路径不静默", () => {
	it("无 provider 时 skipped 带 reason 并落库 not_configured", async () => {
		const sqlite = d1();
		applyMigrations(sqlite);
		const result = await sendMail(
			{ DB: makeD1(sqlite), ENVIRONMENT: "prod" } as never,
			{ to: "u@test.com", subject: "验证", html: "<p>hi</p>" },
		);
		expect(result).toMatchObject({ ok: true, skipped: true });
		expect(result.reason).toBe("not_configured");
		const row = sqlite
			.prepare("SELECT status FROM mail_log WHERE to_email='u@test.com'")
			.get() as { status: string } | undefined;
		expect(row?.status).toBe("not_configured");
		sqlite.close();
	});

	it("缺 MAIL_FROM 时返回失败而非成功", async () => {
		const sqlite = d1();
		applyMigrations(sqlite);
		const result = await sendMail(
			{
				DB: makeD1(sqlite),
				ENVIRONMENT: "prod",
				SMTP_HOST: "smtp.example.com",
				SMTP_USER: "u@example.com",
				SMTP_PASS: "x",
			} as never,
			{ to: "u@test.com", subject: "验证", html: "<p>hi</p>" },
		);
		expect(result.ok).toBe(false);
		expect(result.error).toContain("MAIL_FROM");
		const row = sqlite
			.prepare("SELECT status FROM mail_log WHERE to_email='u@test.com'")
			.get() as { status: string } | undefined;
		expect(row?.status).toBe("no_sender");
		sqlite.close();
	});
});

describe("parseSmtpSecure / resolveSmtpSecure 单一判定", () => {
	beforeEach(resetSendMock);

	it("只认 true/false（大小写与空白容错），其它值交给端口规则", () => {
		expect(parseSmtpSecure("true")).toBe(true);
		expect(parseSmtpSecure(" TRUE ")).toBe(true);
		expect(parseSmtpSecure("False")).toBe(false);
		expect(parseSmtpSecure(undefined)).toBeNull();
		expect(parseSmtpSecure("")).toBeNull();
		expect(parseSmtpSecure("yes")).toBeNull();
	});

	it("未设置时 465 隐式 TLS、其它端口 STARTTLS", () => {
		expect(resolveSmtpSecure({}, 465)).toBe(true);
		expect(resolveSmtpSecure({}, 587)).toBe(false);
		expect(resolveSmtpSecure({}, 25)).toBe(false);
	});

	it("SMTP_SECURE 显式覆盖端口判断", () => {
		expect(resolveSmtpSecure({ SMTP_SECURE: "true" }, 587)).toBe(true);
		expect(resolveSmtpSecure({ SMTP_SECURE: "false" }, 465)).toBe(false);
	});
});

describe("describeMailConfig 的 secure 与发送同源", () => {
	beforeEach(resetSendMock);

	it("摘要随 SMTP_SECURE 变化", () => {
		const port587 = { ...BASE, SMTP_PORT: "587" };
		expect(describeMailConfig(port587).secure).toBe(false);
		expect(describeMailConfig({ ...port587, SMTP_SECURE: "true" }).secure).toBe(
			true,
		);

		const port465 = { ...BASE, SMTP_PORT: "465" };
		expect(describeMailConfig(port465).secure).toBe(true);
		expect(
			describeMailConfig({ ...port465, SMTP_SECURE: "false" }).secure,
		).toBe(false);
	});

});

describe("sendViaSmtp 实际发送使用同一判定", () => {
	beforeEach(resetSendMock);

	it("SMTP_SECURE=false 时 465 也走 STARTTLS", async () => {
		const result = await sendViaSmtp(
			{ ...BASE, SMTP_PORT: "465", SMTP_SECURE: "false" },
			{ to: "u@test.com", subject: "s", html: "<p>hi</p>" },
		);

		expect(result).toEqual({ ok: true });
		expect(sendMock).toHaveBeenCalledTimes(1);
		expect(sendMock.mock.calls[0][0]).toMatchObject({
			port: 465,
			secure: false,
			startTls: true,
		});
	});

	it("SMTP_SECURE=true 时 587 也走隐式 TLS", async () => {
		await sendViaSmtp(
			{ ...BASE, SMTP_PORT: "587", SMTP_SECURE: "true" },
			{ to: "u@test.com", subject: "s", html: "<p>hi</p>" },
		);

		expect(sendMock.mock.calls[0][0]).toMatchObject({
			port: 587,
			secure: true,
			startTls: false,
		});
	});

	it("未设置 SMTP_SECURE 时仍按端口判断，并保留 587↔465 换路重试", async () => {
		await sendViaSmtp(
			{ ...BASE, SMTP_PORT: "587" },
			{ to: "u@test.com", subject: "s", html: "<p>hi</p>" },
		);
		expect(sendMock.mock.calls[0][0]).toMatchObject({
			port: 587,
			secure: false,
			startTls: true,
		});

		sendMock.mockReset();
		sendMock
			.mockRejectedValueOnce(new Error("Connection reset"))
			.mockResolvedValueOnce(undefined);
		const result = await sendViaSmtp(
			{ ...BASE, SMTP_PORT: "587" },
			{ to: "u@test.com", subject: "s", html: "<p>hi</p>" },
		);
		expect(result).toEqual({ ok: true });
		expect(sendMock.mock.calls[1][0]).toMatchObject({
			port: 465,
			secure: true,
			startTls: false,
		});
	});

	it("显式指定 SMTP_SECURE 时不再换端口（避免配出无效的端口/TLS 组合）", async () => {
		sendMock
			.mockRejectedValueOnce(new Error("TCP Loop"))
			.mockResolvedValueOnce(undefined);
		const result = await sendViaSmtp(
			{ ...BASE, SMTP_PORT: "465", SMTP_SECURE: "true" },
			{ to: "u@test.com", subject: "s", html: "<p>hi</p>" },
		);

		expect(result).toEqual({ ok: true });
		expect(sendMock).toHaveBeenCalledTimes(2);
		for (const [options] of sendMock.mock.calls)
			expect(options).toMatchObject({
				port: 465,
				secure: true,
				startTls: false,
			});
	});
});

describe("sendMail 的 SMTP 通道同样跟随 SMTP_SECURE", () => {
	beforeEach(resetSendMock);

	it("生产环境经 sendMail 发信时 secure 取 SMTP_SECURE", async () => {
		const sqlite = new DatabaseSync(":memory:");
		applyMigrations(sqlite);
		const result = await sendMail(
			{
				DB: makeD1(sqlite),
				ENVIRONMENT: "prod",
				...BASE,
				SMTP_PORT: "587",
				SMTP_SECURE: "true",
			} as never,
			{ to: "u@test.com", subject: "验证", html: "<p>hi</p>" },
		);

		expect(result).toEqual({ ok: true });
		expect(sendMock.mock.calls[0][0]).toMatchObject({
			port: 587,
			secure: true,
			startTls: false,
		});
		const row = sqlite
			.prepare("SELECT status FROM mail_log WHERE to_email='u@test.com'")
			.get() as { status: string } | undefined;
		expect(row?.status).toBe("sent");
		sqlite.close();
	});
});

describe("fetchWithRetry", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		globalThis.fetch = originalFetch;
	});

	it("首次成功直接返回", async () => {
		globalThis.fetch = vi.fn(async () => new Response("ok", { status: 200 }));
		const res = await fetchWithRetry("https://x/", {}, { backoffMs: 1 });
		expect(res.status).toBe(200);
		expect(globalThis.fetch).toHaveBeenCalledTimes(1);
	});

	it("5xx 重试后成功", async () => {
		let calls = 0;
		globalThis.fetch = vi.fn(async () => {
			calls += 1;
			return new Response("err", { status: calls === 1 ? 503 : 200 });
		});
		const res = await fetchWithRetry(
			"https://x/",
			{},
			{ retries: 2, backoffMs: 1 },
		);
		expect(res.status).toBe(200);
		expect(calls).toBe(2);
	});

	it("重试耗尽后返回末次 5xx 响应（由调用方处理状态）", async () => {
		globalThis.fetch = vi.fn(async () => new Response("err", { status: 500 }));
		const res = await fetchWithRetry(
			"https://x/",
			{},
			{ retries: 1, backoffMs: 1 },
		);
		expect(res.status).toBe(500);
	});

	it("网络错误重试耗尽后抛出", async () => {
		globalThis.fetch = vi.fn(async () => {
			throw new Error("network down");
		});
		await expect(
			fetchWithRetry("https://x/", {}, { retries: 1, backoffMs: 1 }),
		).rejects.toThrow("network down");
	});

	it("4xx 不重试直接返回", async () => {
		globalThis.fetch = vi.fn(async () => new Response("nf", { status: 404 }));
		await fetchWithRetry("https://x/", {}, { retries: 2, backoffMs: 1 });
		expect(globalThis.fetch).toHaveBeenCalledTimes(1);
	});
});

describe("dedupByKey", () => {
	it("并发同 key 只调用一次 factory", async () => {
		const factory = vi.fn(async () => "v");
		const [a, b] = await Promise.all([
			dedupByKey("k1", factory),
			dedupByKey("k1", factory),
		]);
		expect(factory).toHaveBeenCalledTimes(1);
		expect(a).toBe("v");
		expect(b).toBe("v");
	});

	it("settled 后清除 → 串行调用重新取数", async () => {
		const factory = vi.fn(async () => "v");
		await dedupByKey("k2", factory);
		await dedupByKey("k2", factory);
		expect(factory).toHaveBeenCalledTimes(2);
	});

	it("失败同样清除 → 后续调用不受旧拒绝影响", async () => {
		const failing = vi.fn(async () => {
			throw new Error("boom");
		});
		await expect(dedupByKey("k3", failing)).rejects.toThrow("boom");
		await expect(dedupByKey("k3", async () => "ok")).resolves.toBe("ok");
		expect(failing).toHaveBeenCalledTimes(1);
	});

	it("不同 key 互不去重", async () => {
		const a = vi.fn(async () => "a");
		const b = vi.fn(async () => "b");
		await Promise.all([dedupByKey("k4", a), dedupByKey("k5", b)]);
		expect(a).toHaveBeenCalledTimes(1);
		expect(b).toHaveBeenCalledTimes(1);
	});
});

describe("fetchWithDedup", () => {
	it("同 URL 并发只发一次请求", async () => {
		const original = globalThis.fetch;
		const fetchMock = vi.fn(
			async () => new Response(JSON.stringify({ ok: 1 }), { status: 200 }),
		);
		globalThis.fetch = fetchMock;
		try {
			const [a, b] = await Promise.all([
				fetchWithDedup<{ ok: number }>("https://x/api"),
				fetchWithDedup<{ ok: number }>("https://x/api"),
			]);
			expect(fetchMock).toHaveBeenCalledTimes(1);
			expect(a).toEqual({ ok: 1 });
			expect(b).toEqual({ ok: 1 });
		} finally {
			globalThis.fetch = original;
		}
	});
});
