#!/usr/bin/env node
// 审计套件（合并 site-audit / admin-audit / full-audit / live-audit）：
// 前台移动/桌面交互与可访问性、后台视觉/UX/IA/响应式、全功能正负用例、全站只读采样。
// 用法: node tests/e2e/audit.mjs [base-url] [outJson] [--suite=settings]
//   - base-url 缺省时沿用各子套件原默认地址（site 8973 / admin 9023 / full 8941），
//     live-audit 缺省时自行拉起预览（端口 4395）
//   - outJson：site-audit 报告输出（默认 /tmp/site-audit.json）
//   - --suite=settings：只枚举后台设置页分类与组别（仅 admin-audit）
import { writeFileSync } from "node:fs";
import {
	check,
	isMainModule,
	launchBrowser,
	login,
	runSuites,
	startPreview,
	stopPreview,
	summary,
} from "./lib.mjs";

// ===== site-audit：移动/桌面交互与可访问性 =====
const SITE_DEFAULT_BASE = "http://localhost:8973";
const SITE_DEFAULT_OUT = "/tmp/site-audit.json";
const SITE_PAGES = [
	"/",
	"/page/2/",
	"/about/",
	"/archive/",
	"/categories/",
	"/tags/",
	"/series/",
	"/friends/",
	"/sponsor/",
	"/guestbook/",
	"/gallery/",
	"/dynamic/",
	"/booknav/",
	"/search/",
	"/rss/",
	"/posts/firedre/",
];

async function gotoRetry(page, url) {
	for (let i = 0; i < 2; i++) {
		try {
			return await page.goto(url, { waitUntil: "load", timeout: 45000 });
		} catch (e) {
			if (i === 1) throw e;
			await page.waitForTimeout(1500);
		}
	}
}

export async function siteAudit(base, outFile) {
	const OUT = outFile || SITE_DEFAULT_OUT;
	const report = {
		touch: [],
		overlap: [],
		overflow: [],
		a11y: [],
		seo: [],
		links: {},
		tap: [],
		harness: [],
	};

	async function mobileChecks() {
		const { browser, page } = await launchBrowser(
			{ width: 390, height: 844 },
			{ hasTouch: true, isMobile: true },
		);
		for (const p of SITE_PAGES) {
			try {
				await gotoRetry(page, base + p);
				await page.waitForTimeout(1100);
				const r = await page.evaluate(() => {
					const effectivePE = (el) => {
						let cur = el;
						while (cur && cur !== document.body) {
							if (getComputedStyle(cur).pointerEvents === "none") return "none";
							cur = cur.parentElement;
						}
						return "auto";
					};
					const hiddenByState = (el) =>
						!!el.closest("[inert]") ||
						el.closest('[aria-hidden="true"]') !== null;
					const isInteractive = (el) => {
						const t = el.tagName;
						if (
							t === "A" ||
							t === "BUTTON" ||
							t === "INPUT" ||
							t === "SELECT" ||
							t === "TEXTAREA" ||
							t === "SUMMARY"
						)
							return true;
						const role = el.getAttribute("role");
						return !!(
							role && /button|link|menuitem|tab|checkbox|switch/.test(role)
						);
					};
					const small = [],
						covered = [];
					for (const el of document.querySelectorAll("*")) {
						if (!isInteractive(el)) continue;
						if (effectivePE(el) === "none") continue; // 不可交互（含关闭面板）
						if (hiddenByState(el)) continue; // inert / aria-hidden
						if (el.checkVisibility && !el.checkVisibility()) continue;
						const rect = el.getBoundingClientRect();
						const cs = getComputedStyle(el);
						if (rect.width === 0 || rect.height === 0) continue;
						if (rect.bottom < 0 || rect.top > window.innerHeight) continue;
						// 触控热区：行内文本链接按 WCAG 2.5.8 例外
						const inlineTextLink =
							el.tagName === "A" &&
							cs.display.startsWith("inline") &&
							!el.querySelector("img,svg");
						if (!inlineTextLink && (rect.width < 44 || rect.height < 44)) {
							small.push({
								sel:
									el.tagName +
									(el.id ? "#" + el.id : "") +
									"." +
									String(el.className).slice(0, 34),
								w: Math.round(rect.width),
								h: Math.round(rect.height),
								text: (el.textContent || "").trim().slice(0, 14),
							});
						}
						// 遮挡：中心点最上层既非自身/后代，且该层自身可点击（PE != none）
						const cx = Math.min(
							Math.max(rect.left + rect.width / 2, 1),
							window.innerWidth - 1,
						);
						const cy = Math.min(
							Math.max(rect.top + rect.height / 2, 1),
							window.innerHeight - 1,
						);
						const top = document.elementFromPoint(cx, cy);
						if (top && top !== el && !el.contains(top) && !top.contains(el)) {
							if (getComputedStyle(top).pointerEvents !== "none") {
								covered.push({
									sel: el.tagName + (el.id ? "#" + el.id : ""),
									by: top.tagName + "." + String(top.className).slice(0, 30),
									w: Math.round(rect.width),
									h: Math.round(rect.height),
									text: (el.textContent || "").trim().slice(0, 14),
								});
							}
						}
					}
					const docW = document.documentElement.scrollWidth;
					return {
						small,
						covered,
						overflow: {
							docW,
							winW: window.innerWidth,
							offenders: [...document.querySelectorAll("*")]
								.filter(
									(el) =>
										el.getBoundingClientRect().right > window.innerWidth + 2,
								)
								.slice(0, 4)
								.map(
									(el) => `${el.tagName}.${String(el.className).slice(0, 22)}`,
								),
						},
					};
				});
				if (r.small.length) report.touch.push({ page: p, items: r.small });
				if (r.covered.length)
					report.overlap.push({ page: p, items: r.covered });
				if (r.overflow.docW > r.overflow.winW + 2)
					report.overflow.push({ page: p, ...r.overflow });
			} catch (e) {
				report.harness.push({
					page: p,
					fn: "mobile",
					err: e.message.slice(0, 70),
				});
			}
		}
		await browser.close();
	}

	async function tapChecks() {
		const { browser, page } = await launchBrowser(
			{ width: 390, height: 844 },
			{ hasTouch: true, isMobile: true },
		);
		const cases = [
			[
				"抽屉开关",
				async () => {
					await page.tap("#nav-menu-switch");
					await page.waitForTimeout(900);
					const open = await page.evaluate(() => {
						const el = document.querySelector("#nav-menu-panel");
						const r = el?.getBoundingClientRect();
						return !!r && r.width > 0 && !el.hasAttribute("inert");
					});
					if (open) {
						await page.evaluate(() =>
							document.querySelector(".mobile-menu-scrim")?.click(),
						);
						await page.waitForTimeout(600);
					}
					return open;
				},
			],
			[
				"主题面板",
				async () => {
					await page.tap("#scheme-switch");
					await page.waitForTimeout(800);
					const open = await page.evaluate(() => {
						const el = document.querySelector("#theme-mode-panel");
						return !!el && !el.hasAttribute("inert");
					});
					await page.evaluate(() =>
						document.querySelector("#scheme-switch")?.click(),
					);
					await page.waitForTimeout(400);
					return open;
				},
			],
			[
				"音乐面板（点击后初始化）",
				async () => {
					await page.tap("#music-player-switch");
					await page.waitForTimeout(6000);
					return page.evaluate(
						() => !!window.__fireflyMusic?.getState?.()?.initialized,
					);
				},
			],
			[
				"展示设置面板",
				async () => {
					if ((await page.locator("#display-settings-switch").count()) === 0)
						return true;
					await page.tap("#display-settings-switch");
					await page.waitForTimeout(900);
					const open = await page.evaluate(() => {
						const el = document.querySelector("#display-setting");
						return !!el && !el.hasAttribute("inert");
					});
					await page.evaluate(() =>
						document.querySelector("#display-settings-switch")?.click(),
					);
					return open;
				},
			],
			[
				"导航链接跳转",
				async () => {
					const href = await page.evaluate(
						() =>
							[...document.querySelectorAll('#navbar a[href^="/"]')]
								.find((a) => a.getBoundingClientRect().width > 0)
								?.getAttribute("href") || null,
					);
					if (!href) return false;
					await page.evaluate(
						(h) => document.querySelector(`a[href="${h}"]`)?.click(),
						href,
					);
					await page.waitForTimeout(2200);
					return page.evaluate(
						(h) => location.pathname.startsWith(h.replace(/\/$/, "")),
						href,
					);
				},
			],
			[
				"回到顶部",
				async () => {
					await page.evaluate(() => window.scrollTo(0, 3000));
					await page.waitForTimeout(700);
					const before = await page.evaluate(() => window.scrollY);
					await page.evaluate(() =>
						document.querySelector("#back-to-top-btn")?.click(),
					);
					await page.waitForTimeout(1600);
					return (await page.evaluate(() => window.scrollY)) < before;
				},
			],
		];
		for (const [name, act] of cases) {
			try {
				if (/^about:blank$/.test(page.url())) await gotoRetry(page, base + "/");
				report.tap.push({ name, ok: !!(await act()) });
			} catch (e) {
				report.tap.push({ name, ok: false, err: e.message.slice(0, 70) });
			}
		}
		await browser.close();
	}

	async function a11yChecks() {
		const { browser, page } = await launchBrowser({ width: 1440, height: 900 });
		for (const p of SITE_PAGES) {
			try {
				await gotoRetry(page, base + p);
				await page.waitForTimeout(800);
				const r = await page.evaluate(() => {
					const out = {
						imgNoAlt: [],
						btnNoName: [],
						inputNoLabel: [],
						headingSkip: [],
						contrast: [],
					};
					for (const img of document.querySelectorAll("img"))
						if (!img.hasAttribute("alt"))
							out.imgNoAlt.push(String(img.getAttribute("src")).slice(0, 46));
					for (const el of document.querySelectorAll(
						"button, [role=button], a[href]",
					)) {
						if (el.closest("[inert]")) continue;
						const name =
							(
								el.getAttribute("aria-label") ||
								el.getAttribute("title") ||
								el.textContent ||
								""
							).trim() ||
							el.querySelector("img[alt]")?.getAttribute("alt") ||
							"";
						if (!name)
							out.btnNoName.push(
								el.tagName +
									(el.id ? "#" + el.id : "") +
									"." +
									String(el.className).slice(0, 28),
							);
					}
					for (const inp of document.querySelectorAll(
						"input:not([type=hidden]), select, textarea",
					)) {
						const id = inp.getAttribute("id");
						const ok =
							(id && document.querySelector(`label[for="${id}"]`)) ||
							inp.closest("label") ||
							inp.getAttribute("aria-label") ||
							inp.getAttribute("aria-labelledby") ||
							inp.getAttribute("placeholder");
						if (!ok) out.inputNoLabel.push(inp.tagName + (id ? "#" + id : ""));
					}
					const hs = [...document.querySelectorAll("h1,h2,h3,h4,h5,h6")].map(
						(h) => Number(h.tagName[1]),
					);
					for (let i = 1; i < hs.length; i++)
						if (hs[i] - hs[i - 1] > 1) {
							out.headingSkip.push(`h${hs[i - 1]}→h${hs[i]}`);
							break;
						}
					// 颜色解析：用 canvas 把 oklch/color-mix 等解析成 rgb；
					// 哨兵值检测解析失败（如浏览器不支持 oklch）→ 返回 null 跳过，避免 fg==bg 误报
					// 颜色→sRGB：用 1×1 canvas 绘制后回读像素，强制把 oklch/oklab/color-mix
					// 等转换为 sRGB（注：canvas.fillStyle 会原样回写这些色彩空间，直接正则取数会得到
					// rgb(0.95,0.01,165) 这类垃圾值→亮度全错）；哨兵值检测解析失败→null 跳过
					const cvs = document.createElement("canvas");
					cvs.width = 1;
					cvs.height = 1;
					const cv = cvs.getContext("2d", { willReadFrequently: true });
					const SENTINEL = "#010203";
					const toRgb = (c) => {
						try {
							cv.globalCompositeOperation = "copy";
							cv.fillStyle = SENTINEL;
							cv.fillStyle = c;
							if (String(cv.fillStyle).toLowerCase() === SENTINEL) return null;
							cv.fillRect(0, 0, 1, 1);
							const d = cv.getImageData(0, 0, 1, 1).data;
							return [d[0], d[1], d[2], d[3] / 255];
						} catch {
							return null;
						}
					};
					const over = (top, bottom) => {
						const a = top[3];
						return [
							top[0] * a + bottom[0] * (1 - a),
							top[1] * a + bottom[1] * (1 - a),
							top[2] * a + bottom[2] * (1 - a),
							1,
						];
					};
					const lum = (rgb) => {
						const [r, g, b] = rgb.slice(0, 3).map((v) => {
							v /= 255;
							return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
						});
						return 0.2126 * r + 0.7152 * g + 0.0722 * b;
					};
					// 背景：逐级向上收集半透明层，以白底为基础自下而上合成，命中完全不透明层即止
					const findBg = (el) => {
						const layers = [];
						let cur = el;
						while (cur) {
							const c = toRgb(getComputedStyle(cur).backgroundColor);
							if (c === null) return null;
							if (c[3] > 0) layers.push(c);
							if (c[3] > 0.999) break;
							cur = cur.parentElement;
						}
						let rgb = [255, 255, 255, 1];
						for (let i = layers.length - 1; i >= 0; i--)
							rgb = over(layers[i], rgb);
						return rgb;
					};
					for (const el of [
						...document.querySelectorAll("p, li, a, button, span, h1, h2, h3"),
					].slice(0, 500)) {
						const txt = (el.textContent || "").trim();
						if (txt.length < 4 || txt.length > 80) continue;
						if (
							el.closest("[inert]") ||
							(el.checkVisibility && !el.checkVisibility())
						)
							continue;
						const cs = getComputedStyle(el);
						if (cs.textDecoration.includes("underline")) continue;
						const fgRaw = toRgb(cs.color);
						const bg = findBg(el);
						if (!fgRaw || !bg || fgRaw[3] <= 0) continue;
						const fg = over(fgRaw, bg); // 半透明文字（如 .text-50）按实际叠加计算
						const L1 = lum(fg),
							L2 = lum(bg);
						const ratio = (Math.max(L1, L2) + 0.05) / (Math.min(L1, L2) + 0.05);
						const size = Number.parseFloat(cs.fontSize) || 16;
						const bold = Number(cs.fontWeight) >= 700;
						const large = size >= 24 || (size >= 18.66 && bold);
						const need = large ? 3 : 4.5;
						if (ratio < need)
							out.contrast.push({
								t: txt.slice(0, 16),
								r: Number(ratio.toFixed(2)),
								need,
								size: Math.round(size),
							});
						if (out.contrast.length > 5) break;
					}
					return out;
				});
				if (
					r.imgNoAlt.length ||
					r.btnNoName.length ||
					r.inputNoLabel.length ||
					r.headingSkip.length ||
					r.contrast.length
				)
					report.a11y.push({ page: p, ...r });
			} catch (e) {
				report.harness.push({
					page: p,
					fn: "a11y",
					err: e.message.slice(0, 70),
				});
			}
		}
		await browser.close();
	}

	async function seoChecks() {
		const { browser, page } = await launchBrowser({ width: 1440, height: 900 });
		for (const p of SITE_PAGES) {
			try {
				const resp = await gotoRetry(page, base + p);
				await page.waitForTimeout(600);
				const r = await page.evaluate(() => ({
					title: (document.title || "").length,
					desc:
						document
							.querySelector('meta[name="description"]')
							?.getAttribute("content")?.length || 0,
					canonical: !!document.querySelector('link[rel="canonical"]'),
					og: !!document.querySelector('meta[property="og:title"]'),
					viewport:
						document
							.querySelector('meta[name="viewport"]')
							?.getAttribute("content") || "",
					lang: document.documentElement.lang || "",
					h1: document.querySelectorAll("h1").length,
					jsonld: document.querySelectorAll(
						'script[type="application/ld+json"]',
					).length,
				}));
				const issues = [];
				if (!r.title) issues.push("缺 title");
				if (r.title > 60) issues.push(`title 过长(${r.title})`);
				if (!r.desc) issues.push("缺 description");
				if (!r.canonical) issues.push("缺 canonical");
				if (!r.og) issues.push("缺 og:title");
				if (!/width=device-width/.test(r.viewport))
					issues.push("viewport 缺 width=device-width");
				if (r.h1 !== 1) issues.push(`h1=${r.h1}`);
				if (!r.lang) issues.push("缺 html lang");
				if (issues.length)
					report.seo.push({ page: p, status: resp?.status(), issues });
			} catch (e) {
				report.harness.push({
					page: p,
					fn: "seo",
					err: e.message.slice(0, 70),
				});
			}
		}
		await browser.close();
	}

	// 链接与元信息：纯 fetch（不依赖浏览器，避免 workerd 崩溃污染）
	async function linkChecks() {
		const seen = new Map();
		const bad = [];
		for (const start of [
			"/",
			"/posts/firedre/",
			"/gallery/",
			"/about/",
			"/archive/",
		]) {
			let html = "";
			try {
				html = await (await fetch(base + start)).text();
			} catch {
				continue;
			}
			const hrefs = [...html.matchAll(/href="(\/[^"#?]*)/g)]
				.map((m) => m[1])
				.filter(
					(h) =>
						!/\.(png|jpe?g|webp|avif|svg|ico|txt|xml|json|js|css|woff2?)$/i.test(
							h,
						),
				);
			for (const h of new Set(hrefs)) {
				if (seen.has(h)) continue;
				seen.set(h, start);
				try {
					const res = await fetch(base + h, { redirect: "follow" });
					if (res.status >= 400)
						bad.push({ from: start, to: h, status: res.status });
				} catch (e) {
					bad.push({ from: start, to: h, err: e.message.slice(0, 40) });
				}
			}
		}
		report.links = { checked: seen.size, bad };
		// 站点级文件
		for (const f of ["/robots.txt", "/sitemap.xml", "/rss.xml"]) {
			try {
				const r = await fetch(base + f);
				report.links[f] = r.status;
			} catch {
				report.links[f] = "ERR";
			}
		}
	}

	await mobileChecks();
	await tapChecks();
	await a11yChecks();
	await seoChecks();
	await linkChecks();

	writeFileSync(OUT, JSON.stringify(report, null, 1));
	const n = (k) => (Array.isArray(report[k]) ? report[k].length : 0);
	console.log(
		`touch=${n("touch")} overlap=${n("overlap")} overflow=${n("overflow")} a11y=${n("a11y")} seo=${n("seo")} tap=${report.tap.filter((t) => t.ok).length}/${report.tap.length} links=${report.links.checked}/bad=${report.links.bad?.length} harness=${n("harness")}`,
	);
	console.log(`→ ${OUT}`);
	return true;
}

// ===== admin-audit：/admin 专项 =====
const ADMIN_DEFAULT_BASE = "http://localhost:9023";
const ADMIN_OUT = "/tmp/admin-audit.json";
const ADMIN_PAGES = [
	["/admin/", "仪表盘"],
	["/admin/posts/", "文章列表"],
	["/admin/posts/new/", "新建文章"],
	["/admin/gallery/", "相册"],
	["/admin/links/", "友链"],
	["/admin/notice/", "公告"],
	["/admin/dynamics/", "动态"],
	["/admin/settings/", "设置"],
];
const ADMIN_VIEWPORTS = [
	{ tag: "desktop", width: 1440, height: 900, touch: false },
	{ tag: "tablet", width: 834, height: 1112, touch: true },
	{ tag: "mobile", width: 375, height: 667, touch: true },
];
const ADMIN_PROBE = `(() => {
	const effPE = (el) => { let c = el; while (c && c !== document.body) { if (getComputedStyle(c).pointerEvents === "none") return "none"; c = c.parentElement; } return "auto"; };
	const isInteractive = (el) => { const t = el.tagName; if (t === "A" || t === "BUTTON" || t === "INPUT" || t === "SELECT" || t === "TEXTAREA" || t === "SUMMARY") return true; const r = el.getAttribute("role"); return !!(r && /button|link|menuitem|tab|checkbox|switch/.test(r)); };
	const hidden = (el) => !!el.closest("[inert]") || (el.checkVisibility && !el.checkVisibility());
	return { effPE, isInteractive, hidden };
})()`;

async function adminSettingsSuite(base) {
	const { browser, page } = await launchBrowser({ width: 1440, height: 900 });
	let failed = false;
	try {
		await login(page, base);
		await page.goto(base + "/admin/settings/", {
			waitUntil: "load",
			timeout: 45000,
		});
		await page.waitForTimeout(3000);
		// 设置页顶部直接渲染分类按钮（.catbar/.catbtn），无侧栏子菜单
		await page.waitForSelector(".catbar .catbtn", { timeout: 15000 });
		const catLoc = page.locator(".catbar .catbtn");
		const catCount = await catLoc.count();
		const cats = await catLoc.allTextContents();
		console.log("分类标签:", JSON.stringify(cats));
		if (catCount === 0) throw new Error("设置分类为空（.catbar .catbtn 数量为 0）");
		const groups = {};
		let groupTotal = 0;
		for (let ci = 0; ci < catCount; ci++) {
			const cat = page.locator(".catbar .catbtn").nth(ci);
			if (!(await cat.count())) continue;
			await cat.click();
			await page.waitForTimeout(800);
			const cards = await page.locator(".card").count();
			const items = await page.locator(".card .gkey").allTextContents();
			groupTotal += cards;
			groups[cats[ci]] = items;
			console.log(`【${cats[ci]}】组别(${items.length}):`, items.join(" | "));
		}
		if (groupTotal === 0) throw new Error("设置分组为空（.card 数量为 0）");
		writeFileSync(
			ADMIN_OUT,
			JSON.stringify({ suite: "settings", cats, groups }, null, 1),
		);
		console.log(`→ ${ADMIN_OUT}`);
	} catch (e) {
		console.error("settings suite 失败:", e.message.slice(0, 70));
		failed = true;
	} finally {
		await browser.close();
	}
	return !failed;
}

export async function adminAudit(base, settingsOnly) {
	if (settingsOnly) return adminSettingsSuite(base);
	const rep = {
		overflow: [],
		touch: [],
		a11y: [],
		console: [],
		ia: {},
		layout: {},
		focus: [],
	};

	for (const vp of ADMIN_VIEWPORTS) {
		const { browser, page, errors } = await launchBrowser(
			{ width: vp.width, height: vp.height },
			{ hasTouch: vp.touch, isMobile: vp.touch && vp.width < 800 },
		);
		try {
			await login(page, base);
		} catch (e) {
			rep.console.push({
				vp: vp.tag,
				err: "登录失败 " + e.message.slice(0, 60),
			});
			await browser.close();
			continue;
		}
		for (const [route, name] of ADMIN_PAGES) {
			const before = errors.length;
			try {
				await page.goto(base + route, { waitUntil: "load", timeout: 45000 });
				await page.waitForTimeout(1600);
				const r = await page.evaluate((probeSrc) => {
					const { effPE, isInteractive, hidden } = eval(probeSrc);
					const out = {
						docW: document.documentElement.scrollWidth,
						winW: window.innerWidth,
						offenders: [],
						small: [],
						unnamed: [],
						noLabel: [],
						headings: [],
						contrast: [],
					};
					out.offenders = [...document.querySelectorAll("*")]
						.filter(
							(el) => el.getBoundingClientRect().right > window.innerWidth + 2,
						)
						.slice(0, 5)
						.map((el) => el.tagName + "." + String(el.className).slice(0, 26));
					for (const el of document.querySelectorAll("*")) {
						if (!isInteractive(el)) continue;
						if (effPE(el) === "none" || hidden(el)) continue;
						const r2 = el.getBoundingClientRect();
						const cs = getComputedStyle(el);
						if (
							r2.width === 0 ||
							r2.height === 0 ||
							r2.bottom < 0 ||
							r2.top > window.innerHeight
						)
							continue;
						const inlineTextLink =
							el.tagName === "A" &&
							cs.display.startsWith("inline") &&
							!el.querySelector("img,svg");
						if (!inlineTextLink && (r2.width < 44 || r2.height < 44))
							out.small.push({
								sel:
									el.tagName +
									(el.id ? "#" + el.id : "") +
									"." +
									String(el.className).slice(0, 30),
								w: Math.round(r2.width),
								h: Math.round(r2.height),
								t: (el.textContent || "").trim().slice(0, 12),
							});
						const nm =
							(
								el.getAttribute("aria-label") ||
								el.getAttribute("title") ||
								el.textContent ||
								""
							).trim() ||
							el.querySelector("img[alt]")?.getAttribute("alt") ||
							"";
						if (!nm)
							out.unnamed.push(
								el.tagName +
									(el.id ? "#" + el.id : "") +
									"." +
									String(el.className).slice(0, 28),
							);
					}
					for (const inp of document.querySelectorAll(
						"input:not([type=hidden]), select, textarea",
					)) {
						if (hidden(inp)) continue;
						const id = inp.getAttribute("id");
						const ok =
							(id && document.querySelector('label[for="' + id + '"]')) ||
							inp.closest("label") ||
							inp.getAttribute("aria-label") ||
							inp.getAttribute("aria-labelledby") ||
							inp.getAttribute("placeholder") ||
							inp.getAttribute("title");
						if (!ok)
							out.noLabel.push(
								inp.tagName +
									(id ? "#" + id : "") +
									"." +
									String(inp.className).slice(0, 24),
							);
					}
					out.headings = [...document.querySelectorAll("h1,h2,h3,h4")]
						.map(
							(h) =>
								h.tagName + ":" + (h.textContent || "").trim().slice(0, 14),
						)
						.slice(0, 12);
					// 对比度（canvas 解析任意色彩空间）
					const cv = document.createElement("canvas").getContext("2d");
					const toRgb = (c) => {
						try {
							cv.fillStyle = "#000";
							cv.fillStyle = c;
							const s = cv.fillStyle;
							if (s.startsWith("#")) {
								const n = Number.parseInt(s.slice(1), 16);
								return [(n >> 16) & 255, (n >> 8) & 255, n & 255, 1];
							}
							const m = s.match(/[\d.]+/g).map(Number);
							return [m[0], m[1], m[2], m.length > 3 ? m[3] : 1];
						} catch {
							return null;
						}
					};
					const lum = (rgb) => {
						const [r3, g3, b3] = rgb.slice(0, 3).map((v) => {
							v /= 255;
							return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
						});
						return 0.2126 * r3 + 0.7152 * g3 + 0.0722 * b3;
					};
					const findBg = (el) => {
						let c = el;
						while (c) {
							const col = toRgb(getComputedStyle(c).backgroundColor);
							if (col && col[3] > 0.5) return col;
							c = c.parentElement;
						}
						return [255, 255, 255, 1];
					};
					for (const el of [
						...document.querySelectorAll(
							"label, p, span, td, th, a, button, h1, h2, h3, li",
						),
					].slice(0, 600)) {
						const txt = (el.textContent || "").trim();
						if (txt.length < 4 || txt.length > 70) continue;
						if (
							el.closest("[inert]") ||
							(el.checkVisibility && !el.checkVisibility())
						)
							continue;
						if (el.children.length > 0) continue;
						const cs = getComputedStyle(el);
						const fg = toRgb(cs.color);
						const bg = findBg(el);
						if (!fg || fg[3] < 0.5) continue;
						const L1 = lum(fg),
							L2 = lum(bg);
						const ratio = (Math.max(L1, L2) + 0.05) / (Math.min(L1, L2) + 0.05);
						const size = Number.parseFloat(cs.fontSize) || 16,
							bold = Number(cs.fontWeight) >= 700;
						const need = size >= 24 || (size >= 18.66 && bold) ? 3 : 4.5;
						if (ratio < need)
							out.contrast.push({
								t: txt.slice(0, 14),
								r: Number(ratio.toFixed(2)),
								need,
								size: Math.round(size),
							});
						if (out.contrast.length > 6) break;
					}
					return out;
				}, ADMIN_PROBE);
				if (r.docW > r.winW + 2)
					rep.overflow.push({
						vp: vp.tag,
						page: name,
						docW: r.docW,
						winW: r.winW,
						offenders: r.offenders,
					});
				if (r.small.length)
					rep.touch.push({
						vp: vp.tag,
						page: name,
						items: r.small.slice(0, 5),
					});
				if (r.unnamed.length || r.noLabel.length || r.contrast.length)
					rep.a11y.push({
						vp: vp.tag,
						page: name,
						unnamed: r.unnamed.slice(0, 4),
						noLabel: r.noLabel.slice(0, 4),
						contrast: r.contrast.slice(0, 4),
					});
				if (vp.tag === "desktop" && route === "/admin/")
					rep.layout = {
						...rep.layout,
						sidebarW: await page.evaluate(() => {
							const el = document.querySelector(
								"#admin-sidebar, .admin-sidebar, aside",
							);
							return el ? Math.round(el.getBoundingClientRect().width) : null;
						}),
						headings: r.headings,
					};
				const errs = errors
					.slice(before)
					.filter((e) => !/favicon|net::ERR|Failed to fetch/i.test(e));
				if (errs.length)
					rep.console.push({ vp: vp.tag, page: name, errs: errs.slice(0, 2) });
			} catch (e) {
				rep.console.push({
					vp: vp.tag,
					page: name,
					err: e.message.slice(0, 70),
				});
			}
		}
		// 键盘可达性：Tab 前 12 个焦点是否可见
		try {
			await page.goto(base + "/admin/settings/", {
				waitUntil: "load",
				timeout: 45000,
			});
			await page.waitForTimeout(1200);
			const tabs = [];
			for (let i = 0; i < 12; i++) {
				await page.keyboard.press("Tab");
				const info = await page.evaluate(() => {
					const el = document.activeElement;
					if (!el) return null;
					const cs = getComputedStyle(el);
					return {
						tag: el.tagName,
						outline: cs.outlineStyle !== "none" && cs.outlineWidth !== "0px",
						shadow: cs.boxShadow !== "none",
						visible: el.checkVisibility ? el.checkVisibility() : true,
					};
				});
				if (info) tabs.push(info);
			}
			rep.focus.push({
				vp: vp.tag,
				noVisibleFocus: tabs.filter((t) => !t.outline && !t.shadow).length,
				total: tabs.length,
			});
		} catch {}
		await browser.close();
	}
	// IA：导航分组与条目
	const { browser, page } = await launchBrowser({ width: 1440, height: 900 });
	try {
		await login(page, base);
		await page.goto(base + "/admin/", { waitUntil: "load", timeout: 45000 });
		await page.waitForTimeout(1500);
		rep.ia = await page.evaluate(() => ({
			groups: [
				...document.querySelectorAll(
					"aside h2, aside .nav-group-title, aside [class*=group]",
				),
			]
				.map((e) => (e.textContent || "").trim().slice(0, 12))
				.filter(Boolean)
				.slice(0, 10),
			items: [...document.querySelectorAll("aside a[href^='/admin']")].map(
				(a) => ({
					label: (a.textContent || "").trim().slice(0, 12),
					href: a.getAttribute("href"),
				}),
			),
			hasSearch: !!document.querySelector(
				"aside input[type=search], aside input[type=text]",
			),
			hasBreadcrumb: !!document.querySelector(
				"[class*=breadcrumb], nav[aria-label*=breadcrumb]",
			),
		}));
	} catch {}
	await browser.close();
	writeFileSync(ADMIN_OUT, JSON.stringify(rep, null, 1));
	const n = (k) => rep[k].length;
	console.log(
		`overflow=${n("overflow")} touch=${n("touch")} a11y=${n("a11y")} console=${n("console")} focus=${JSON.stringify(rep.focus)}`,
	);
	console.log(
		`IA: 分组 ${rep.ia.groups?.length} / 条目 ${rep.ia.items?.length} / 搜索框 ${rep.ia.hasSearch} / 面包屑 ${rep.ia.hasBreadcrumb}`,
	);
	console.log(`→ ${ADMIN_OUT}`);
	return true;
}

// ===== full-audit：全功能项 =====
const FULL_DEFAULT_BASE = "http://localhost:8941";

export async function fullAudit(base) {
	const rows = [];
	const R = (name, ok, extra = "", info = false) =>
		rows.push({ name, ok, extra, info });
	const API = (p, init) =>
		fetch(base + p, init).then(async (r) => ({
			status: r.status,
			ct: r.headers.get("content-type") || "",
			body: (await r.text().catch(() => "")).slice(0, 120),
		}));

	// ---------- 1) 页面 ----------
	async function pages() {
		let slug = "firedre";
		try {
			const j = await (await fetch(base + "/api/allPostMeta.json")).json();
			const arr = Array.isArray(j) ? j : j.posts || [];
			if (arr[0]?.slug) slug = String(arr[0].slug).split("/").pop();
		} catch {}
		const list = [
			["/", "#navbar", "首页"],
			["/page/2/", "#navbar", "首页分页"],
			["/about/", "#navbar", "关于"],
			["/archive/", "#navbar", "归档"],
			["/categories/", "#navbar", "分类"],
			["/tags/", "#navbar", "标签"],
			["/series/", "#navbar", "系列"],
			["/friends/", "#navbar", "友链"],
			["/sponsor/", "#navbar", "赞助"],
			["/guestbook/", "#navbar", "留言板"],
			["/gallery/", "#navbar", "相册"],
			["/dynamic/", "#navbar", "动态"],
			["/bangumi/", "#navbar", "番剧"],
			["/myanimelist/", "#navbar", "MAL"],
			["/vndb/", "#navbar", "VNDB"],
			["/bilibili/", "#navbar", "B站"],
			["/booknav/", "#navbar", "书签导航"],
			["/search/", "#navbar", "搜索页"],
			[`/posts/${slug}/`, ".custom-md", `文章页(${slug})`],
			["/rss/", "#navbar", "RSS 页"],
		];
		const { browser, page } = await launchBrowser({ width: 1440, height: 900 });
		for (const [p, sel, name] of list) {
			const mine = [];
			const onConsole = (m) => {
				if (m.type() === "error") mine.push(m.text());
			};
			const onErr = (e) => mine.push(String(e));
			page.on("console", onConsole);
			page.on("pageerror", onErr);
			try {
				const resp = await page.goto(base + p, {
					waitUntil: "domcontentloaded",
					timeout: 45000,
				});
				await page.waitForTimeout(900);
				const found = await page.evaluate(
					(s) => !!document.querySelector(s),
					sel,
				);
				const errs = mine.filter(
					(e) => !/favicon|i-meto|Failed to fetch|net::ERR|ERR_/i.test(e),
				);
				const gated =
					/bangumi|myanimelist|vndb|bilibili/.test(p) && resp?.status() === 404;
				const okStatus = resp?.status() === 200 || gated;
				R(
					`页面 ${name} ${p}`,
					okStatus && found && (errs.length === 0 || gated),
					gated
						? `status=404 设置禁用→/404/（预期，控制台 404 属重定向目标） 关键元素=${found ? "有" : "无"}`
						: `status=${resp?.status()}${gated && resp?.status() === 404 ? "(设置禁用→/404/ 预期)" : ""} 关键元素=${found ? "有" : "无"} 错误=${errs.length}${errs.length ? " " + errs[0].slice(0, 70) : ""}`,
				);
			} catch (e) {
				R(`页面 ${name} ${p}`, false, "异常 " + e.message.slice(0, 60));
			}
			page.off("console", onConsole);
			page.off("pageerror", onErr);
		}
		// 未知路径：实测为 catch-all 软 404（200/302），断言「不出现 5xx」并记录实际行为
		for (const p of ["/__nope__/", "/posts/__nope__/"]) {
			const r = await API(p);
			R(
				`页面 未知路径 ${p}（应无 5xx）`,
				r.status < 500,
				`实际 status=${r.status}（既有软 404 行为，仅记录）`,
				true,
			);
		}
		await browser.close();
	}

	// ---------- 2) API ----------
	async function apis() {
		const pos = [
			["/api/settings/client", "设置-客户端"],
			["/api/allPostMeta.json", "全部文章元数据"],
			["/api/dynamic.json", "动态"],
			["/api/gallery", "相册列表"],
			["/api/friends", "友链"],
			["/api/site-links", "站点链接"],
			["/api/notice", "公告"],
			["/api/about", "关于（无数据时 404）"],
			["/rss.xml", "RSS"],
			["/sitemap.xml", "Sitemap"],
			["/robots.txt", "robots"],
		];
		for (const [p, name] of pos) {
			const r = await API(p);
			const ok =
				p === "/api/about"
					? r.status === 200 || r.status === 404
					: r.status === 200;
			R(`API ${name}`, ok, `status=${r.status} ct=${r.ct.split(";")[0]}`);
		}
		const cp = await API(
			"/api/cover-proxy/?u=https%3A%2F%2Ft.alcy.cc%2Fycy&w=828&f=webp",
		);
		R(
			"API 封面代理（正向）",
			cp.status === 200 && cp.ct.startsWith("image/"),
			`status=${cp.status} ct=${cp.ct.split(";")[0]}`,
		);
		const neg = [
			["/api/cover-proxy/", {}, 400, "缺 u 参数"],
			[
				"/api/cover-proxy/?u=http%3A%2F%2Ft.alcy.cc%2Fx",
				{},
				400,
				"非 https 外链",
			],
			["/api/cover-proxy/?u=%2Fassets%2Fx.avif", {}, 400, "同站路径"],
			[
				"/api/cover-proxy/?u=https%3A%2F%2Ft.alcy.cc%2Fycy",
				{ method: "POST" },
				404,
				"POST（方法不允许→404）",
			],
			["/api/about", { method: "PUT", body: "x" }, 401, "PUT 无鉴权"],
			["/api/settings", { method: "PUT", body: "{}" }, 401, "设置 PUT 无鉴权"],
			["/api/posts/x", { method: "DELETE" }, 401, "删除无鉴权"],
			[
				"/api/gallery/x",
				{ method: "PUT", body: "x" },
				401,
				"相册写入无鉴权（401）",
			],
			["/api/friends/x", { method: "DELETE" }, 401, "友链删除无鉴权"],
			["/api/notice", { method: "PUT", body: "x" }, 401, "公告 PUT 无鉴权"],
		];
		for (const [p, init, want, name] of neg) {
			const r = await API(p, init);
			R(
				`API 负向 ${name}`,
				r.status === want,
				`status=${r.status}（期望 ${want}）`,
			);
		}
	}

	// ---------- 3) 交互 ----------
	async function interactions() {
		const { browser, page, errors } = await launchBrowser({
			width: 1440,
			height: 900,
		});
		const hydration = [];
		page.on("console", (m) => {
			if (/hydrat|lightMode|searchNoResults|__FIREDRE_I18N/i.test(m.text()))
				hydration.push(m.text().slice(0, 100));
		});
		const A = (n, ok, ex = "", info = false) => R(`交互 ${n}`, ok, ex, info);
		try {
			await page.goto(base + "/", { waitUntil: "load", timeout: 60000 });
			await page.waitForTimeout(2500);
			// i18n 词典 + 水合
			const dict = await page.evaluate(() => ({
				has: !!window.__FIREDRE_I18N__,
				keys: window.__FIREDRE_I18N__
					? Object.keys(window.__FIREDRE_I18N__).length
					: 0,
			}));
			A("i18n 词典注入", dict.has && dict.keys > 200, JSON.stringify(dict));
			A(
				"Svelte 岛水合无报错",
				hydration.length === 0,
				hydration.slice(0, 1).join(""),
			);
			// 主题切换（真实 id: #scheme-switch + #theme-mode-panel）
			const before = await page.evaluate(() =>
				document.documentElement.classList.contains("dark"),
			);
			const toggled = await page.evaluate(async () => {
				document.querySelector("#scheme-switch")?.click();
				await new Promise((r) => setTimeout(r, 700));
				const panel = document.querySelector("#theme-mode-panel");
				const items = panel
					? [...panel.querySelectorAll("button, [role=menuitem], li")]
					: [];
				const target = items.find((x) =>
					/dark|深色|暗/i.test(x.textContent || ""),
				);
				target?.click();
				await new Promise((r) => setTimeout(r, 700));
				return { panelOpen: !!panel, items: items.length, clicked: !!target };
			});
			const after = await page.evaluate(() =>
				document.documentElement.classList.contains("dark"),
			);
			await page.reload({ waitUntil: "load" });
			await page.waitForTimeout(900);
			const persisted = await page.evaluate(() =>
				document.documentElement.classList.contains("dark"),
			);
			A(
				"主题切换生效并持久化",
				before !== after && persisted === after,
				`${JSON.stringify(toggled)} dark ${before}→${after}, 刷新后=${persisted}`,
			);
			// swup
			const navOk = await page.evaluate(async () => {
				const a = [...document.querySelectorAll('a[href^="/"]')].find((x) =>
					(x.getAttribute("href") || "").startsWith("/about"),
				);
				if (!a) return false;
				a.click();
				await new Promise((r) => setTimeout(r, 2200));
				return (
					location.pathname.includes("about") &&
					!!document.querySelector("#navbar")
				);
			});
			A("swup 软导航", navOk);
			// 文章页 TOC
			await page.goto(base + "/posts/firedre/", {
				waitUntil: "load",
				timeout: 60000,
			});
			await page.waitForTimeout(1200);
			const toc = await page.evaluate(async () => {
				const a = document.querySelector(
					"#toc a[href^='#'], .toc-content a[href^='#'], a.toc-link",
				);
				if (!a) return { has: false };
				a.click();
				await new Promise((r) => setTimeout(r, 400));
				return { has: true, hash: location.hash };
			});
			A("文章页 TOC 锚点", toc.has && toc.hash.length > 1, JSON.stringify(toc));
			// 音乐播放器
			const music = await page.evaluate(async () => {
				document.getElementById("music-player-switch")?.click();
				await new Promise((r) => setTimeout(r, 6000));
				const st = window.__fireflyMusic?.getState?.();
				return { init: !!st?.initialized, tracks: st?.playlist?.length ?? 0 };
			});
			A("音乐播放器按需初始化", music.init, JSON.stringify(music));
			// 回到顶部按钮存在性（不改行为，仅记录）
			const btt = await page.evaluate(
				() => !!document.getElementById("back-to-top-btn"),
			);
			A("回到顶部控件存在", btt, "");
		} catch (e) {
			A("桌面交互无异常", false, e.message.slice(0, 90));
		}
		// 移动端
		try {
			const m = await launchBrowser({ width: 390, height: 844 });
			const p2 = m.page;
			await p2.goto(base + "/", { waitUntil: "load", timeout: 60000 });
			await p2.waitForTimeout(2000);
			const drawer = await p2.evaluate(async () => {
				const btn = document.querySelector("#nav-menu-switch");
				btn?.click();
				await new Promise((r) => setTimeout(r, 900));
				const panel = document.querySelector("#nav-menu-panel");
				const rect = panel?.getBoundingClientRect();
				return {
					has: !!btn,
					open:
						!!panel &&
						rect.width > 0 &&
						getComputedStyle(panel).display !== "none",
				};
			});
			A("移动端抽屉可开", drawer.has && drawer.open, JSON.stringify(drawer));
			// 移动端：无横向溢出（布局规整的硬指标）
			const overflow = await p2.evaluate(() => ({
				docW: document.documentElement.scrollWidth,
				winW: window.innerWidth,
				offenders: [...document.querySelectorAll("*")]
					.filter(
						(el) => el.getBoundingClientRect().right > window.innerWidth + 2,
					)
					.slice(0, 3)
					.map((el) => `${el.tagName}.${String(el.className).slice(0, 28)}`),
			}));
			A(
				"移动端无横向溢出",
				overflow.docW <= overflow.winW + 2,
				JSON.stringify(overflow),
			);
			// 移动端：关键控件可见（触控热区 ≥44px 由既有修复保证）
			const ctrls = await p2.evaluate(() => {
				const ids = [
					"#nav-menu-switch",
					"#scheme-switch",
					"#music-player-switch",
					"#display-settings-switch",
				];
				return ids.map((id) => {
					const el = document.querySelector(id);
					const r = el?.getBoundingClientRect();
					return {
						id,
						w: Math.round(r?.width || 0),
						h: Math.round(r?.height || 0),
					};
				});
			});
			A(
				"移动端关键控件热区 ≥44px",
				ctrls.every((c) => c.w >= 44 && c.h >= 44),
				JSON.stringify(ctrls),
			);
			// 移动端壁纸优先级（现状基线，见 dev-log 备案）：
			//  - 至少一张可见图为 eager + fetchpriority=high（首屏进度优先）
			//  - 被 CSS 隐藏的另一断点图为 lazy（避免跨断点白费下载）
			//  - 已知不一致：banner-image-slot 分支（非轮播）与轮播首图并存时优先级策略不同，属既有状态，暂不改动
			const mw = await p2.evaluate(() => {
				const imgs = [...document.querySelectorAll("#wallpaper-wrapper img")];
				const vis = imgs.filter((i) => i.getBoundingClientRect().width > 0);
				const hidden = imgs.filter(
					(i) => i.getBoundingClientRect().width === 0,
				);
				return {
					visCount: vis.length,
					visEagerCount: vis.filter(
						(i) =>
							i.getAttribute("loading") === "eager" &&
							i.getAttribute("fetchpriority") === "high",
					).length,
					visLazyCount: vis.filter((i) => i.getAttribute("loading") === "lazy")
						.length,
					hiddenLazy: hidden.every((i) => i.getAttribute("loading") === "lazy"),
					visUrl: decodeURIComponent(vis[0]?.currentSrc || "").slice(-46),
				};
			});
			A(
				"移动端壁纸优先级（≥1 张可见 eager+high；隐藏图 lazy）",
				mw.visCount > 0 && mw.visEagerCount >= 1 && mw.hiddenLazy,
				JSON.stringify(mw) +
					(mw.visLazyCount > 0
						? " ｜ 备案：另有 " +
							mw.visLazyCount +
							" 张可见图为 lazy（既有策略不一致）"
						: ""),
			);
			// 移动端：文章页正文与 TOC
			await p2.goto(base + "/posts/firedre/", {
				waitUntil: "load",
				timeout: 60000,
			});
			await p2.waitForTimeout(1200);
			const art = await p2.evaluate(() => ({
				body: !!document.querySelector(".custom-md"),
				cover: !!document.querySelector("#post-cover"),
			}));
			A("移动端文章页渲染", art.body, JSON.stringify(art));
			await m.browser.close();
		} catch (e) {
			A("移动端交互", false, e.message.slice(0, 80));
		}
		const fat = errors.filter(
			(e) => !/i-meto|Failed to fetch|net::ERR|ERR_|favicon/i.test(e),
		);
		A(
			"交互无致命控制台错误",
			fat.length === 0,
			fat
				.slice(0, 1)
				.map((x) => x.slice(0, 90))
				.join(""),
		);
		await browser.close();
	}

	// ---------- 4) 后台 ----------
	async function admin() {
		const { browser, page, errors } = await launchBrowser({
			width: 1440,
			height: 900,
		});
		try {
			await login(page, base);
			for (const [r, title, sel] of [
				["/admin/", "仪表盘", ".ui-page"],
				["/admin/posts", "文章管理", ".ui-head"],
				["/admin/posts/new/", "新建文章", ".pe-title"],
				["/admin/settings", "站点设置", ".catbar"],
				["/admin/gallery", "相册管理", ".ui-page"],
				["/admin/links", "友链管理", ".ui-page"],
				["/admin/dynamics", "动态管理", ".ui-page"],
			]) {
				const before = errors.length;
				const resp = await page
					.goto(base + r, { waitUntil: "domcontentloaded", timeout: 45000 })
					.catch(() => null);
				const has = await page
					.waitForSelector(sel, { timeout: 15000 })
					.then(() => true)
					.catch(() => false);
				await page.waitForTimeout(900);
				const meta = await page.evaluate(() => ({
					docTitle: document.title,
					crumb: document.querySelector(".crumb-page")?.textContent?.trim() || "",
				}));
				const errs = errors
					.slice(before)
					.filter((e) => !/i-meto|Failed to fetch|net::ERR|favicon/i.test(e));
				R(
					`后台 ${r}`,
					(resp?.status() ?? 0) < 400 &&
						has &&
						meta.docTitle.includes(title) &&
						meta.crumb === title &&
						errs.length === 0,
					`status=${resp?.status()} 标题=${meta.docTitle} 选择器=${sel}(${has}) 错误=${errs.length}`,
				);
			}
		} catch (e) {
			R("后台流程", false, e.message.slice(0, 90));
		}
		await browser.close();
	}

	await pages();
	await apis();
	await interactions();
	await admin();

	const pass = rows.filter((r) => r.ok).length;
	const fails = rows.filter((r) => !r.ok);
	console.log("\n=== 全功能项审计 ===");
	for (const r of rows)
		console.log(
			`${r.ok ? "PASS" : r.info ? "INFO" : "FAIL"}  ${r.name}${r.extra ? "  → " + r.extra : ""}`,
		);
	console.log(
		`\n通过 ${pass}/${rows.length}；失败 ${fails.filter((f) => !f.info).length}`,
	);
	if (fails.length) {
		console.log("\n非通过项:");
		fails.forEach((f) => console.log(`  - ${f.name} | ${f.extra}`));
	}
	return fails.filter((f) => !f.info).length === 0;
}

// ===== live-audit：全站只读采样 =====
const LIVE_PORT = 4395;
const LIVE_PAGES = [
	["/", "首页"],
	["/posts/firedre/", "文章页"],
	["/archive/", "归档"],
	["/tags/", "标签"],
	["/categories/", "分类"],
	["/series/", "系列"],
	["/search/", "搜索"],
	["/friends/", "友链"],
	["/guestbook/", "留言板"],
	["/about/", "关于"],
	["/sponsor/", "打赏"],
	["/booknav/", "书签导航"],
	["/gallery/", "相册"],
	["/dynamic/", "动态"],
	["/404/", "404页"],
];
const LIVE_APIS = [
	["/api/allPostMeta.json", "文章元数据API"],
	["/api/posts/", "文章列表API"],
	["/rss.xml", "RSS"],
	["/sitemap.xml", "站点地图"],
	["/robots.txt", "robots"],
	["/api/dynamic.json", "动态API"],
	["/api/settings/client/", "客户端设置API"],
];

export async function liveAudit(baseArg) {
	const server = baseArg ? null : await startPreview(LIVE_PORT);
	const base = baseArg || server.base;

	try {
		const { browser, page } = await launchBrowser({
			width: 1440,
			height: 900,
		});
		const consoleErrors = [];

		page.on("console", (m) => {
			if (m.type() === "error")
				consoleErrors.push(`[${page.url()}] ${m.text().slice(0, 140)}`);
		});
		page.on("pageerror", (e) =>
			consoleErrors.push(
				`[${page.url()}] pageerror: ${String(e).slice(0, 140)}`,
			),
		);

		// 1. 页面状态 + 关键元素（404 页正确返回 404 状态）
		for (const [path, name] of LIVE_PAGES) {
			const resp = await page.goto(base + path, {
				waitUntil: "load",
				timeout: 40000,
			});
			const status = resp?.status() ?? 0;
			const bodyLen = (await page.content()).length;
			const okStatus = path === "/404/" ? status === 404 : status === 200;
			check(
				`${name} ${path} 状态${path === "/404/" ? "404" : "200"}`,
				okStatus,
				`status=${status} html=${bodyLen}B`,
			);
			check(`${name} 有主内容`, bodyLen > 2000, `${bodyLen}B`);
		}

		// 2. 首页关键元素（banner/导航/侧栏/进度条）
		await page.goto(base + "/", { waitUntil: "load" });
		for (const [sel, label] of [
			["#main-grid", "三列栅格"],
			["#navbar", "导航栏"],
			["#left-sidebar-wrapper", "左栏"],
			["#right-sidebar-static", "右栏"],
			["#mobile-bottom-sidebar", "移动端侧栏容器"],
			["#swup-container", "swup容器"],
			[".site-footer", "页脚"],
		]) {
			const n = await page.locator(sel).count();
			check(`首页有 ${label}`, n > 0, `${sel}×${n}`);
		}

		// 3. 关键交互：swup 软导航（点击导航链接不整页刷新）
		await page.goto(base + "/", { waitUntil: "load" });
		await page.waitForTimeout(1200);
		const navHref = await page
			.locator('#navbar a[href*="/archive/"]')
			.first()
			.getAttribute("href")
			.catch(() => null);
		if (navHref) {
			await page.evaluate((h) => {
				document.querySelector(`#navbar a[href="${h}"]`)?.click();
			}, navHref);
			await page.waitForTimeout(1800);
			const url = page.url();
			check("swup 软导航到归档", url.includes("/archive/"), `url=${url}`);
		} else {
			check("swup 软导航到归档", false, "未找到归档导航链接");
		}

		// 4. 文章页：正文渲染 + TOC + 上一/下一篇
		await page.goto(base + "/posts/firedre/", { waitUntil: "load" });
		await page.waitForTimeout(1500);
		check(
			"文章页正文渲染",
			(await page.locator(".markdown-content").first().count()) > 0,
		);
		const tocItems = await page
			.locator("#toc-container a, .toc-item, #sidebar-toc a")
			.count();
		check("文章页 TOC 存在", tocItems > 0, `toc链接×${tocItems}`);
		check(
			"文章页有上一篇/下一篇",
			(await page.locator('a[href*="/posts/"], .post-navigation a').count()) >
				0,
		);

		// 5. 一言 widget（客户端 fetch）
		await page.goto(base + "/", { waitUntil: "load" });
		await page.waitForTimeout(2500);
		const hitokotoText = await page
			.locator("[data-hitokoto-text]")
			.first()
			.textContent()
			.catch(() => "");
		check(
			"一言卡片加载文案",
			!!hitokotoText && hitokotoText !== "加载中...",
			`text="${hitokotoText?.slice(0, 40)}"`,
		);

		// 6. API 状态
		for (const [path, name] of LIVE_APIS) {
			const resp = await page.request.get(base + path, { timeout: 20000 });
			check(
				`${name} ${path}`,
				resp.status() === 200,
				`status=${resp.status()}`,
			);
		}

		// 7. 后台登录页可达
		const adminResp = await page.request.get(base + "/admin/");
		check(
			"后台入口可达",
			adminResp.status() === 200,
			`status=${adminResp.status()}`,
		);

		// 8. 移动端视口：无横向溢出 + 移动端侧栏
		const mobile = await browser.newContext({
			viewport: { width: 390, height: 844 },
		});
		const mpage = await mobile.newPage();
		await mpage.goto(base + "/", { waitUntil: "load" });
		await mpage.waitForTimeout(1500);
		const hOverflow = await mpage.evaluate(
			() =>
				document.documentElement.scrollWidth >
				document.documentElement.clientWidth + 2,
		);
		check(
			"移动端无横向溢出",
			!hOverflow,
			`scrollW=${await mpage.evaluate(() => document.documentElement.scrollWidth)} clientW=${await mpage.evaluate(() => document.documentElement.clientWidth)}`,
		);
		const mobileSidebar = await mpage.locator("#mobile-bottom-sidebar").count();
		check("移动端侧栏容器存在", mobileSidebar > 0);
		await mobile.close();

		// 9. 控制台错误汇总（过滤外部资源/网络噪音）
		const realErrors = consoleErrors.filter(
			(e) =>
				!e.includes("favicon") &&
				!e.includes("net::ERR") &&
				!e.includes("Failed to load resource") &&
				!e.includes("404") &&
				!e.includes("bilibili") &&
				!e.includes("myanimelist") &&
				!e.includes("vndb") &&
				!e.includes("bangumi") &&
				!e.includes("hitokoto") &&
				!e.includes("twikoo") &&
				!e.includes("artalk") &&
				!e.includes("waline") &&
				!e.includes("giscus") &&
				!e.includes("disqus") &&
				!e.includes("meting") &&
				!e.includes("images") &&
				!e.includes("api."),
		);
		check(
			"无意外控制台错误",
			realErrors.length === 0,
			realErrors.slice(0, 5).join(" | "),
		);

		await browser.close();
	} finally {
		stopPreview(server?.proc);
	}
	return summary();
}

export async function run(argv = process.argv.slice(2)) {
	const flags = argv.filter((a) => a.startsWith("--"));
	const positional = argv.filter((a) => !a.startsWith("--"));
	const baseArg = positional[0] || null;
	const outArg = positional[1] || null;
	const settingsOnly = flags.includes("--suite=settings");
	const suites = settingsOnly
		? [
				[
					"admin-settings",
					() => adminAudit(baseArg || ADMIN_DEFAULT_BASE, true),
				],
			]
		: [
				["site-audit", () => siteAudit(baseArg || SITE_DEFAULT_BASE, outArg)],
				["admin-audit", () => adminAudit(baseArg || ADMIN_DEFAULT_BASE, false)],
				["full-audit", () => fullAudit(baseArg || FULL_DEFAULT_BASE)],
				["live-audit", () => liveAudit(baseArg)],
			];
	return runSuites("audit", suites);
}

if (isMainModule(import.meta.url)) {
	const ok = await run();
	process.exit(ok ? 0 : 1);
}
