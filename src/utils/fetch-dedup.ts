// 并发去重：同 key 在途请求共用一个 Promise，settled 后立即清除（只去重并发，不缓存结果）。
// 存于 globalThis：dev 下模块可能重复求值，多个模块实例仍需看到同一份在途表；
// memos-adapter 等调用点后续可直提 dedupByKey，不必再自建 pending Map。

interface PendingStore {
	/** key → 在途 Promise；settled 后由回调删除 */
	pending: Map<string, Promise<unknown>>;
}

const SLOT = "__FIREDRE_DEDUP_PENDING__";

function pendingMap(): Map<string, Promise<unknown>> {
	const g = globalThis as unknown as Record<string, PendingStore>;
	if (!g[SLOT]) g[SLOT] = { pending: new Map() };
	return g[SLOT].pending;
}

/** 并发同 key 共享同一 Promise；串行调用不去重（与既有 fetch 去重语义一致） */
export function dedupByKey<T>(
	key: string,
	factory: () => Promise<T>,
): Promise<T> {
	const pending = pendingMap();
	const inFlight = pending.get(key);
	if (inFlight) return inFlight as Promise<T>;

	const promise = factory();
	pending.set(key, promise);
	// 成败都清：失败的在途 Promise 不能留着给后续调用复用
	const cleanup = () => {
		if (pending.get(key) === promise) pending.delete(key);
	};
	promise.then(cleanup, cleanup);
	return promise;
}

export function fetchWithDedup<T>(url: string): Promise<T> {
	return dedupByKey(url, () =>
		fetch(url).then((r) => {
			if (!r.ok) throw new Error("Failed to fetch");
			return r.json() as Promise<T>;
		}),
	);
}
