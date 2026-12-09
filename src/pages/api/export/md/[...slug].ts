import { resolveBackendActor } from "@server/auth/perms";
import { buildExportMarkdown } from "@server/posts/export";
import type { APIRoute } from "astro";
import { cfEnv, json, methodNotAllowed, serverError, unauthorized } from "../../../../lib/api";

export const prerender = false;

/** 附件文件名（RFC 5987，兼容中文/空格 slug） */
function attachmentHeader(filename: string): string {
	const ascii = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
	return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

export const GET: APIRoute = async ({ params, request }) => {
	const actor = await resolveBackendActor(request, cfEnv);
	if (!actor?.user) return unauthorized();

	const slug = decodeURIComponent(params.slug || "").replace(/^\/+|\/+$/g, "");
	if (!slug) return json({ message: "缺少文章标识" }, 400);

	try {
		const owner = await cfEnv.DB.prepare("SELECT author_id FROM posts WHERE slug = ?")
			.bind(slug)
			.first<{ author_id: string | null }>();
		if (!owner) return json({ message: "文章不存在" }, 404);
		// 归属：author_id 为空视同站长所有；非站长只能导自己的
		if (!actor.isAdmin && owner.author_id !== actor.user.id) {
			return json({ message: "只能导出自己的文章" }, 403, "private");
		}

		const result = await buildExportMarkdown(cfEnv, slug);
		if (!result) return json({ message: "文章不存在" }, 404);

		return new Response(result.markdown, {
			status: 200,
			headers: {
				"Content-Type": "text/markdown; charset=utf-8",
				"Content-Disposition": attachmentHeader(result.filename),
				"Cache-Control": "private, no-store",
			},
		});
	} catch (e) {
		return serverError(e);
	}
};

export const ALL: APIRoute = () => methodNotAllowed(["GET"]);
