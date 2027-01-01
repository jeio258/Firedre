import { verifyAdminRequest } from "@server/auth/adminSession";
import {
	createSiteLink,
	deleteSiteLink,
	getSiteLink,
	listEnabledSiteLinks,
	listSiteLinks,
	updateSiteLink,
} from "@server/siteLinks/service";
import { withRateLimit } from "@server/utils/rateLimiter";
import type { APIRoute } from "astro";
import {
	badRequest,
	cfEnv,
	fromServiceError,
	json,
	methodNotAllowed,
	notFound,
	withAdmin,
} from "../../../lib/api";
import { pathSegments } from "../../../lib/routePath";

export const prerender = false;

export const GET: APIRoute = async ({ params, request }) => {
	const segments = pathSegments(params);
	const isAdmin = await verifyAdminRequest(request, cfEnv);

	try {
		if (segments.length === 0) {
			const items = isAdmin
				? await listSiteLinks(cfEnv)
				: await listEnabledSiteLinks(cfEnv);
			return json({ items }, 200, isAdmin ? "private" : "list");
		}

		if (segments.length === 1) {
			const id = Number(segments[0]);
			if (!Number.isInteger(id) || id <= 0) return badRequest("无效的链接ID");
			const link = await getSiteLink(cfEnv, id);
			if (!link || (!isAdmin && link.enabled !== true))
				return notFound("链接不存在");
			return json(link, 200, isAdmin ? "private" : "default");
		}

		return notFound("路径无效");
	} catch (error) {
		return fromServiceError(error);
	}
};

const SITE_LINK_RATE_LIMIT = {
	windowMs: 60_000,
	maxRequests: 30,
	scope: "site-links-write",
	failOpen: false,
};

export const POST: APIRoute = withAdmin(({ request }) =>
	withRateLimit(cfEnv, request, SITE_LINK_RATE_LIMIT, async () => {
		const body = await request.json().catch(() => null);
		if (!body || typeof body !== "object") return badRequest("请求体无效");
		const link = await createSiteLink(cfEnv, body as never);
		return json({ ok: true, item: link }, 200, "private");
	}),
);

export const PUT: APIRoute = withAdmin(({ params, request }) =>
	withRateLimit(cfEnv, request, SITE_LINK_RATE_LIMIT, async () => {
		const segments = pathSegments(params);
		if (segments.length !== 1) return notFound("路径无效");
		const id = Number(segments[0]);
		if (!Number.isInteger(id) || id <= 0) return badRequest("无效的链接ID");
		const body = await request.json().catch(() => null);
		if (!body || typeof body !== "object") return badRequest("请求体无效");
		const link = await updateSiteLink(cfEnv, id, body as never);
		return json({ ok: true, item: link }, 200, "private");
	}),
);

export const DELETE: APIRoute = withAdmin(({ params, request }) =>
	withRateLimit(cfEnv, request, SITE_LINK_RATE_LIMIT, async () => {
		const segments = pathSegments(params);
		if (segments.length !== 1) return notFound("路径无效");
		const id = Number(segments[0]);
		if (!Number.isInteger(id) || id <= 0) return badRequest("无效的链接ID");
		const ok = await deleteSiteLink(cfEnv, id);
		if (!ok) return notFound("链接不存在");
		return json({ ok: true }, 200, "private");
	}),
);

export const ALL: APIRoute = async () =>
	methodNotAllowed(["DELETE", "GET", "POST", "PUT"]);
