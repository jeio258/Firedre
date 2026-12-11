import { describe, expect, it } from "vitest";
import {
	canonicalizeFrontmatter,
	serializeFrontmatter,
	splitMarkdown,
} from "../server/posts/frontmatter";

describe("frontmatter 通用化（B 方案）", () => {
	it("旧键映射到通用键：published→date、image→cover、excerpt→summary、category→categories", () => {
		const out = canonicalizeFrontmatter({
			title: "标题",
			published: "2026-01-02",
			image: "https://x.test/a.png",
			excerpt: "摘要",
			category: "技术",
			tags: ["a", "b"],
		});
		expect(out.date).toBe("2026-01-02");
		expect(out.cover).toBe("https://x.test/a.png");
		expect(out.summary).toBe("摘要");
		expect(out.categories).toEqual(["技术"]);
		expect(out.tags).toEqual(["a", "b"]);
		expect(out).not.toHaveProperty("published");
		expect(out).not.toHaveProperty("image");
		expect(out).not.toHaveProperty("excerpt");
		expect(out).not.toHaveProperty("category");
	});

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

	it("站点专有键原样保留", () => {
		const out = canonicalizeFrontmatter({
			title: "标题",
			date: "2026-01-01",
			password: "pw",
			series: "系列",
			seriesOrder: 2,
			comment: false,
			pinned: true,
			hidden: true,
			sourceLink: "https://from.test",
			licenseName: "CC BY",
		});
		expect(out.password).toBe("pw");
		expect(out.series).toBe("系列");
		expect(out.seriesOrder).toBe(2);
		expect(out.comment).toBe(false);
		expect(out.pinned).toBe(true);
		expect(out.hidden).toBe(true);
		expect(out.sourceLink).toBe("https://from.test");
		expect(out.licenseName).toBe("CC BY");
	});

	it("splitMarkdown 读取时即完成归一（存量内容无需改写）", () => {
		const source = `---\ntitle: 旧格式\npublished: 2026-05-06\nimage: https://x.test/c.png\nexcerpt: 旧摘要\n---\n\n正文\n`;
		const { frontmatter, content } = splitMarkdown(source);
		expect(frontmatter.date).toBe("2026-05-06");
		expect(frontmatter.cover).toBe("https://x.test/c.png");
		expect(frontmatter.summary).toBe("旧摘要");
		expect(content.trim()).toBe("正文");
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
