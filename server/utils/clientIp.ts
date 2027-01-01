function cleanIpHeader(value: string | null): string | null {
	const trimmed = value?.trim();
	if (!trimmed) return null;
	return trimmed.slice(0, 64);
}

/**
 * 客户端 IP 解析：Cloudflare 头优先，兼容 EdgeOne / 直连反代；
 * 完全取不到时返回每次独立的随机键（fail-open），避免所有匿名流量折叠到同一限流桶互相误伤。
 */
export function getClientIp(request: Request): string {
	const headers = request.headers;
	const ip =
		cleanIpHeader(headers.get("CF-Connecting-IP")) ||
		cleanIpHeader(headers.get("EO-Connecting-IP")) ||
		cleanIpHeader(headers.get("X-Real-IP")) ||
		cleanIpHeader(headers.get("X-Forwarded-For")?.split(",")[0] ?? null);
	if (ip) return ip;

	const randomId =
		typeof crypto.randomUUID === "function"
			? crypto.randomUUID()
			: Math.random().toString(36).slice(2);
	return `anon-${randomId}`;
}
