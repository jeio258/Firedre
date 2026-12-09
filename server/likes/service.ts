import { runDbBatch } from "../utils/dbBatch";
import { UserError } from "../utils/userError";

export interface LikeState {
	count: number;
	liked: boolean;
}

async function assertPublished(db: D1Database, slug: string): Promise<string> {
	const target = String(slug ?? "").trim();
	if (!target) throw new UserError("文章标识不能为空");
	if (target.length > 200) throw new UserError("文章标识不合法");

	const row = await db
		.prepare("SELECT slug FROM posts WHERE slug = ? AND published = 1")
		.bind(target)
		.first<{ slug: string }>();
	if (!row) throw new UserError("文章不存在");
	return row.slug;
}

/**
 * 计数与本人点赞态一次读出：两个子查询在同一条语句的同一快照里求值，
 * 不会再出现「计数说 1、liked 说 false」这种自相矛盾的响应。
 */
async function readState(
	db: D1Database,
	slug: string,
	userId: string | null,
): Promise<LikeState> {
	const row = userId
		? await db
				.prepare(
					`SELECT (SELECT COUNT(*) FROM post_likes WHERE post_slug = ?) AS n,
					        EXISTS(SELECT 1 FROM post_likes WHERE post_slug = ? AND user_id = ?) AS liked`,
				)
				.bind(slug, slug, userId)
				.first<{ n: number; liked: number }>()
		: await db
				.prepare(
					`SELECT (SELECT COUNT(*) FROM post_likes WHERE post_slug = ?) AS n,
					        0 AS liked`,
				)
				.bind(slug)
				.first<{ n: number; liked: number }>();
	return { count: Number(row?.n ?? 0), liked: Boolean(row?.liked) };
}

export async function getLikeState(
	db: D1Database,
	slug: string,
	userId: string | null,
): Promise<LikeState> {
	const target = await assertPublished(db, slug);
	return readState(db, target, userId);
}

/**
 * 点赞切换。两句写操作必须同处一个事务，否则并发请求能在「删」与「插」之间插入，
 * 让同一次切换看不到彼此，最终行集与响应漂移。
 *
 * D1 没有交互式事务，故用 batch()：同一条 SQL 事务内顺序执行
 *   1) DELETE 自己这一行；
 *   2) 仅当 1) 一行都没删掉（= 原本未点赞）时才插入。
 * 第二步的判据是 SQLite 的 changes()（上一语句影响行数），在事务内即本条 DELETE 的结果；
 * 插入再带 ON CONFLICT DO NOTHING，使重复提交永远只留一行。
 *
 * 本地 dev 垫片的 DB 没有 batch()，由 runDbBatch 退回逐条执行（语义同上，仅本地）。
 */
export async function toggleLike(
	db: D1Database,
	slug: string,
	userId: string,
): Promise<LikeState> {
	if (!userId) throw new UserError("请先登录");
	const target = await assertPublished(db, slug);

	const removed = db
		.prepare("DELETE FROM post_likes WHERE post_slug = ? AND user_id = ?")
		.bind(target, userId);
	const added = db
		.prepare(
			`INSERT INTO post_likes (post_slug, user_id, created_at)
			 SELECT ?, ?, datetime('now')
			 WHERE changes() = 0
			 ON CONFLICT(post_slug, user_id) DO NOTHING`,
		)
		.bind(target, userId);

	await runDbBatch(db, [removed, added]);
	return readState(db, target, userId);
}
