import { defineMiddleware } from "astro:middleware";
import {
	isSameOriginRequest,
	originForbiddenResponse,
} from "@server/utils/csrf";
import {
	readIsolateCache,
	writeIsolateCache,
} from "@server/utils/isolateCache";
import { setPlantumlRuntimeConfig } from "@shared/config/plantumlRuntime";
import { getPlantumlConfig } from "@shared/config/runtime";
import {
	allDomainsCacheVersion,
	buildHtmlCacheKey,
	type CacheVersions,
	formatCacheVersion,
	pageCacheDomains,
} from "./lib/htmlCacheKey";

export interface SettingsLocals {
	settings: import("@server/settings/service").SettingsView;
	settingsVersion?: string;
}

// HTML 边缘缓存：s-maxage=900（15 分钟）让 CDN 命中免掉整条 SSR 的 D1 串行读取；
// 不使用 stale-while-revalidate —— 旧 HTML 引用已随部署消失的哈希资产会导致
// 白屏（404.html 按 MIME 拒绝执行），陈旧窗口靠内容写入换键 + 900s TTL 封顶
const HTML_CACHE_CONTROL = "public, max-age=0, s-maxage=900";
// CF 专用：指示 Cloudflare 边缘按此 TTL 缓存本响应（Pages 默认不缓存 HTML，需此头 + 站点缓存规则配合）
const HTML_CDN_CACHE_CONTROL = "public, max-age=900";

// 渲染耗时拆分：d1 = 版本/设置读取 + ensureSchema，render = Astro 渲染 + 下游 D1
interface RequestTimings {
	d1: number;
	render: number;
}

function applyServerTiming(headers: Headers, timings: RequestTimings): void {
	headers.set(
		"Server-Timing",
		`d1;dur=${timings.d1.toFixed(1)}, render;dur=${timings.render.toFixed(1)}`,
	);
}

// 安全响应头对缓存命中与渲染路径统一生效
function applySecurityHeaders(headers: Headers) {
	headers.set("X-Content-Type-Options", "nosniff");
	headers.set("X-Frame-Options", "SAMEORIGIN");
	headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
	headers.set(
		"Strict-Transport-Security",
		"max-age=31536000; includeSubDomains",
	);
	headers.set(
		"Permissions-Policy",
		"camera=(), microphone=(), geolocation=(), payment=()",
	);
	headers.set(
		"Content-Security-Policy-Report-Only",
		"default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval' https://static.cloudflareinsights.com; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; font-src 'self' data:; connect-src 'self' https:; frame-ancestors 'self'; base-uri 'self'; form-action 'self'",
	);
}

// 页面开关派生：basic.pageXxx → pages 映射（正常路径与 D1 故障路径共用）
function derivePages(merged: Record<string, unknown>): void {
	const pageMap: Record<string, string> = {
		pageFriends: "friends",
		pageGuestbook: "guestbook",
		pageDynamic: "dynamic",
		pageGallery: "gallery",
		pageBooknav: "booknav",
		pageBilibili: "bilibili",
		pageBangumi: "bangumi",
		pageVndb: "vndb",
		pageMal: "mal",
		pageSponsor: "sponsor",
	};
	const basicGroup = (merged.basic ?? {}) as Record<string, unknown>;
	const pagesOut: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(pageMap)) {
		if (typeof basicGroup[k] === "boolean") pagesOut[v] = basicGroup[k];
	}
	merged.pages = {
		...((merged.pages as Record<string, unknown>) ?? {}),
		...pagesOut,
	};
}

export const onRequest = defineMiddleware(async (context, next) => {
	const { request } = context;
	const url = new URL(request.url);

	// 写接口同源校验：Cookie 为 SameSite=Lax 之外的第二道防线
	if (url.pathname.startsWith("/api/") && !isSameOriginRequest(request)) {
		const blocked = originForbiddenResponse();
		applySecurityHeaders(blocked.headers);
		return blocked;
	}

	// 登录态与认证页不入 HTML 缓存（缓存键不含 Cookie，命中会串号）
	const cookieHeader = request.headers.get("Cookie") || "";
	const hasUserSession = /(?:^|;\s*)user_session=/.test(cookieHeader);
	const isAuthPage = [
		"/login",
		"/register",
		"/verify",
		"/setup",
		"/profile",
	].some((p) => url.pathname === p || url.pathname.startsWith(`${p}/`));

	// HTML 页面快路径：先查缓存，命中即返回，避免 seed/settings/version 串行 D1 查询
	const isHtmlPage =
		request.method === "GET" &&
		!url.pathname.startsWith("/admin") &&
		!url.pathname.startsWith("/api") &&
		!hasUserSession &&
		!isAuthPage;

	let htmlCacheKey = "";
	let settingsVersion = "";
	// 首次版本读取失败（D1 故障）时为 null：不做边缘缓存，等价于直接 SSR
	let contentVersions: CacheVersions | null = null;
	const timings: RequestTimings = { d1: 0, render: 0 };
	if (isHtmlPage) {
		try {
			const { getContentVersionsCached } = await import(
				"@server/settings/service"
			);
			const { cfEnv } = await import("./lib/api");
			const versionStart = performance.now();
			contentVersions = await getContentVersionsCached(cfEnv);
			timings.d1 += performance.now() - versionStart;
			settingsVersion = allDomainsCacheVersion(contentVersions);

			// HTML 页按 path 渲染（query 与渲染无关）→ 键仅含 pathname + 该页依赖域的版本；
			// 详见 src/lib/htmlCacheKey.ts（跟踪参数不再导致缓存 miss，各域独立换键）
			htmlCacheKey = buildHtmlCacheKey(
				url,
				formatCacheVersion(pageCacheDomains(url.pathname), contentVersions),
			);
			const cached = await caches.default.match(htmlCacheKey);
			if (cached) {
				const headers = new Headers({
					"Content-Type": "text/html; charset=utf-8",

					"Cache-Control": HTML_CACHE_CONTROL,
					"Cloudflare-CDN-Cache-Control": HTML_CDN_CACHE_CONTROL,
					"X-Firedre-Cache": "CACHE-HIT",
				});
				applySecurityHeaders(headers);
				applyServerTiming(headers, timings);
				return new Response(await cached.text(), { headers });
			}
		} catch {
			// 缓存不可用不影响主流程
		}
	}

	// 站点设置只有渲染路径需要：/api 下仅这三个接口读 locals.settings，
	// 其余接口跳过全表读取，冷 isolate 上省一次 D1 跨区往返（约 0.3s）
	const needsSiteSettings =
		(!url.pathname.startsWith("/api/") &&
			// 验证页是独立轻量页，不读 settings；跳过全表读取省一次 D1 往返
			!url.pathname.startsWith("/verify")) ||
		/^\/api\/(bilibili|mal|vndb\/ulist)\b/.test(url.pathname);

	if (needsSiteSettings) {
		const d1Start = performance.now();
		try {
			const [{ getAllSettings, SETTING_GROUPS }, { settingsDefaults }] =
				await Promise.all([
					import("@server/settings/service"),
					import("@shared/config/settings-defaults"),
				]);
			const { cfEnv } = await import("./lib/api");

			// schema 引导先于渲染：空库首次访问自动建表，避免渲染层查询 500（isolate 内缓存零开销）
			const { ensureSchema } = await import("@server/posts/seed");
			await ensureSchema(cfEnv);

			// seed 仅新 isolate 执行一次（后台运行，不阻塞当前请求）
			const seedFlag = globalThis as unknown as {
				__FIREDRE_SEEDED__?: boolean;
			};
			if (!seedFlag.__FIREDRE_SEEDED__) {
				seedFlag.__FIREDRE_SEEDED__ = true;
				(async () => {
					try {
						const { ensureDefaultPosts } = await import("@server/posts/seed");
						await ensureDefaultPosts(cfEnv);
						// 空 R2 首次访问播种默认「关于页」内容（已有内容不覆盖）
						const { ensureDefaultAbout } = await import("@server/about/seed");
						await ensureDefaultAbout(cfEnv);
					} catch {
						// seed 失败不影响请求；重置标记允许后续请求重试（原实现失败后 isolate 内永不重试）
						seedFlag.__FIREDRE_SEEDED__ = false;
					}
				})();
			}
			// getAllSettings isolate 级缓存：以 settings 域版本为键（设置写入自增该域版本），
			// 命中时省去每 cache-miss 请求的全表 D1 读；TTL 兜底覆盖直改 D1 不 bump 版本的场景
			const settingsCacheVersion = contentVersions?.settings ?? "";
			let groups: Record<string, Record<string, unknown>>;
			const cachedGroups = readIsolateCache<
				Record<string, Record<string, unknown>>
			>("middleware.settings", settingsCacheVersion);
			if (cachedGroups) {
				groups = cachedGroups;
			} else {
				groups = await getAllSettings(cfEnv);
				writeIsolateCache("middleware.settings", settingsCacheVersion, groups);
			}
			const { mergeSettings } = await import("@server/settings/merge");

			const defaults = settingsDefaults as unknown as Record<
				string,
				Record<string, unknown>
			>;
			const groupNames = new Set<string>(SETTING_GROUPS as unknown as string[]);
			const merged = mergeSettings(defaults, groups, groupNames);

			derivePages(merged);
			(context.locals as unknown as SettingsLocals).settings = merged;
			if (settingsVersion) {
				(context.locals as unknown as SettingsLocals).settingsVersion =
					settingsVersion;
			}
		} catch (e) {
			// D1 故障路径动态接管——以 defaults 铺底渲染，页面开关同步派生
			console.warn(
				"[middleware] 站点设置加载失败，本次请求以运行时默认值渲染",
				e,
			);
			try {
				const [{ SETTING_GROUPS }, { settingsDefaults }, { mergeSettings }] =
					await Promise.all([
						import("@server/settings/service"),
						import("@shared/config/settings-defaults"),
						import("@server/settings/merge"),
					]);
				const merged = mergeSettings(
					settingsDefaults as unknown as Record<
						string,
						Record<string, unknown>
					>,
					{},
					new Set<string>(SETTING_GROUPS as unknown as string[]),
				);
				derivePages(merged);
				(context.locals as unknown as SettingsLocals).settings = merged;
			} catch (fallbackError) {
				console.warn(
					"[middleware] 默认值兜底渲染失败，以空配置渲染",
					fallbackError,
				);
				(context.locals as unknown as SettingsLocals).settings = {};
			}
		} finally {
			timings.d1 += performance.now() - d1Start;
		}
	}

	setPlantumlRuntimeConfig(getPlantumlConfig(context.locals));

	const renderStart = performance.now();
	let response = await next();
	timings.render = performance.now() - renderStart;

	// 安全响应头对所有 HTTP 方法生效（含 API 写操作的响应）
	applySecurityHeaders(response.headers);

	if (url.pathname.startsWith("/admin") && request.method === "GET") {
		response.headers.set("Cache-Control", "no-store");
	}
	if (request.method === "GET" && (hasUserSession || isAuthPage)) {
		response.headers.set("Cache-Control", "no-store");
	}
	if (request.method === "GET") {
		const contentType = response.headers.get("content-type") || "";
		const isCacheableHtml =
			contentType.includes("text/html") &&
			!url.pathname.startsWith("/admin") &&
			!url.pathname.startsWith("/api") &&
			!hasUserSession &&
			!isAuthPage;

		// 404 页由 rewrite 渲染时可能与正常页同样返回 200，只靠 status 会把它写进当前请求路径的缓存键
		const noStore = response.headers.get("x-firedre-no-store") === "1";

		// Astro.rewrite 会把状态硬置回 200（rewrites/handler.js state.status = 200），
		// 经 rewrite 渲染的 404 页因此以 200 返回（软 404，会被搜索引擎收录）；
		// 404.astro 已打 no-store 标记，见标记且状态仍为 200 时重建响应纠正为 404。
		// 直达未知路由由 Astro 自身渲染 404.astro，状态本就是 404，不受影响。
		if (noStore && response.status === 200) {
			response = new Response(response.body, {
				status: 404,
				statusText: "Not Found",
				headers: response.headers,
			});
		}

		if (
			isCacheableHtml &&
			htmlCacheKey &&
			response.status === 200 &&
			!noStore
		) {
			response.headers.set("Cache-Control", HTML_CACHE_CONTROL);
			response.headers.set(
				"Cloudflare-CDN-Cache-Control",
				HTML_CDN_CACHE_CONTROL,
			);
			try {
				const html = await response.clone().text();
				if (html.length > 500 && html.length < 900_000) {
					await caches.default.put(
						htmlCacheKey,
						new Response(html, {
							headers: {
								"Content-Type": "text/html; charset=utf-8",
								"Cache-Control": HTML_CACHE_CONTROL,
							},
						}),
					);
				}
			} catch {}
		}
	}

	// 仅 HTML 响应暴露拆分耗时（API/资源响应无需）
	if ((response.headers.get("content-type") || "").includes("text/html")) {
		applyServerTiming(response.headers, timings);
	}

	return response;
});
