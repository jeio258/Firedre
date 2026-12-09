import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	describeMailConfig,
	parseSmtpSecure,
	resolveSmtpSecure,
	sendMail,
} from "../server/mail";
import { sendViaSmtp } from "../server/mail/smtp";
import { makeD1 } from "./helpers/d1";
import { applyMigrations } from "./helpers/migrations";

const { sendMock } = vi.hoisted(() => ({ sendMock: vi.fn() }));

vi.mock("worker-mailer", () => ({ WorkerMailer: { send: sendMock } }));

const BASE = {
	SMTP_HOST: "smtp.example.com",
	SMTP_USER: "u@example.com",
	SMTP_PASS: "auth-code",
	MAIL_FROM: "站点 <no-reply@example.com>",
};

beforeEach(() => {
	sendMock.mockReset();
	sendMock.mockResolvedValue(undefined);
});

describe("parseSmtpSecure / resolveSmtpSecure 单一判定", () => {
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

	it("每个端口/覆盖组合都与 resolveSmtpSecure 完全一致", () => {
		for (const port of ["465", "587", "25"]) {
			for (const secure of [undefined, "true", "false"]) {
				const env = { ...BASE, SMTP_PORT: port, SMTP_SECURE: secure };
				const cfg = describeMailConfig(env);
				expect(cfg.secure).toBe(resolveSmtpSecure(env, cfg.port as number));
			}
		}
	});
});

describe("sendViaSmtp 实际发送使用同一判定", () => {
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
