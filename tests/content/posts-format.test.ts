import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import type { Browser, Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	canonicalizeFrontmatter,
	serializeFrontmatter,
} from "../../server/posts/frontmatter";
import { launchBrowser, resolveChromiumExecutable } from "../e2e/lib.mjs";

describe("frontmatter-canonical", () => {
	it("已是通用键时保持原值", () => {
		const out = canonicalizeFrontmatter({
			title: "标题",
			date: "2026-03-04T00:00:00+08:00",
			cover: "https://x.test/b.png",
			summary: "摘要二",
			categories: ["随笔"],
			tags: ["x"],
		});
		expect(out.date).toBe("2026-03-04T00:00:00+08:00");
		expect(out.cover).toBe("https://x.test/b.png");
		expect(out.summary).toBe("摘要二");
	});

	it("序列化输出通用键，不输出旧键", () => {
		const md = serializeFrontmatter(
			{
				title: "输出",
				date: "2026-06-07T00:00:00+08:00",
				cover: "https://x.test/d.png",
				summary: "摘要三",
				tags: ["a"],
			},
			"正文\n",
		);
		expect(md).toMatch(/^date: 2026-06-07T00:00:00\+08:00$/m);
		expect(md).toMatch(/^cover: https:\/\/x\.test\/d\.png$/m);
		expect(md).toMatch(/^summary: 摘要三$/m);
		expect(md).not.toMatch(/^published:/m);
		expect(md).not.toMatch(/^image:/m);
		expect(md).not.toMatch(/^excerpt:/m);
	});
});

// sanitizeDynamicHtml 依赖真实 DOM（NamedNodeMap 语义），故打包生产源码后注入真实浏览器执行
const SOURCE = fileURLToPath(
	new URL("../../src/utils/sanitize-html.ts", import.meta.url),
);

type SanitizerGlobal = {
	__SANITIZE__?: { sanitizeDynamicHtml(input: string): string };
};

// 无可用浏览器（新机器/CI）时跳过而不是报错：环境缺失，不是代码缺陷。
// 判定与启动共用 lib.mjs 的同一解析器，避免“检测路径”和“启动路径”不一致。
const hasBrowser = Boolean(await resolveChromiumExecutable());

let browser: Browser | undefined;
let page: Page | undefined;

async function sanitize(html: string): Promise<string> {
	if (!page) throw new Error("浏览器未初始化");
	return page.evaluate((input) => {
		const api = (globalThis as unknown as SanitizerGlobal).__SANITIZE__;
		return api ? api.sanitizeDynamicHtml(input) : "";
	}, html);
}

describe.skipIf(!hasBrowser)("sanitize-html", () => {
	beforeAll(async () => {
		const bundled = await build({
			entryPoints: [SOURCE],
			bundle: true,
			format: "iife",
			globalName: "__SANITIZE__",
			platform: "browser",
			write: false,
		});
		({ browser, page } = (await launchBrowser()) as {
			browser: Browser;
			page: Page;
		});
		await page.addScriptTag({ content: bundled.outputFiles?.[0]?.text ?? "" });
	}, 120_000);

	afterAll(async () => {
		await browser?.close();
	});

	describe("sanitizeDynamicHtml（动态内容客户端消毒，真实浏览器）", () => {
		it("剥离 onerror 事件属性与 javascript: 协议 URL", async () => {
			const img = await sanitize(
				'<img src="https://a.com/x.png" onerror="alert(1)">',
			);
			expect(img).not.toContain("onerror");
			expect(img).toContain('src="https://a.com/x.png"');

			const link = await sanitize('<a href="javascript:alert(1)">x</a>');
			expect(link).not.toContain("javascript:");
			expect(link).toContain("x");
		});

		it("剥离内联 style 与 srcdoc", async () => {
			const span = await sanitize(
				'<span style="position:fixed;inset:0">x</span>',
			);
			expect(span).not.toContain("style=");
			expect(span).toContain("x");

			const div = await sanitize('<div srcdoc="x">y</div>');
			expect(div).not.toContain("srcdoc");
			expect(div).toContain("y");
		});

		it("移除 script 标签但保留文本，并保留白名单属性", async () => {
			const script = await sanitize("<script>alert(1)</script><p>ok</p>");
			expect(script).not.toContain("<script");
			expect(script).toContain("<p>ok</p>");

			const link = await sanitize(
				'<a href="https://ok.com/" title="hi" class="c">x</a>',
			);
			expect(link).toContain('href="https://ok.com/"');
			expect(link).toContain('title="hi"');
			expect(link).toContain('class="c"');
		});
	});
});
