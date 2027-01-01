/**
 * 文章归属唯一判定：author_id 为 NULL 的历史文章归站长所有；
 * 非站长仅能访问/覆盖 author_id 与自己 userId 精确相等（且非空）的文章。
 */
export function resolvePostOwner(
	authorId: string | null | undefined,
	userId: string | undefined,
	isAdmin = false,
): boolean {
	if (isAdmin) return true;
	if (!userId || authorId === null || authorId === undefined) return false;
	return authorId === userId;
}
