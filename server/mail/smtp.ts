import type { MailEnv, SendMailInput, SendMailResult } from "./brevo";
import { parseMailFrom } from "./brevo";

/**
 * SMTP_SECURE 的显式覆盖值："true"/"false"（大小写与空白容错）。
 * 未设置或无法识别的值返回 null，交给端口默认规则。
 */
export function parseSmtpSecure(raw: string | undefined): boolean | null {
	const value = raw?.trim().toLowerCase();
	if (value === "true") return true;
	if (value === "false") return false;
	return null;
}

/**
 * 该端口是否走隐式 TLS（secure）而非 STARTTLS。
 * 唯一判定点：发送逻辑与 describeMailConfig 的 secure 摘要都调这里，
 * 保证「后台看到的 secure」与「实际发信用的 secure」永远同源。
 */
export function resolveSmtpSecure(
	env: Pick<MailEnv, "SMTP_SECURE">,
	port: number,
): boolean {
	return parseSmtpSecure(env.SMTP_SECURE) ?? port === 465;
}

// SMTP 发信：worker-mailer 基于 cloudflare:sockets，Node 环境不可用，
// 故动态导入；dev/未配置时由 index.ts 提前返回，不会走到这里。
export async function sendViaSmtp(
	env: MailEnv,
	input: SendMailInput,
): Promise<SendMailResult> {
	const host = env.SMTP_HOST?.trim();
	if (!host) return { ok: false, error: "SMTP_HOST missing" };

	const port = Number(env.SMTP_PORT || 465);
	if (!Number.isFinite(port) || port <= 0)
		return { ok: false, error: "SMTP_PORT invalid" };

	const username = env.SMTP_USER?.trim();
	const password = env.SMTP_PASS || "";
	const sender = parseMailFrom(env.MAIL_FROM || username);
	if (!sender.email) return { ok: false, error: "MAIL_FROM missing" };

	const explicitSecure = parseSmtpSecure(env.SMTP_SECURE);
	// cloudflare:sockets 偶发把 smtp.qq.com 判成 TCP Loop（同一端口重试无效），
	// 故未显式指定 TLS 方式时按端口轮换重试：587(STARTTLS) ↔ 465(隐式 TLS)。
	// 一旦 SMTP_SECURE 显式指定，端口与 TLS 方式的对应关系由使用者决定，
	// 换到另一个端口只会配出无效组合（465 走 STARTTLS / 587 走隐式 TLS），因此原地重试。
	const ports =
		explicitSecure === null ? [port, port === 587 ? 465 : 587] : [port];
	let lastError = "";
	for (let attempt = 0; attempt < 4; attempt++) {
		const attemptPort = ports[attempt % ports.length];
		const attemptSecure = resolveSmtpSecure(env, attemptPort);
		try {
			const { WorkerMailer } = await import("worker-mailer");
			await WorkerMailer.send(
				{
					host,
					port: attemptPort,
					secure: attemptSecure,
					startTls: !attemptSecure,
					...(username
						? {
								credentials: { username, password },
								authType: "plain" as const,
							}
						: {}),
					name: "firedre",
					socketTimeoutMs: 15_000,
					responseTimeoutMs: 15_000,
				},
				{
					from: { name: sender.name, email: sender.email },
					to: input.to,
					subject: input.subject,
					html: input.html,
				},
			);
			return { ok: true };
		} catch (e) {
			lastError = `${(e as Error)?.message || "smtp send failed"} (port ${attemptPort})`;
			console.error(
				`[mail:smtp] 发送失败（第 ${attempt + 1} 次 / 端口 ${attemptPort} / secure ${attemptSecure}）:`,
				lastError,
			);
			if (attempt < 3)
				await new Promise((r) => setTimeout(r, 300 + attempt * 400));
		}
	}
	return { ok: false, error: lastError };
}
