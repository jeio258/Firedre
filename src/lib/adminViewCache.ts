// 后台视图数据的内存缓存：切回已看过的菜单时跳过接口往返（跨区 D1 单次 0.3–0.6s）
// LRU/TTL/前缀失效语义统一由 server/utils/lruTtlCache 提供，这里只保留后台专属的容量与 TTL。
import { createLruTtlCache } from "../../server/utils/lruTtlCache";

const DEFAULT_TTL = 30_000;
const MAX_ENTRIES = 20;

const store = createLruTtlCache<unknown>(MAX_ENTRIES, DEFAULT_TTL);

export function getCached<T = unknown>(key: string): T | undefined {
	return store.get(key) as T | undefined;
}

export function setCached(key: string, data: unknown, ttl = DEFAULT_TTL): void {
	store.set(key, data, ttl);
}

/** 不带 prefix 清空全部；带 prefix 只清键前缀匹配项（写操作后调用） */
export function invalidate(prefix?: string): void {
	store.invalidate(prefix);
}
