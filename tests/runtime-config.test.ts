import {
	getDynamicConfig,
	getNavbarConfig,
	getPanelConfig,
	getSidebarConfig,
	getSiteConfig,
	getSponsorConfig,
	getWallpaperConfig,
} from "@shared/config/runtime";
import { describe, expect, it } from "vitest";
import { mergeSettings } from "../server/settings/merge";
import { SETTING_GROUPS } from "../server/settings/service";
import {
	SETTINGS_NODE_ID,
	writeClientData,
} from "../shared/config/runtime/client-data";
import { settingsDefaults } from "../shared/config/settings-defaults";

// 真实运行时输入：middleware 恒传 merge(defaults, D1) 结果，空对象不是合法输入
const mergedDefaults = () =>
	mergeSettings(
		settingsDefaults as unknown as Record<string, Record<string, unknown>>,
		{},
		new Set(SETTING_GROUPS as unknown as string[]),
	);

describe("runtime.getWallpaperConfig", () => {
	it("后台设置 theme.bannerUrl 时，src.desktop 替换为代理 URL（替换语义 + 外链代理）", () => {
		const config = getWallpaperConfig({
			settings: {
				theme: { mode: "banner", bannerUrl: "https://t.alcy.cc/ycy" },
			},
		});
		const src = config.src as { desktop?: string[]; mobile?: string[] };
		expect(src.desktop).toEqual([
			"/api/cover-proxy/?u=https%3A%2F%2Ft.alcy.cc%2Fycy&w=1920&f=avif",
		]);
	});

	it("外链移动壁纸按移动断点取 828 宽（避免移动端拉 1920 大图）", () => {
		const config = getWallpaperConfig({
			settings: {
				theme: { mode: "banner", mobileImages: "https://t.alcy.cc/ycy" },
			},
		});
		const src = config.src as { mobile?: string[] };
		expect(src.mobile).toEqual([
			"/api/cover-proxy/?u=https%3A%2F%2Ft.alcy.cc%2Fycy&w=828&f=avif",
		]);
	});

	it("本站相对路径壁纸不包代理", () => {
		const config = getWallpaperConfig({
			settings: { theme: { mode: "banner", bannerUrl: "/bg/local.jpg" } },
		});
		const src = config.src as { desktop?: string[]; mobile?: string[] };
		expect(src.desktop).toEqual(["/bg/local.jpg"]);
	});

	it("后台未设置 bannerUrl 时，保留静态默认桌面壁纸", () => {
		const config = getWallpaperConfig({ settings: mergedDefaults() });
		const src = config.src as { desktop?: string[]; mobile?: string[] };
		expect(src.desktop?.length ?? 0).toBeGreaterThan(0);
	});

	it("后台设置 mobileImages 时替换 mobile", () => {
		const config = getWallpaperConfig({
			settings: { theme: { mobileImages: "/img/m.jpg" } },
		});
		const src = config.src as { mobile?: string[] };
		expect(src.mobile).toEqual(["/img/m.jpg"]);
	});

	it("空 bannerUrl 回退默认壁纸（defaults 基底仍在）", () => {
		const config = getWallpaperConfig({
			settings: { theme: { ...mergedDefaults().theme, bannerUrl: "" } },
		});
		const src = config.src as { desktop?: string[] };
		expect(src.desktop?.length ?? 0).toBeGreaterThan(0);
	});

	it("后台 overlayCardOpacity 覆盖静态默认（卡片透明度可后台修改）", () => {
		const config = getWallpaperConfig({
			settings: { theme: { overlayCardOpacity: 0.3 } },
		});
		expect(config.overlay?.cardOpacity).toBe(0.3);
	});

	it("overlay 未设置 cardOpacity 时回退静态默认 0.6", () => {
		const config = getWallpaperConfig({ settings: mergedDefaults() });
		expect(config.overlay?.cardOpacity).toBe(0.6);
	});

	it("homeSubtitles 为数组(middleware已解析)时直接采用", () => {
		const config = getWallpaperConfig({
			settings: { theme: { homeSubtitles: ["副标题一", "副标题二"] } },
		});
		expect(config.common?.homeText?.subtitle).toEqual(["副标题一", "副标题二"]);
	});

	it("homeSubtitles 为 JSON 字符串时解析为数组", () => {
		const config = getWallpaperConfig({
			settings: { theme: { homeSubtitles: '["副标题A","副标题B"]' } },
		});
		expect(config.common?.homeText?.subtitle).toEqual(["副标题A", "副标题B"]);
	});

	it("typewriter 布尔开关正确转为对象 enable", () => {
		const on = getWallpaperConfig({
			settings: { theme: { typewriter: true } },
		});
		expect(on.common?.homeText?.typewriter?.enable).toBe(true);
		const off = getWallpaperConfig({
			settings: { theme: { typewriter: false } },
		});
		expect(off.common?.homeText?.typewriter?.enable).toBe(false);
	});
});

describe("runtime.getSiteConfig", () => {
	it("后台 basic 组 title/subtitle 覆盖静态默认", () => {
		const config = getSiteConfig({
			settings: { basic: { title: "我的博客", subtitle: "副标题" } },
		});
		expect(config.title).toBe("我的博客");
		expect(config.subtitle).toBe("副标题");
	});

	it("无后台设置时使用静态默认", () => {
		const config = getSiteConfig({ settings: mergedDefaults() });
		expect(typeof config.title).toBe("string");
		expect(config.title.length).toBeGreaterThan(0);
	});

	it("conflictedKey title 从平铺层读不到时，仍从 basic 组读取", () => {
		const config = getSiteConfig({
			settings: { basic: { title: "嵌套标题" } },
		});
		expect(config.title).toBe("嵌套标题");
	});

	it("裸域名 siteUrl 自动补全 https:// 协议（防止 new URL 崩溃导致白屏）", () => {
		const config = getSiteConfig({
			settings: { basic: { siteUrl: "www.994613.xyz" } },
		});
		expect(config.site_url).toBe("https://www.994613.xyz");
	});

	it("已带协议的 siteUrl 保持不变", () => {
		const config = getSiteConfig({
			settings: { basic: { siteUrl: "https://example.com" } },
		});
		expect(config.site_url).toBe("https://example.com");
	});
});

describe("runtime.getSidebarConfig", () => {
	it("读取后台 sidebar 组 show 开关", () => {
		const config = getSidebarConfig({
			settings: { sidebar: { showProfile: false, showTags: false } },
		});
		expect(config.showProfile).toBe(false);
		expect(config.showTags).toBe(false);
	});

	it("未设置时 show 开关默认 true", () => {
		const config = getSidebarConfig({ settings: mergedDefaults() });
		expect(config.showProfile).toBe(true);
		expect(config.showTags).toBe(true);
	});
});

describe("runtime.getSponsorConfig", () => {
	it("读取后台 sponsor 组开关", () => {
		const config = getSponsorConfig({
			settings: {
				sponsor: { showButtonInPost: false, showSponsorsList: false },
			},
		});
		expect(config.showButtonInPost).toBe(false);
		expect(config.showSponsorsList).toBe(false);
	});
});

describe("runtime.getDynamicConfig", () => {
	it("读取后台 dynamic 组 apiUrl/profileUrl", () => {
		const config = getDynamicConfig({
			settings: { dynamic: { apiUrl: "/api/feed.json", profileUrl: "/me" } },
		});
		expect(config.apiUrl).toBe("/api/feed.json");
		expect(config.profileUrl).toBe("/me");
	});
});

describe("runtime.getPanelConfig", () => {
	it("读取后台 panel 组开关，未设置时用 displaySettingsConfig 默认", () => {
		const config = getPanelConfig({
			settings: { panel: { wallpaperModeSwitchable: true } },
		});
		expect(config.wallpaperModeSwitchable).toBe(true);
		expect(typeof config.enable).toBe("boolean");
	});
});

describe("runtime.getNavbarConfig 导航栏模式", () => {
	it("后台设置 navbar.navbarMode 时优先生效", () => {
		const config = getNavbarConfig({
			settings: { nav: { navbarMode: "dynamic" } },
		});
		expect(config.navbarMode).toBe("dynamic");
	});

	it("非法 navbarMode 回退到旧 stickyNavbar 映射（false→static）", () => {
		const config = getNavbarConfig({
			settings: { nav: { navbarMode: "bogus", stickyNavbar: false } },
		});
		expect(config.navbarMode).toBe("static");
	});

	it("无后台设置时使用静态默认（fixed，保持原 stickyNavbar:true 行为）", () => {
		const config = getNavbarConfig({ settings: mergedDefaults() });
		expect(config.navbarMode).toBe("fixed");
	});
});

describe("runtime.getSiteConfig.post 文章底部区块开关", () => {
	it("后台关闭全部开关时运行时读到 false", () => {
		const post = getSiteConfig({
			settings: {
				post: {
					share: false,
					postNavigation: false,
					relatedPosts: false,
					randomPosts: false,
				},
			},
		}).post;
		expect(post.share).toBe(false);
		expect(post.postNavigation).toBe(false);
		expect(post.relatedPosts).toBe(false);
		expect(post.randomPosts).toBe(false);
	});

	it("无后台设置时回退静态默认（全部 true）", () => {
		const post = getSiteConfig({ settings: mergedDefaults() }).post;
		expect(post.share).toBe(true);
		expect(post.postNavigation).toBe(true);
		expect(post.relatedPosts).toBe(true);
		expect(post.randomPosts).toBe(true);
	});

	it("后台只关部分开关时其余保持开启", () => {
		const post = getSiteConfig({
			settings: { post: { randomPosts: false } },
		}).post;
		expect(post.randomPosts).toBe(false);
		expect(post.relatedPosts).toBe(true);
		expect(post.share).toBe(true);
	});
});

describe("resolveClientNavbarMode 客户端解析（内联数据节点）", () => {
	// 客户端设置只有一条读路径：shared/config/runtime/client-data 的缓存/节点
	const stubWindow = (settings: unknown) => {
		writeClientData(SETTINGS_NODE_ID, settings);
	};

	it("后台设置 dynamic 时客户端解析为 dynamic（非静态 fixed）", async () => {
		stubWindow({ nav: { navbarMode: "dynamic" } });
		const { resolveClientNavbarMode } = await import("@/config");
		expect(resolveClientNavbarMode()).toBe("dynamic");
	});

	it("注入对象身份变化后重新解析（L2 实时感知）", async () => {
		stubWindow({ nav: { navbarMode: "static" } });
		const { resolveClientNavbarMode } = await import("@/config");
		expect(resolveClientNavbarMode()).toBe("static");
	});
});
