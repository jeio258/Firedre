import { getNotice, upsertNotice } from "@server/notice/service";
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
		const notice = await getNotice(cfEnv);
		if (!notice) return json({ message: "公告不存在" }, 404);
		// 公开可缓存但回源校验：后台保存后立刻可见，不再等 60s 旧内容过期
		return json(notice, 200, "list");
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
			scope: "notice-write",
			failOpen: false,
		},
		async () => {
			const raw = await request.text();
			if (!raw.trim()) return badRequest("内容不能为空");
			const result = await upsertNotice(cfEnv, raw);
			return json({ ok: true, ...result }, 200, "private");
		},
	),
);

export const ALL: APIRoute = async () => methodNotAllowed(["GET", "PUT"]);
