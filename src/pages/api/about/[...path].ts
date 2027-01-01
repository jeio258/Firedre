import { getAbout, upsertAbout } from "@server/about/service";
import { withRateLimit } from "@server/utils/rateLimiter";
import type { APIRoute } from "astro";
import {
	badRequest,
	cfEnv,
	fromServiceError,
	json,
	methodNotAllowed,
	withAdmin,
} from "../../../lib/api";

export const prerender = false;

export const GET: APIRoute = async () => {
	try {
		const about = await getAbout(cfEnv, { includeSource: true });
		if (!about) return json({ message: "关于页数据不存在" }, 404);
		// 公开可缓存但回源校验：后台保存后立刻可见，不再等 60s 旧内容过期
		return json(about, 200, "list");
	} catch (error) {
		return fromServiceError(error);
	}
};

export const PUT: APIRoute = withAdmin(({ request }) =>
	withRateLimit(
		cfEnv,
		request,
		{
			windowMs: 60_000,
			maxRequests: 30,
			scope: "about-write",
			failOpen: false,
		},
		async () => {
			const body = await request.text();
			if (!body.trim()) return badRequest("内容不能为空");
			const result = await upsertAbout(cfEnv, body);
			return json({ ok: true, ...result }, 200, "private");
		},
	),
);

export const ALL: APIRoute = async () => methodNotAllowed(["GET", "PUT"]);
