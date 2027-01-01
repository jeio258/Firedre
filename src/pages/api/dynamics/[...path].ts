import { verifyAdminRequest } from "@server/auth/adminSession";
import {
	deleteDynamic,
	listDynamics,
	upsertDynamic,
} from "@server/dynamic/service";
import { withRateLimit } from "@server/utils/rateLimiter";
import type { APIRoute } from "astro";
import {
	badRequest,
	cfEnv,
	fromServiceError,
	json,
	methodNotAllowed,
	unauthorized,
	withAdmin,
} from "../../../lib/api";
import { pathSegments } from "../../../lib/routePath";

export const prerender = false;

export const GET: APIRoute = async ({ params, request }) => {
	const segments = pathSegments(params);
	const url = new URL(request.url);

	try {
		if (segments.length === 0) {
			const page = Number(url.searchParams.get("page") || 1);
			const pageSize = Number(url.searchParams.get("pageSize") || 100);
			const result = await listDynamics(cfEnv, { page, pageSize });
			return json(result, 200, "list");
		}
		return json({ message: "Not found" }, 404);
	} catch (error) {
		return fromServiceError(error);
	}
};

export const POST: APIRoute = withAdmin(async ({ request }) =>
	withRateLimit(
		cfEnv,
		request,
		{
			windowMs: 60_000,
			maxRequests: 30,
			scope: "dynamics-write",
			failOpen: false,
		},
		async () => {
			const body = (await request.json().catch(() => null)) as {
				id?: string;
				content?: string;
				published?: number;
				pinned?: boolean;
				location?: string;
			} | null;
			if (!body || !String(body.content || "").trim())
				return badRequest("动态内容不能为空");

			const id = String(body.id || "").trim() || `dyn-${Date.now()}`;
			const result = await upsertDynamic(cfEnv, id, {
				content: String(body.content),
				published: body.published ? Number(body.published) : Date.now(),
				pinned: body.pinned === true,
				location: String(body.location || ""),
			});
			return json({ ok: true, ...result });
		},
	),
);

export const DELETE: APIRoute = async ({ params, request }) => {
	const segments = pathSegments(params);
	const id = segments[0];
	if (!id) return badRequest("缺少动态 ID");

	const isAdmin = await verifyAdminRequest(request, cfEnv);
	if (!isAdmin) return unauthorized();

	try {
		const ok = await deleteDynamic(cfEnv, decodeURIComponent(id));
		if (!ok) return json({ message: "动态不存在" }, 404);
		return json({ ok: true });
	} catch (error) {
		return fromServiceError(error);
	}
};

export const ALL: APIRoute = async () =>
	methodNotAllowed(["DELETE", "GET", "POST"]);
