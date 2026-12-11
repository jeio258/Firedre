import { DatabaseSync } from "node:sqlite";
import { beforeAll, describe, expect, it } from "vitest";
import {
	createD1LoginRateLimit,
	LOGIN_MAX_ATTEMPTS,
} from "../../server/auth/loginRateLimit";
import { isSafeHttpUrl } from "../../server/friends/service";
import { isSafeNoticeUrl } from "../../server/notice/normalize";
import { sanitizeHast, sanitizeUrl } from "../../server/posts/sanitize";
import {
	isSafeProxyTarget,
	resolveSafeRedirect,
} from "../../server/utils/safeUrl";
import { makeD1 } from "../helpers/d1";
import { applyMigrations } from "../helpers/migrations";

describe("sanitizeUrl：危险 scheme 拦截", () => {
	it("移除 javascript:/vbscript:/file: 与内嵌控制字符绕过", () => {
		for (const url of [
			"javascript:alert(1)",
			"  javascript:alert(1)  ",
			"vbscript:msgbox",
			"file:///etc/passwd",
			"java\tscript:alert(1)",
			"java\nscript:alert(1)",
			"java\rscript:alert(1)",
			"\tjava\tscript:alert(1)\t",
		]) {
			expect(sanitizeUrl(url), JSON.stringify(url)).toBeUndefined();
		}
	});

	it("移除非图片 data:，保留 http/相对路径/mailto/图片 data:", () => {
		expect(
			sanitizeUrl("data:text/html,<script>alert(1)</script>"),
		).toBeUndefined();
		expect(
			sanitizeUrl("data:image/svg+xml,<svg onload=alert(1)>"),
		).toBeUndefined();
		expect(sanitizeUrl("https://example.com")).toBe("https://example.com");
		expect(sanitizeUrl("/local/path.png")).toBe("/local/path.png");
		expect(sanitizeUrl("mailto:a@b.c")).toBe("mailto:a@b.c");
		expect(sanitizeUrl("data:image/png;base64,AAAA")).toBe(
			"data:image/png;base64,AAAA",
		);
	});
});

describe("sanitizeHast：标签/属性/向量清洗", () => {
	const el = (
		tagName: string,
		properties: Record<string, unknown> = {},
		children: unknown[] = [],
	) => ({
		type: "element",
		tagName,
		properties,
		children,
	});

	it("递归移除 script，保留普通元素", () => {
		const tree = {
			type: "root",
			children: [
				el("p", {}, [{ type: "text", value: "hi" }]),
				el("div", {}, [el("script")]),
			],
		} as {
			type: string;
			children: Array<{ tagName?: string; children?: unknown[] }>;
		};
		sanitizeHast(tree);
		expect(tree.children.map((c) => c.tagName)).toEqual(["p", "div"]);
		expect(tree.children[1].children).toHaveLength(0);
	});

	it("剥离事件属性与危险 href，丢弃 iframe/svg 与 mXSS 向量标签", () => {
		const img = el("img", { src: "/x.png", onerror: "alert(1)", class: "pic" });
		sanitizeHast(img);
		expect(img.properties.onerror).toBeUndefined();
		expect(img.properties.src).toBe("/x.png");

		const a = el("a", { href: "javascript:alert(1)" }, [
			{ type: "text", value: "x" },
		]);
		sanitizeHast(a);
		expect(a.properties.href).toBeUndefined();

		expect(
			sanitizeHast(
				el("iframe", { src: "https://example.com", srcdoc: "<script>" }),
			),
		).toBeNull();
		expect(
			sanitizeHast(el("svg", { xlinkHref: "javascript:alert(1)" })),
		).toBeNull();

		const tree = {
			type: "root",
			children: [el("math"), el("annotation-xml"), el("input"), el("p")],
		} as { type: string; children: Array<{ tagName?: string }> };
		sanitizeHast(tree);
		expect(tree.children.map((c) => c.tagName)).toEqual(["p"]);
	});

	it("srcset 净化为逗号分隔 URL 列表，全非法则删除", () => {
		const img = el("img", {
			srcset: "a.jpg 1x, javascript:alert(1) 2x, /local/b.jpg 2x",
		});
		sanitizeHast(img);
		expect(img.properties.srcset).toBe("a.jpg 1x, /local/b.jpg 2x");

		const bad = el("img", {
			srcset: "javascript:alert(1) 1x, vbscript:msgbox 2x",
		});
		sanitizeHast(bad);
		expect(bad.properties.srcset).toBeUndefined();
	});
});

describe("安全 URL：存储型 XSS 与 SSRF", () => {
	it("friends/notice 链接拦截 javascript:/data:，放行 http(s)/mailto/tel/相对路径", () => {
		expect(isSafeHttpUrl("javascript:alert(1)")).toBe(false);
		expect(isSafeHttpUrl("data:text/html,<script>alert(1)</script>")).toBe(
			false,
		);
		expect(isSafeHttpUrl("vbscript:msgbox")).toBe(false);
		expect(isSafeHttpUrl("")).toBe(false);
		expect(isSafeHttpUrl("https://example.com")).toBe(true);
		expect(isSafeHttpUrl("/local/avatar.png")).toBe(true);

		expect(isSafeNoticeUrl("javascript:alert(1)")).toBe(false);
		expect(isSafeNoticeUrl("data:text/html,<script>alert(1)</script>")).toBe(
			false,
		);
		expect(isSafeNoticeUrl("https://example.com")).toBe(true);
		expect(isSafeNoticeUrl("mailto:a@b.c")).toBe(true);
		expect(isSafeNoticeUrl("tel:10086")).toBe(true);
		expect(isSafeNoticeUrl("/about/")).toBe(true);
	});

	it("cover-proxy 目标：放行公网，阻断私网/环回/链路本地/元数据/保留 TLD", () => {
		for (const u of [
			"https://t.alcy.cc/pc",
			"https://example.com/a.png",
			"https://8.8.8.8/x",
			"https://[2606:4700::1]/x",
		]) {
			expect(isSafeProxyTarget(new URL(u)), u).toBe(true);
		}
		for (const u of [
			"https://127.0.0.1/x",
			"https://10.0.0.5/x",
			"https://172.16.0.1/x",
			"https://192.168.1.1/x",
			"https://169.254.169.254/latest/meta-data/",
			"https://100.64.0.1/x",
			"https://0.0.0.0/x",
			"https://2130706433/x", // WHATWG 归一为 127.0.0.1
			"https://[::1]/x",
			"https://[fd00::1]/x",
			"https://[fe80::1]/x",
			"https://[::ffff:127.0.0.1]/x",
			"https://localhost/x",
			"https://foo.local/x",
			"https://host.internal/x",
		]) {
			expect(isSafeProxyTarget(new URL(u)), u).toBe(false);
		}
	});

	it("重定向逐跳校验：相对 Location 与公网 https 放行，私网/非 https 阻断", () => {
		const cur = new URL("https://t.alcy.cc/pc");
		expect(resolveSafeRedirect(cur, "/pic/pc/548.webp")?.href).toBe(
			"https://t.alcy.cc/pic/pc/548.webp",
		);
		expect(
			resolveSafeRedirect(cur, "https://cdn.example.com/a.webp")?.href,
		).toBe("https://cdn.example.com/a.webp");
		for (const loc of [
			"https://127.0.0.1/x",
			"https://10.0.0.5/x",
			"https://192.168.1.1/x",
			"https://169.254.169.254/latest/meta-data/",
			"https://[::1]/x",
			"https://localhost/x",
			"https://host.internal/x",
			"http://example.com/x",
			"https://",
		]) {
			expect(resolveSafeRedirect(cur, loc), loc).toBeNull();
		}
	});
});

describe("登录限流：达到阈值原子锁定", () => {
	let store: ReturnType<typeof createD1LoginRateLimit>;

	beforeAll(() => {
		const db = new DatabaseSync(":memory:");
		applyMigrations(db);
		store = createD1LoginRateLimit(makeD1(db) as never);
	});

	it("达到阈值的那次失败即锁定，clear 后解除", async () => {
		const ip = "10.9.0.1";
		let last: { locked: boolean; retryAfterSec: number } | null = null;
		for (let i = 0; i < LOGIN_MAX_ATTEMPTS; i++) {
			last = await store.recordFailure(ip);
		}
		expect(last?.locked).toBe(true);
		expect(last?.retryAfterSec).toBeGreaterThan(0);
		expect((await store.check(ip)).allowed).toBe(false);

		await store.clear(ip);
		expect((await store.check(ip)).allowed).toBe(true);
	});

	it("未达阈值不锁定", async () => {
		const r = await store.recordFailure("10.9.0.2");
		expect(r.locked).toBe(false);
		expect((await store.check("10.9.0.2")).allowed).toBe(true);
	});
});
