import { resolveBackendActor } from "@server/auth/perms";
import {
	collectImportFiles,
	importMarkdownFiles,
	MAX_IMPORT_FILES,
} from "@server/posts/import";
import { randomSlug } from "@/lib/slug";
import type { APIRoute } from "astro";
import {
	cfEnv,
	json,
	methodNotAllowed,
	serverError,
	unauthorized,
} from "../../../lib/api";

export const prerender = false;

export const POST: APIRoute = async ({ request }) => {
	const actor = await resolveBackendActor(request, cfEnv);
	if (!actor?.user) return unauthorized();

	try {
		const { files, error } = await collectImportFiles(request);
		if (error) return json({ message: error }, 400, "private");
		if (files.length > MAX_IMPORT_FILES) {
			return json(
				{ message: `单次最多导入 ${MAX_IMPORT_FILES} 篇，本次 ${files.length} 篇` },
				400,
				"private",
			);
		}

		const result = await importMarkdownFiles({
			env: cfEnv,
			userId: actor.user.id,
			isAdmin: actor.isAdmin,
			files,
			randomSlug,
		});
		return json(result, 200, "private");
	} catch (e) {
		return serverError(e);
	}
};

export const ALL: APIRoute = () => methodNotAllowed(["POST"]);
