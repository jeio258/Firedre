const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

/**
 * 生成 8–10 位 [a-z0-9] 随机 slug。
 * 拒绝采样取模，避免 256 % 36 的分布偏差；长度在 [min, max] 内均匀取值。
 */
export function randomSlug(min = 8, max = 10): string {
	if (!(min > 0) || max < min) throw new Error("randomSlug 参数非法");
	const len = min + Math.floor(Math.random() * (max - min + 1));
	const limit = 256 - (256 % ALPHABET.length);
	let out = "";
	const buf = new Uint8Array(len * 2);
	while (out.length < len) {
		crypto.getRandomValues(buf);
		for (const byte of buf) {
			if (byte < limit && out.length < len) {
				out += ALPHABET[byte % ALPHABET.length];
			}
		}
	}
	return out;
}

/** 是否为本方案生成的 slug（8–10 位小写字母+数字） */
export function isRandomSlug(slug: string): boolean {
	return /^[a-z0-9]{8,10}$/.test(slug);
}
