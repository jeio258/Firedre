import { describe, expect, it } from "vitest";
import {
	GALLERY_HUB_R2_KEY,
	galleryAlbumR2Key,
} from "../server/gallery/constants";
import {
	parseAlbumSource,
	serializeAlbumMarkdown,
} from "../server/gallery/frontmatter";
import { upsertGalleryAlbum } from "../server/gallery/service";
import { makeNullD1 } from "./helpers/d1";
import { makeR2 } from "./helpers/r2";

const ALBUM_MD = [
	"---",
	"layout: gallery-album",
	"title: 流萤",
	"source: local",
	"customKey: custom-value",
	"keepMe:",
	"  nested: 1",
	"photos:",
	"  - url: /api/gallery-files/a/files/1.jpg",
	"    type: video",
	"    poster: /api/gallery-files/a/files/1.jpg",
	"    date: 2026-08-31",
	"---",
	"正文",
].join("\n");

describe("相册 frontmatter：未知键合并保留（不重建白名单）", () => {
	it("解析后未知键随规范化结果带出", () => {
		const { frontmatter } = parseAlbumSource(ALBUM_MD);
		const raw = frontmatter as Record<string, unknown>;
		expect(raw.customKey).toBe("custom-value");
		expect(raw.keepMe).toEqual({ nested: 1 });
		expect(raw.title).toBe("流萤");
	});

	it("照片 poster / date 往返不丢", () => {
		const { frontmatter, content } = parseAlbumSource(ALBUM_MD);
		const serialized = serializeAlbumMarkdown(frontmatter, content);
		const photo = parseAlbumSource(serialized).frontmatter.photos?.[0];
		expect(photo).toEqual({
			url: "/api/gallery-files/a/files/1.jpg",
			type: "video",
			poster: "/api/gallery-files/a/files/1.jpg",
			date: "2026-08-31",
		});
	});

	it("未知键落盘保留，管理键按规范化值重建", () => {
		const { frontmatter, content } = parseAlbumSource(ALBUM_MD);
		const out = serializeAlbumMarkdown(frontmatter, content);
		expect(out).toContain("customKey");
		expect(out).toContain("keepMe");
		expect(parseAlbumSource(out).content).toBe("正文");
	});

	it("口令与危险键不落盘（防明文泄漏与原型污染）", () => {
		const raw = JSON.parse(
			'{"title":"t","password":"plain-secret","__proto__":{"polluted":true},"constructor":{"x":1},"prototype":{"y":1}}',
		) as Record<string, unknown>;
		const out = serializeAlbumMarkdown(raw as never, "");
		expect(out).not.toContain("plain-secret");
		expect(out).not.toContain("__proto__");
		expect(out).not.toContain("constructor");
		expect(out).not.toContain("prototype");
		expect(({} as Record<string, unknown>).polluted).toBeUndefined();
	});

	it("markdown 内含 __proto__ 键时不污染原型", () => {
		const md = [
			"---",
			"layout: gallery-album",
			"title: 恶意",
			'"__proto__":',
			"  polluted: true",
			"---",
			"",
		].join("\n");
		const { frontmatter } = parseAlbumSource(md);
		expect(({} as Record<string, unknown>).polluted).toBeUndefined();
		expect(Object.prototype).not.toHaveProperty("polluted");
		const out = serializeAlbumMarkdown(frontmatter, "");
		expect(out).not.toContain("__proto__");
	});
});

describe("upsertGalleryAlbum：R2 相册写盘保留客户端未知键", () => {
	const HUB_MD = "---\nlayout: gallery\nalbums:\n  - firefly\n---\n";

	it("保存后 index.md 保留未知键、丢弃 password 字段", async () => {
		const r2 = makeR2({ [GALLERY_HUB_R2_KEY]: HUB_MD });
		const env = {
			DB: makeNullD1(),
			BUCKET: r2,
			SESSION_SECRET: "s".repeat(40),
		} as never;

		await upsertGalleryAlbum(
			env,
			"firefly",
			[
				"---",
				"layout: gallery-album",
				"title: 流萤",
				"source: local",
				"password: plain-secret",
				"customKey: custom-value",
				"photos:",
				"  - url: /1.jpg",
				"    poster: /poster.jpg",
				"    date: 2026-01-02",
				"---",
				"",
			].join("\n"),
		);

		const stored = r2.store.get(galleryAlbumR2Key("firefly")) ?? "";
		const parsed = parseAlbumSource(stored).frontmatter as Record<
			string,
			unknown
		>;
		expect(parsed.customKey).toBe("custom-value");
		expect(parsed.photos).toEqual([
			{ url: "/1.jpg", poster: "/poster.jpg", date: "2026-01-02" },
		]);
		expect(stored).not.toContain("plain-secret");
	});
});
