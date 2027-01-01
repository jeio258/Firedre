/**
 * 写请求同源校验（CSRF 纵深防御）。
 * 第一道是会话 Cookie 的 SameSite=Lax；本模块是第二道，供中间件对 /api/ 写操作统一调用。
 */

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

function toOrigin(value: string | undefined): string | null {
	if (!value) return null;
	try {
		return new URL(value).origin;
	} catch {
		return null;
	}
}

/**
 * 非安全方法同源判定：
 * - Origin: "null"（沙箱 iframe / 本地文件等）一律拒绝，不再借 Sec-Fetch-Site 缺省放行
 * - 带 Origin：与配置站点 origin（未提供时退回请求 URL / Host）比对
 * - 无 Origin：Sec-Fetch-Site 为跨站则拒绝；两者皆无视为非浏览器客户端放行
 */
export function isSameOriginRequest(
	request: Request,
	siteOrigin?: string,
): boolean {
	const method = request.method.toUpperCase();
	if (SAFE_METHODS.has(method)) return true;

	const origin = request.headers.get("Origin");
	if (origin === "null") return false;

	// 浏览器声明同源即放行：Sec-Fetch-Site 为禁止脚本伪造头
	const site = request.headers.get("Sec-Fetch-Site");
	if (site === "same-origin") return true;

	if (origin) {
		try {
			const originUrl = new URL(origin);
			const configured = toOrigin(siteOrigin);
			if (configured && originUrl.origin === configured) return true;
			if (originUrl.origin === new URL(request.url).origin) return true;
			// 仅当调用方未给配置站点 origin 时，才兼容 CDN 保留 Host 头的反代场景
			if (!configured) {
				const host = request.headers.get("host");
				if (host && originUrl.host === host) return true;
			}
			return false;
		} catch {
			return false;
		}
	}

	if (site && site !== "none") return false;
	return true;
}

export function originForbiddenResponse(): Response {
	return new Response(JSON.stringify({ message: "跨站请求被拒绝" }), {
		status: 403,
		headers: {
			"Content-Type": "application/json; charset=utf-8",
			"Cache-Control": "no-store",
		},
	});
}
