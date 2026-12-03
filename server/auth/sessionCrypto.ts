// 会话 Cookie 的公共密码学原语：base64url 编解码、HMAC 签名/验签、Cookie 解析。
// 三个会话模块（adminSession / userSession / oauth）曾各存一份逐行相同的实现，
// 任一处修补（如非 ASCII 处理）都要改三遍，故收敛到这里。
// 本模块不读 env：密钥来源与过期时间由调用方决定，避免把「谁用哪个密钥」耦合进来。

import { constantTimeEqual } from "../utils/timingSafe";

// btoa/atob 只处理 latin1 字节：先经 TextEncoder 转 UTF-8 字节，
// 再逐字节拼 binary 串喂给 btoa，否则中文/emoji 内容抛 InvalidCharacterError
export function base64urlEncode(input: string): string {
	const bytes = new TextEncoder().encode(input);

	if (typeof btoa === "function") {
		let binary = "";
		for (const byte of bytes) binary += String.fromCharCode(byte);
		return btoa(binary)
			.replace(/\+/g, "-")
			.replace(/\//g, "_")
			.replace(/=+$/, "");
	}

	return Buffer.from(bytes).toString("base64url");
}

export function base64urlDecode(input: string): string {
	const normalized = input.replace(/-/g, "+").replace(/_/g, "/");
	const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);

	if (typeof atob === "function") {
		const binary = atob(padded);
		const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
		return new TextDecoder().decode(bytes);
	}

	return Buffer.from(padded, "base64").toString("utf8");
}

/** HMAC-SHA256(payload, secret) → base64url，与各会话模块历史签名字节完全一致 */
export async function signPayload(
	payload: string,
	secret: string,
): Promise<string> {
	const key = await crypto.subtle.importKey(
		"raw",
		new TextEncoder().encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const signature = await crypto.subtle.sign(
		"HMAC",
		key,
		new TextEncoder().encode(payload),
	);
	const bytes = new Uint8Array(signature);
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);

	if (typeof btoa === "function")
		return btoa(binary)
			.replace(/\+/g, "-")
			.replace(/\//g, "_")
			.replace(/=+$/, "");

	return Buffer.from(bytes).toString("base64url");
}

/** 恒定时间比较，避免按字节提前返回泄漏签名前缀 */
export async function verifyPayload(
	payload: string,
	signature: string,
	secret: string,
): Promise<boolean> {
	const expected = await signPayload(payload, secret);
	return constantTimeEqual(expected, signature);
}

/**
 * Cookie 头 → 名值表。同名取第一个（与历史逐个 split 查找的行为一致）；
 * 非法百分号序列回退原值，避免坏 Cookie 触发 500。
 */
export function parseCookies(
	cookieHeader: string | null | undefined,
): Record<string, string> {
	// 无原型对象：Cookie 名可能撞上 __proto__/constructor，不能让它污染原型链
	const out: Record<string, string> = Object.create(null);
	if (!cookieHeader) return out;

	for (const part of cookieHeader.split(";")) {
		const [rawKey, ...rest] = part.trim().split("=");
		if (!rawKey || rawKey in out) continue;
		const raw = rest.join("=");
		try {
			out[rawKey] = decodeURIComponent(raw);
		} catch {
			out[rawKey] = raw;
		}
	}

	return out;
}
