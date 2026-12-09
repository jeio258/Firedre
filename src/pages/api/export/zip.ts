import { resolveBackendActor } from "@server/auth/perms";
import { buildExportMarkdown, listExportTargets } from "@server/posts/export";
import { buildZip, type ZipEntry } from "@server/utils/zip";
import type { APIRoute } from "astro";
import { cfEnv, json, methodNotAllowed, serverError, unauthorized } from "../../../lib/api";

export const prerender = false;

const CONCURRENCY = 6;

async function buildEntries(slugs: string[]): Promise<{ entries: ZipEntry[]; failed: string[] }> {
	const entries: ZipEntry[] = [];
	const failed: string[] = [];
	for (let i = 0; i < slugs.length; i += CONCURRENCY) {
		const batch = slugs.slice(i, i + CONCURRENCY);
		const settled = await Promise.allSettled(
			batch.map(async (slug) => ({ slug, post: await buildExportMarkdown(cfEnv, slug) })),
		);
		settled.forEach((item, index) => {
			if (item.status !== "fulfilled" || !item.value.post) {
				failed.push(batch[index]);
				return;
			}
			const { post } = item.value;
			entries.push({
				name: post.filename,
				data: new TextEncoder().encode(post.markdown),
				mtime: new Date(post.updatedAt.replace(" ", "T") + "Z"),
			});
		});
	}
	return { entries, failed };
}

export const GET: APIRoute = async ({ request }) => {
	const actor = await resolveBackendActor(request, cfEnv);
	if (!actor?.user) return unauthorized();

	try {
		const targets = await listExportTargets(cfEnv, {
			isAdmin: actor.isAdmin,
			userId: actor.user.id,
		});
		if (!targets.length) return json({ message: "没有可导出的文章" }, 404, "private");

		const { entries, failed } = await buildEntries(targets.map((t) => t.slug));
		if (!entries.length) {
			return json(
				{ message: "导出失败：正文对象全部缺失", failed },
				500,
				"private",
			);
		}

		const zip = buildZip(entries);
		const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, "");
		const filename = `firedre-posts-${stamp}.zip`;
		const headers: Record<string, string> = {
			"Content-Type": "application/zip",
			"Content-Disposition": `attachment; filename="${filename}"`,
			"Cache-Control": "private, no-store",
			"Content-Length": String(zip.byteLength),
		};
		if (failed.length) headers["X-Export-Failed"] = String(failed.length);
		const body = zip.buffer.slice(
			zip.byteOffset,
			zip.byteOffset + zip.byteLength,
		) as ArrayBuffer;
		return new Response(body, { status: 200, headers });
	} catch (e) {
		return serverError(e);
	}
};

export const ALL: APIRoute = () => methodNotAllowed(["GET"]);
