import { canWritePosts } from "@server/auth/perms";
import { isSafeProxyTarget, resolveSafeRedirect } from "@server/utils/safeUrl";
import { getCoverConfig } from "@shared/config/runtime";
import type { APIRoute } from "astro";
import {
	cfEnv,
	json,
	methodNotAllowed,
	serverError,
	unauthorized,
} from "../../../lib/api";

export const prerender = false;

const FETCH_TIMEOUT_MS = 8000;
const MAX_REDIRECTS = 3;

function isSafeCoverApi(raw: string): URL | null {
	try {
		const url = new URL(raw);
		if (url.protocol !== "https:" || !isSafeProxyTarget(url)) return null;
		return url;
	} catch {
		return null;
	}
}

/**
 * 逐个尝试配置里的随机图 API，返回最终图片地址。
 * 手动逐跳跟随重定向，每一跳都重新做 https + SSRF 目标校验，防止跳向私网/元数据地址。
 */
async function resolveRandomCover(urls: string[]): Promise<string> {
	for (const api of urls) {
		const initial = isSafeCoverApi(api);
		if (!initial) continue;
		let current: URL = initial;
		try {
			for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
				const res = await fetch(current, {
					redirect: "manual",
					headers: { Accept: "image/*,*/*;q=0.8" },
					signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
				});
				if (res.status >= 300 && res.status < 400) {
					res.body?.cancel();
					const location = res.headers.get("location");
					const next = location ? resolveSafeRedirect(current, location) : null;
					if (!next) break;
					current = next;
					continue;
				}
				const type = (res.headers.get("content-type") || "")
					.split(";")[0]
					.trim()
					.toLowerCase();
				res.body?.cancel();
				if (res.ok && type.startsWith("image/") && type !== "image/svg+xml") {
					return current.href;
				}
				break;
			}
		} catch {
			// 该 API 不可用，试下一个
		}
	}
	return "";
}

/** 后台随机封面图：返回 { enable, url }；enable 决定编辑器写入主题魔法值 api 还是具体地址 */
export const GET: APIRoute = async ({ request, locals }) => {
	const allowed = await canWritePosts(request, cfEnv, "update");
	if (!allowed) return unauthorized();
	try {
		const cover = getCoverConfig(locals);
		const randomCover = cover.randomCoverImage;
		const url = await resolveRandomCover(randomCover?.apis ?? []);
		return json({ enable: randomCover?.enable === true, url });
	} catch (error) {
		return serverError(error);
	}
};

export const ALL: APIRoute = async () => methodNotAllowed(["GET"]);
