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

function isCloudflareWorkers(): boolean {
	return (
		typeof navigator !== "undefined" &&
		navigator.userAgent === "Cloudflare-Workers"
	);
}

type BaseSocket = import("node:net").Socket;
type AnySocket = BaseSocket | import("node:tls").TLSSocket;

// 非字面量 specifier，避免 Cloudflare 构建尝试打包 node:net / node:tls
const NET_MODULE = "node:net";
const TLS_MODULE = "node:tls";
const SMTP_TIMEOUT_MS = 15_000;

class SmtpSession {
	private buffer = "";
	private lines: string[] = [];
	private waiters: Array<{
		resolve: (line: string) => void;
		reject: (err: Error) => void;
	}> = [];
	private failure: Error | null = null;

	constructor(private socket: AnySocket) {
		socket.setTimeout(SMTP_TIMEOUT_MS, () => {
			socket.destroy(new Error("SMTP socket timeout"));
		});
		socket.on("data", this.onData);
		socket.on("error", this.onError);
		socket.on("close", this.onClose);
	}

	private onData = (chunk: Buffer | string) => {
		this.buffer += chunk.toString();
		while (true) {
			const idx = this.buffer.indexOf("\n");
			if (idx < 0) break;
			const line = this.buffer.slice(0, idx).replace(/\r$/, "");
			this.buffer = this.buffer.slice(idx + 1);
			const w = this.waiters.shift();
			if (w) w.resolve(line);
			else this.lines.push(line);
		}
	};

	private onError = (err: Error) => this.fail(err);
	private onClose = () => {
		if (!this.failure) this.fail(new Error("SMTP connection closed"));
	};

	private fail(err: Error) {
		if (this.failure) return;
		this.failure = err;
		for (const w of this.waiters.splice(0)) w.reject(err);
	}

	/** 脱离当前 socket 的监听（用于 STARTTLS 升级前的旧明文 socket） */
	detach() {
		this.socket.off("data", this.onData);
		this.socket.off("error", this.onError);
		this.socket.off("close", this.onClose);
	}

	private nextLine(): Promise<string> {
		if (this.lines.length) return Promise.resolve(this.lines.shift() as string);
		if (this.failure) return Promise.reject(this.failure);
		return new Promise((resolve, reject) => {
			this.waiters.push({ resolve, reject });
		});
	}

	async readResponse(
		expectCodes?: number[],
	): Promise<{ code: number; text: string }> {
		const parts: string[] = [];
		let code = 0;
		for (;;) {
			const line = await this.nextLine();
			const m = /^(\d{3})([ -])(.*)$/.exec(line);
			if (!m) throw new Error(`SMTP 响应异常: ${line.slice(0, 120)}`);
			code = Number(m[1]);
			parts.push(m[3]);
			if (m[2] === " ") break;
		}
		const text = parts.join("\n");
		if (expectCodes && !expectCodes.includes(code)) {
			throw new Error(
				`SMTP ${code}: ${text.replace(/\n/g, " ").slice(0, 200)}`,
			);
		}
		return { code, text };
	}

	write(data: string) {
		this.socket.write(data);
	}

	command(line: string, expectCodes: number[]) {
		this.write(`${line}\r\n`);
		return this.readResponse(expectCodes);
	}

	close() {
		try {
			this.socket.destroy();
		} catch {}
	}
}

async function connectSocket(
	host: string,
	port: number,
	secure: boolean,
): Promise<AnySocket> {
	const socket = secure
		? (await import(TLS_MODULE)).connect({
				host,
				port,
				// IP 地址不设 SNI（RFC 6066 不允许 IP 作为 ServerName）
				...(host && !/^[0-9.]+$/.test(host) && !host.includes(":")
					? { servername: host }
					: {}),
			})
		: (await import(NET_MODULE)).connect({ host, port });
	await new Promise<void>((resolve, reject) => {
		const onError = (err: Error) => {
			socket.destroy();
			reject(err);
		};
		socket.once("error", onError);
		socket.once(secure ? "secureConnect" : "connect", () => {
			socket.off("error", onError);
			resolve();
		});
	});
	return socket;
}

function encodeHeader(value: string): string {
	const clean = value.replace(/[\r\n]+/g, " ").trim();
	if (/^[\x20-\x7e]*$/.test(clean)) return clean;
	const buf = Buffer.from(clean, "utf8");
	const chunks: string[] = [];
	for (let i = 0; i < buf.length; i += 36) {
		chunks.push(`=?UTF-8?B?${buf.subarray(i, i + 36).toString("base64")}?=`);
	}
	return chunks.join("\r\n ");
}

function formatAddress(name: string, email: string): string {
	if (!name || name === email) return `<${email}>`;
	const safeName = name.replace(/[\r\n"]/g, " ").trim();
	const encoded = /^[\x20-\x7e]*$/.test(safeName)
		? `"${safeName}"`
		: encodeHeader(safeName);
	return `${encoded} <${email}>`;
}

function buildMimeMessage(
	sender: { name: string; email: string },
	input: SendMailInput,
): string {
	const b64 = Buffer.from(input.html || "", "utf8").toString("base64");
	const bodyLines = b64.match(/.{1,76}/g) || [""];
	const headers = [
		`From: ${formatAddress(sender.name, sender.email)}`,
		`To: <${input.to.replace(/[\r\n<>]/g, "")}>`,
		`Subject: ${encodeHeader(input.subject || "")}`,
		`Date: ${new Date().toUTCString()}`,
		"MIME-Version: 1.0",
		'Content-Type: text/html; charset="utf-8"',
		"Content-Transfer-Encoding: base64",
		"",
	];
	const raw = headers.join("\r\n") + bodyLines.join("\r\n");
	// dot-stuffing：以 . 开头的行前面再补一个 .
	return `${raw.replace(/(^|\r\n)\./g, "$1..")}\r\n.\r\n`;
}

async function sendViaNodeSmtp(
	host: string,
	port: number,
	secure: boolean,
	username: string | undefined,
	password: string,
	sender: { name: string; email: string },
	input: SendMailInput,
): Promise<void> {
	let socket = await connectSocket(host, port, secure);
	let session = new SmtpSession(socket);
	try {
		await session.readResponse([220]);
		let ehlo = (await session.command("EHLO firedre", [250])).text;
		if (!secure) {
			await session.command("STARTTLS", [220]);
			session.detach();
			const tls = await import(TLS_MODULE);
			const upgraded = tls.connect({ socket, servername: host });
			await new Promise<void>((resolve, reject) => {
				const onError = (err: Error) => reject(err);
				upgraded.once("error", onError);
				upgraded.once("secureConnect", () => {
					upgraded.off("error", onError);
					resolve();
				});
			});
			socket = upgraded;
			session = new SmtpSession(socket);
			ehlo = (await session.command("EHLO firedre", [250])).text;
		}

		if (username) {
			const authLine = ehlo
				.toUpperCase()
				.split(/\r?\n/)
				.find((l) => l.includes("AUTH"));
			if (authLine?.includes("LOGIN")) {
				await session.command("AUTH LOGIN", [334]);
				await session.command(
					Buffer.from(username, "utf8").toString("base64"),
					[334],
				);
				await session.command(
					Buffer.from(password, "utf8").toString("base64"),
					[235],
				);
			} else {
				// 不带 initial-response 发 AUTH PLAIN，按 334/235 状态机交互
				const r = await session.command("AUTH PLAIN", [235, 334]);
				if (r.code === 334) {
					const plain = Buffer.from(
						`\0${username}\0${password}`,
						"utf8",
					).toString("base64");
					await session.command(plain, [235]);
				}
			}
		}

		const cleanTo = input.to.replace(/[\r\n<>]/g, "");
		await session.command(`MAIL FROM:<${sender.email}>`, [250]);
		await session.command(`RCPT TO:<${cleanTo}>`, [250, 251]);
		await session.command("DATA", [354]);
		await session.command(buildMimeMessage(sender, input), [250]);
		await session.command("QUIT", [221]).catch(() => "");
	} finally {
		session.close();
	}
}

// SMTP 发信：worker-mailer 基于 cloudflare:sockets，仅 Cloudflare Workers 可用；
// EdgeOne / 本地 Node 环境走 node:net / node:tls 最小 SMTP 客户端。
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
	const onWorkers = isCloudflareWorkers();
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
			if (onWorkers) {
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
			} else {
				await sendViaNodeSmtp(
					host,
					attemptPort,
					attemptSecure,
					username,
					password,
					sender,
					input,
				);
			}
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
