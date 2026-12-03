// 通用 LRU + TTL 内存缓存。
// 站点内曾有多份各写各的实现（文章渲染 L1、通用渲染 L1、后台视图数据），
// 行为差异仅在容量与 TTL，这里统一为一份，避免再各改各的。
export interface LruTtlCache<T> {
	get(key: string): T | undefined;
	/** ttlMs 缺省用缓存级 TTL；<= 0 表示该项不过期（依赖键本身含内容版本）。 */
	set(key: string, value: T, ttlMs?: number): void;
	/** 不带 prefix 清空全部；带 prefix 只清键前缀匹配项（写操作后调用） */
	invalidate(prefix?: string): void;
}

/** ttlMs <= 0 表示不过期（依赖键本身含内容版本）。 */
export function createLruTtlCache<T>(
	maxEntries: number,
	ttlMs = 0,
): LruTtlCache<T> {
	const store = new Map<string, { value: T; expires: number }>();
	return {
		get(key) {
			const hit = store.get(key);
			if (!hit) return undefined;
			// expires 为 0 表示该项不随时间过期
			if (hit.expires > 0 && Date.now() >= hit.expires) {
				store.delete(key);
				return undefined;
			}
			// 命中即移到队尾，保持 LRU 顺序
			store.delete(key);
			store.set(key, hit);
			return hit.value;
		},
		set(key, value, entryTtlMs = ttlMs) {
			store.delete(key);
			store.set(key, {
				value,
				expires: entryTtlMs > 0 ? Date.now() + entryTtlMs : 0,
			});
			while (store.size > maxEntries) {
				const oldest = store.keys().next().value;
				if (oldest === undefined) break;
				store.delete(oldest);
			}
		},
		invalidate(prefix) {
			if (prefix === undefined) {
				store.clear();
				return;
			}
			// 先快照键，边遍历边删会跳项
			for (const key of [...store.keys()]) {
				if (key.startsWith(prefix)) store.delete(key);
			}
		},
	};
}
