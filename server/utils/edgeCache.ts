// Cache API 读写样板。
// 原先每个使用点各自写一遍 typeof caches 判断 / try-catch / JSON 或 Response 包装，
// 键格式与 TTL 语义由调用方决定，这里只消除重复样板。
// 每次调用都重新判断 caches 是否可用（测试与部分运行时在模块求值后才注入）。

/** 读失败、无缓存环境一律返回 null（缓存不可用时主流程照常执行）。 */
export async function edgeCacheGetResponse(
	key: string,
): Promise<Response | null> {
	if (typeof caches === "undefined") return null;
	try {
		return (await caches.default.match(key)) ?? null;
	} catch {
		return null;
	}
}

/**
 * 写入任意 Response：headers 与 status 原样保留，cacheControl 给定时覆盖 Cache-Control
 * （Cache API 无该头不缓存，故边缘 TTL 由调用点传入）。
 * body 是流、只能读一次：调用方若还要用原响应，传 clone。
 */
export async function edgeCachePutResponse(
	key: string,
	response: Response,
	cacheControl?: string,
): Promise<void> {
	if (typeof caches === "undefined") return;
	try {
		const headers = new Headers(response.headers);
		if (cacheControl) headers.set("Cache-Control", cacheControl);
		await caches.default.put(
			key,
			new Response(response.body, { status: response.status, headers }),
		);
	} catch {}
}

/** 读失败、无缓存环境、校验不通过一律返回 null（缓存不可用时主流程照常执行）。 */
export async function edgeCacheGet<T>(
	key: string,
	validate?: (value: unknown) => value is T,
): Promise<T | null> {
	const hit = await edgeCacheGetResponse(key);
	if (!hit) return null;
	try {
		const data: unknown = await hit.json();
		if (validate && !validate(data)) return null;
		return data as T;
	} catch {
		return null;
	}
}

/** cacheControl 直接决定边缘 TTL，与各调用点原有取值保持一致。 */
export async function edgeCacheSet(
	key: string,
	data: unknown,
	cacheControl: string,
): Promise<void> {
	await edgeCachePutResponse(
		key,
		new Response(JSON.stringify(data), {
			headers: { "Content-Type": "application/json" },
		}),
		cacheControl,
	);
}
