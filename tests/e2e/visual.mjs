#!/usr/bin/env node
// 视觉套件（合并 visual / style-snapshot / contrast-pixel）：
// 首屏几何 + 全页像素哈希、计算样式指纹、截图像素级 WCAG 对比度采样。
// 用法: node tests/e2e/visual.mjs [base-url] [outJson] [--baseline]
//   - base-url 缺省时沿用各子套件原默认地址（visual 9001 / style 8945 / contrast 4321）
//   - --baseline：写入几何/像素/样式基线
//   - outJson：对比度报告输出路径（默认 /tmp/contrast-pixel.json）
// 基线数据文件位于 tests/e2e/，与脚本解耦于 cwd。
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
	check,
	isMainModule,
	launchBrowser,
	login,
	runSuites,
	summary,
} from "./lib.mjs";

// ===== visual：几何 + 像素哈希 =====
const GEO_FILE = fileURLToPath(
	new URL("./visual-baseline.json", import.meta.url),
);
const PIX_FILE = fileURLToPath(
	new URL("./visual-pixels.json", import.meta.url),
);
const VISUAL_DEFAULT_BASE = "http://localhost:9001";
const GRID = 24; // 像素哈希网格
const MAD_TOL = 6; // 平均绝对差容忍（0-255）

const VIEWPORTS = [
	{ label: "desktop", width: 1440, height: 900, touch: false },
	{ label: "tablet", width: 834, height: 1112, touch: true },
	{ label: "mobile", width: 375, height: 667, touch: true },
];
const TARGETS = [
	{
		route: "/",
		name: "首页",
		selectors: [
			"#navbar",
			"#main-grid",
			"#banner-images-container",
			".post-card-item",
			".site-footer",
			".navbar-logo",
			".profile-avatar-image",
		],
	},
	{
		route: "/posts/firedre/",
		name: "文章页",
		selectors: ["#navbar", ".custom-md", "#post-cover", ".site-footer", ".navbar-logo"],
	},
	{ route: "/about/", name: "关于页", selectors: ["#navbar", ".custom-md"] },
	{ route: "/friends/", name: "友链页", selectors: ["#navbar", "#main-grid"] },
];
const ADMIN_TARGETS = [
	// 覆盖侧栏与导航条目：避免侧栏几何变化无法被门禁捕获
	{
		route: "/admin/",
		name: "后台-首页",
		selectors: [".shell", ".ui-page", "aside", "a.nav-item"],
	},
	{
		route: "/admin/posts/",
		name: "后台-文章",
		selectors: [".ui-head", ".ui-page", "a.nav-item"],
	},
	{
		route: "/admin/settings/",
		name: "后台-设置",
		selectors: [".ui-page", ".fld", "a.nav-item"],
	},
];

// 像素哈希：把截图 dataURL 交回浏览器，用其自身解码器 + canvas 缩放到 GRID×GRID 取灰度（零依赖）
let pixelOk = true;
async function grayGrid(page, buf, masks = [], grid = GRID) {
	try {
		const b64 = buf.toString("base64");
		return await page.evaluate(
			async ({ b64, grid, masks }) => {
				const img = await new Promise((res, rej) => {
					const im = new Image();
					im.onload = () => res(im);
					im.onerror = rej;
					im.src = "data:image/png;base64," + b64;
				});
				const cv = document.createElement("canvas");
				cv.width = grid;
				cv.height = grid;
				const ctx = cv.getContext("2d");
				ctx.drawImage(img, 0, 0, grid, grid);
				const d = ctx.getImageData(0, 0, grid, grid).data;
				const out = [];
				for (let i = 0; i < d.length; i += 4)
					out.push(0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2]);
				// 掩码：随机远程图/壁纸/占位区域不参与比较（按 24×24 网格置 flags）
				const flags = new Array(grid * grid).fill(1);
				const vw = window.innerWidth,
					vh = window.innerHeight;
				for (const m of masks) {
					const x0 = Math.max(0, Math.floor((m[0] / vw) * grid)),
						x1 = Math.min(grid - 1, Math.ceil(((m[0] + m[2]) / vw) * grid));
					const y0 = Math.max(0, Math.floor((m[1] / vh) * grid)),
						y1 = Math.min(grid - 1, Math.ceil(((m[1] + m[3]) / vh) * grid));
					for (let y = y0; y <= y1; y++)
						for (let x = x0; x <= x1; x++) flags[y * grid + x] = 0;
				}
				return { g: out, flags };
			},
			{ b64, grid, masks },
		);
	} catch {
		pixelOk = false;
		return null;
	}
}

function mad(a, b) {
	if (!a || !b || !a.g || !b.g || a.g.length !== b.g.length) return 255;
	let s = 0,
		n = 0;
	for (let i = 0; i < a.g.length; i++) {
		if (!a.flags[i] || !b.flags[i]) continue; // 掩码格跳过
		s += Math.abs(a.g[i] - b.g[i]);
		n++;
	}
	return n ? s / n : 0;
}

async function collect(page, base, targets, label) {
	const geo = {},
		pix = {};
	for (const t of targets) {
		try {
			await page.goto(base + t.route, { waitUntil: "load", timeout: 45000 });
			// 等字体与图片真正就绪再采样：避免在懒加载/字体替换窗口内量到抖动值
			await page.evaluate(async () => {
				const deadline = 2500;
				const cap = (p) =>
					Promise.race([p, new Promise((r) => setTimeout(r, deadline))]);
				await cap(document.fonts.ready);
				const imgs = [...document.images].filter((i) => !i.complete);
				await cap(
					Promise.all(
						imgs.map(
							(i) =>
								new Promise((r) => {
									i.addEventListener("load", r, { once: true });
									i.addEventListener("error", r, { once: true });
								}),
						),
					),
				);
			});
			await page.waitForTimeout(1800);
			const rects = await page.evaluate((sels) => {
				const out = {};
				for (const s of sels) {
					const el = document.querySelector(s);
					if (!el) {
						out[s] = null;
						continue;
					}
					const r = el.getBoundingClientRect();
					out[s] = {
						rect: [
							Math.round(r.x),
							Math.round(r.y),
							Math.round(r.width),
							Math.round(r.height),
						],
						offscreen: r.top >= window.innerHeight,
					};
				}
				return out;
			}, t.selectors);
			geo[`${label}|${t.name}`] = rects;
			// 冻结动效（打字机/波浪/樱花/过渡）与启用 reduced-motion，保证像素可比
			await page.emulateMedia({ reducedMotion: "reduce" }).catch(() => {});
			await page
				.addStyleTag({
					content:
						"*,*::before,*::after{animation:none !important;transition:none !important;caret-color:transparent !important}",
				})
				.catch(() => {});
			await page.waitForTimeout(600);
			const shots = [];
			const scrollH = await page.evaluate(() =>
				Math.max(0, document.documentElement.scrollHeight - window.innerHeight),
			);
			for (const frac of [0, 0.5, 1]) {
				await page.evaluate(
					(y) => window.scrollTo(0, y),
					Math.round(scrollH * frac),
				);
				await page.waitForTimeout(1100);
				const masks = await page.evaluate(() =>
					[
						...document.querySelectorAll(
							'img[data-remote="true"], img[data-cover-img], #banner-images-container img, .lqip-placeholder, img.profile-avatar-image',
						),
					]
						.map((el) => {
							const r = el.getBoundingClientRect();
							return [r.x, r.y, r.width, r.height];
						})
						.filter((r) => r[2] > 0 && r[3] > 0),
				);
				const g = await grayGrid(page, await page.screenshot(), masks);
				if (g) shots.push(g);
			}
			if (shots.length) pix[`${label}|${t.name}`] = shots;
		} catch (e) {
			geo[`${label}|${t.name}`] = { error: e.message.slice(0, 70) };
		}
	}
	return { geo, pix };
}

export async function visualGate(base, baselineMode) {
	pixelOk = true;
	const geoAll = {},
		pixAll = {};
	for (const vp of VIEWPORTS) {
		const { browser, page } = await launchBrowser(
			{ width: vp.width, height: vp.height },
			{ hasTouch: vp.touch, isMobile: vp.touch && vp.width < 800 },
		);
		const { geo, pix } = await collect(page, base, TARGETS, vp.label);
		Object.assign(geoAll, geo);
		Object.assign(pixAll, pix);
		await browser.close();
	}
	// 后台（桌面）
	const adm = await launchBrowser({ width: 1440, height: 900 });
	try {
		await login(adm.page, base);
		const { geo, pix } = await collect(adm.page, base, ADMIN_TARGETS, "admin");
		Object.assign(geoAll, geo);
		Object.assign(pixAll, pix);
	} catch {}
	await adm.browser.close();

	const nullSels = [];
	for (const [key, rects] of Object.entries(geoAll)) {
		if (!rects || rects.error) {
			nullSels.push(`${key}: ${rects?.error || "采集失败"}`);
			continue;
		}
		for (const [sel, val] of Object.entries(rects))
			if (!val) nullSels.push(`${key} ${sel}`);
	}

	if (baselineMode) {
		if (nullSels.length) {
			for (const s of nullSels.slice(0, 10)) console.log("  ✗ 选择器未命中 " + s);
			check("视觉基线选择器全部命中", false, `${nullSels.length} 个选择器未命中`);
			return summary();
		}
		writeFileSync(GEO_FILE, JSON.stringify(geoAll, null, 1));
		if (pixelOk && Object.keys(pixAll).length)
			writeFileSync(PIX_FILE, JSON.stringify(pixAll));
		console.log(
			`基线已写入：${GEO_FILE}（几何 ${Object.keys(geoAll).length} 组） + ${PIX_FILE}（像素 ${Object.keys(pixAll).length} 组×3 帧）`,
		);
		check("视觉基线写入", true);
		return summary();
	}

	const geoBase = existsSync(GEO_FILE)
		? JSON.parse(readFileSync(GEO_FILE, "utf8"))
		: {};
	const pixBase = existsSync(PIX_FILE)
		? JSON.parse(readFileSync(PIX_FILE, "utf8"))
		: {};
	const diffs = [];
	let skipped = 0;
	for (const key of Object.keys(geoBase)) {
		const b = geoBase[key],
			n = geoAll[key];
		if (!n) {
			diffs.push(`${key}: 未采集到`);
			continue;
		}
		for (const sel of Object.keys(b)) {
			const bs = b[sel],
				ns = n[sel];
			if (ns == null) {
				diffs.push(`${key} ${sel}: 选择器未命中`);
				continue;
			}
			if (bs == null) {
				diffs.push(`${key} ${sel}: 基线选择器未命中`);
				continue;
			}
			if (bs.offscreen || ns.offscreen) {
				skipped++;
				continue;
			} // 离屏：交给像素哈希
			const ra = bs.rect,
				rb = ns.rect;
			// 位置/宽度容差 2px，高度容差 32px：容器高度受字体替换与图片加载影响，允许渲染级抖动
			const rectMoved =
				Math.abs(ra[0] - rb[0]) > 2 ||
				Math.abs(ra[1] - rb[1]) > 2 ||
				Math.abs(ra[2] - rb[2]) > 2 ||
				Math.abs((ra[3] ?? 0) - (rb[3] ?? 0)) > 32;
			if (rectMoved)
				diffs.push(
					`${key} ${sel}: rect ${JSON.stringify(bs.rect)} → ${JSON.stringify(ns.rect)}`,
				);
		}
	}
	const pixDiffs = [];
	for (const key of Object.keys(pixBase)) {
		const b = pixBase[key],
			n = pixAll[key];
		if (!n) {
			pixDiffs.push(`${key}: 未采集到`);
			continue;
		}
		for (let i = 0; i < b.length; i++) {
			const d = mad(b[i], n[i]);
			if (d > MAD_TOL)
				pixDiffs.push(`${key} 帧${i}: MAD=${d.toFixed(1)} (>${MAD_TOL})`);
		}
	}
	console.log("=== 视觉门禁 v2 ===");
	console.log(
		`几何：${Object.keys(geoBase).length} 组，离屏跳过 ${skipped} 项，差异 ${diffs.length}`,
	);
	diffs.slice(0, 20).forEach((d) => console.log("  ✗ " + d));
	if (Object.keys(pixBase).length) {
		console.log(
			`像素：${Object.keys(pixBase).length} 组 × ${(pixBase[Object.keys(pixBase)[0]] || []).length} 帧，差异 ${pixDiffs.length}`,
		);
		pixDiffs.slice(0, 12).forEach((d) => console.log("  ✗ " + d));
	} else console.log("像素：跳过（未采集到基线）");
	check("视觉几何无差异", diffs.length === 0, `${diffs.length} 处差异`);
	check("视觉像素无差异", pixDiffs.length === 0, `${pixDiffs.length} 处差异`);
	return summary();
}

// ===== style-snapshot：计算样式指纹 =====
const STYLE_FILE = fileURLToPath(
	new URL("./style-snapshot.json", import.meta.url),
);
const STYLE_DEFAULT_BASE = "http://localhost:8945";
const STYLE_PROPS = [
	"display",
	"position",
	"visibility",
	"color",
	"background-color",
	"z-index",
	"opacity",
	"top",
	"left",
	"right",
	"bottom",
	"width",
	"height",
	"border-radius",
	"border-top-width",
	"font-size",
	"font-weight",
	"line-height",
	"text-align",
	"overflow-x",
	"overflow-y",
	"flex-direction",
	"justify-content",
	"align-items",
	"gap",
	"margin-top",
	"margin-left",
	"padding-top",
	"padding-left",
	"box-shadow",
];
const STYLE_VIEWPORTS = [
	{ tag: "desktop", width: 1440, height: 900, touch: false },
	{ tag: "mobile", width: 375, height: 667, touch: true },
];
const STYLE_PAGES = [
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

// 用「标签+稳定属性+父链」构造稳定键，避免元素顺序漂移（轮播/动画）导致按下标比对失效；
// 同 key 多次出现时追加出现序号；同页采两次，仅保留两次一致的值以剔除动画噪声。
async function fingerprint(page) {
	const grab = () =>
		page.evaluate((props) => {
			const out = {};
			for (const el of document.querySelectorAll("*")) {
				const attrs = ["id", "class", "data-index", "data-astro-cid"]
					.map((a) => el.getAttribute?.(a) || "")
					.join("|");
				const chain = [];
				let cur = el;
				for (let i = 0; i < 3 && cur; i++) {
					chain.push(cur.tagName);
					cur = cur.parentElement;
				}
				const k = (chain.join(">") + "#" + attrs).slice(0, 220);
				out[k] = out[k] || [];
				out[k].push(
					props
						.map((p) => {
							try {
								return getComputedStyle(el).getPropertyValue(p);
							} catch {
								return "";
							}
						})
						.join("\u0001"),
				);
			}
			return out;
		}, STYLE_PROPS);
	const a = await grab();
	await page.waitForTimeout(350);
	const b = await grab();
	const res = {};
	for (const k of Object.keys(a)) {
		if (!b[k] || b[k].length !== a[k].length) continue;
		const row = a[k].map((v, i) => (v === b[k][i] ? v : "\u0002"));
		if (row.some((x) => x !== "\u0002")) res[k] = row;
	}
	return res;
}

export async function styleSnapshot(base, baselineMode) {
	const result = {};
	for (const vp of STYLE_VIEWPORTS) {
		const { browser, page } = await launchBrowser({
			width: vp.width,
			height: vp.height,
			touch: vp.touch,
		});
		for (const p of STYLE_PAGES) {
			try {
				await page.goto(base + p, { waitUntil: "load", timeout: 60000 });
				await page.waitForTimeout(1200);
				result[`${vp.tag}:${p}`] = await fingerprint(page);
			} catch (e) {
				result[`${vp.tag}:${p}`] = { error: e.message.slice(0, 80) };
			}
		}
		for (const p of ["/", "/posts/firedre/"]) {
			try {
				await page.goto(base + p, { waitUntil: "load", timeout: 60000 });
				await page.evaluate(() => {
					document.documentElement.classList.add("dark");
				});
				await page.waitForTimeout(1000);
				result[`dark-${vp.tag}:${p}`] = await fingerprint(page);
			} catch (e) {
				result[`dark-${vp.tag}:${p}`] = { error: e.message.slice(0, 80) };
			}
		}
		await browser.close();
	}

	if (baselineMode) {
		writeFileSync(STYLE_FILE, JSON.stringify(result));
		const n = Object.values(result).reduce(
			(s, v) => s + (v && !Array.isArray(v) ? Object.keys(v).length : 0),
			0,
		);
		console.log(
			`基线已写入 ${STYLE_FILE}：${STYLE_PAGES.length + 2} 个页面态 / ${n} 个元素指纹`,
		);
		check("样式基线写入", true);
		return summary();
	}
	if (!existsSync(STYLE_FILE)) {
		check("样式基线存在", false, "缺少基线，请先 --baseline");
		return summary();
	}
	const baseSnap = JSON.parse(readFileSync(STYLE_FILE, "utf8"));
	let diffs = 0;
	const keys = new Set([...Object.keys(baseSnap), ...Object.keys(result)]);
	for (const key of keys) {
		const b = baseSnap[key],
			n = result[key];
		if (!Array.isArray(b) || !Array.isArray(n)) continue;
		if (b.length !== n.length) {
			console.log(`DIFF ${key}: 指纹组数 ${b.length} → ${n.length}`);
			diffs++;
			continue;
		}
		for (let i = 0; i < b.length; i++) {
			if (b[i] === n[i]) continue;
			const bv = b[i].split("\u0001"),
				nv = n[i].split("\u0001");
			const changed = STYLE_PROPS.filter((_, j) => bv[j] !== nv[j]).map(
				(p) =>
					`${p}: ${bv[STYLE_PROPS.indexOf(p)]} → ${nv[STYLE_PROPS.indexOf(p)]}`,
			);
			console.log(`DIFF ${key} #${i}: ${changed.slice(0, 4).join(" ; ")}`);
			diffs++;
			if (diffs > 20) break;
		}
		if (diffs > 20) break;
	}
	console.log(
		diffs === 0 ? "\n样式快照：0 差异 ✓" : `\n样式快照：${diffs} 处差异`,
	);
	check("样式快照 0 差异", diffs === 0, `${diffs} 处差异`);
	return summary();
}

// ===== contrast-pixel：截图像素级 WCAG 对比度采样 =====
const CONTRAST_DEFAULT_BASE = "http://localhost:4321";
const CONTRAST_DEFAULT_OUT = "/tmp/contrast-pixel.json";
const CONTRAST_VW = 1440;
const CONTRAST_VH = 900;
// 明/暗两模式各跑一趟（暗色由 :root.dark 驱动，需在页面内注入 class）
const CONTRAST_MODES = [
	{ name: "light", dark: false },
	{ name: "dark", dark: true },
];
const CONTRAST_PAGES = [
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
	"/404",
];

/**
 * 候选元素：只取「含直接文本节点」的元素（容器元素的 textContent 会拼接子孙文本，
 * 矩形会覆盖整块区域，众数背景无意义），并用 Range 取精确字形矩形；坐标为视口坐标。
 */
function collectContrastCandidates() {
	const out = [];
	const els = document.querySelectorAll(
		"p, li, a, button, span, h1, h2, h3, code, td, label, div",
	);
	const range = document.createRange();
	const textRect = (el) => {
		let box = null;
		for (const n of el.childNodes) {
			if (n.nodeType !== 3) continue;
			if ((n.textContent || "").trim().length < 2) continue;
			range.selectNodeContents(n);
			const b = range.getBoundingClientRect();
			if (b.width <= 0 || b.height <= 0) continue;
			box = box
				? {
						left: Math.min(box.left, b.left),
						top: Math.min(box.top, b.top),
						right: Math.max(box.right, b.right),
						bottom: Math.max(box.bottom, b.bottom),
					}
				: { left: b.left, top: b.top, right: b.right, bottom: b.bottom };
		}
		return box;
	};
	for (const el of [...els].slice(0, 1200)) {
		const direct = [...el.childNodes]
			.filter((n) => n.nodeType === 3)
			.map((n) => n.textContent)
			.join("")
			.trim()
			.replace(/\s+/g, " ");
		if (direct.length < 4 || direct.length > 80) continue;
		if (el.closest("[inert]")) continue;
		// 横幅文字叠加在随机壁纸图片上：对比度由图片决定、每次刷新都不同，不属 CSS 可判定范围
		if (el.closest(".banner-title, .banner-subtitle, .banner-links, .banner-post-title, .banner-post-meta-overlay, .banner-home-text-overlay, #banner-images-container"))
			continue;
		if (el.checkVisibility && !el.checkVisibility()) continue;
		const cs = getComputedStyle(el);
		if (cs.textDecorationLine.includes("underline")) continue;
		if (cs.visibility === "hidden" || Number(cs.opacity) < 0.05) continue;
		const r = textRect(el);
		if (!r) continue;
		const w = r.right - r.left;
		const h = r.bottom - r.top;
		if (w < 8 || h < 6) continue;
		if (r.bottom < 4 || r.top > window.innerHeight - 4) continue;
		const size = Number.parseFloat(cs.fontSize) || 16;
		const bold = Number(cs.fontWeight) >= 700;
		out.push({
			text: direct.slice(0, 40),
			size: Math.round(size),
			need: size >= 24 || (size >= 18.66 && bold) ? 3 : 4.5,
			color: cs.color,
			x: Math.round(r.left),
			y: Math.round(r.top),
			w: Math.round(w),
			h: Math.round(h),
		});
	}
	return out;
}

/**
 * 逐元素取样：
 * - 背景 = 该区域像素的颜色众数（截图取样 → 可覆盖壁纸/背景图/渐变，静态探针的盲区）
 * - 前景 = 计算样式色（精确，经 1×1 canvas 像素回读解析 oklch/oklab/color-mix），
 *   半透明文字再按 alpha 合成到背景上
 * 注：不用「最远像素簇平均」估字形色——抗锯齿会把估计拉向背景、高估对比度。
 */
async function sampleContrast({ b64, cands, vw }) {
	const img = await new Promise((res, rej) => {
		const im = new Image();
		im.onload = () => res(im);
		im.onerror = rej;
		im.src = "data:image/png;base64," + b64;
	});
	const scale = img.width / vw;
	const cv = document.createElement("canvas");
	cv.width = img.width;
	cv.height = img.height;
	const ctx = cv.getContext("2d", { willReadFrequently: true });
	ctx.drawImage(img, 0, 0);
	// 颜色字符串 → sRGB：[r,g,b,a]（canvas 会原样回写 oklch 等，故画像素再回读真实值）
	const pc = document.createElement("canvas");
	pc.width = 1;
	pc.height = 1;
	const pctx = pc.getContext("2d", { willReadFrequently: true });
	const toRgb = (c) => {
		try {
			pctx.globalCompositeOperation = "copy";
			pctx.fillStyle = "#010203";
			pctx.fillStyle = c;
			if (String(pctx.fillStyle).toLowerCase() === "#010203") return null;
			pctx.fillRect(0, 0, 1, 1);
			const d = pctx.getImageData(0, 0, 1, 1).data;
			return [d[0], d[1], d[2], d[3] / 255];
		} catch {
			return null;
		}
	};
	const lum = (c) => {
		const [r, g, b] = c.map((v) => {
			v /= 255;
			return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
		});
		return 0.2126 * r + 0.7152 * g + 0.0722 * b;
	};
	const out = [];
	for (const c of cands) {
		const x = Math.max(0, Math.round(c.x * scale));
		const y = Math.max(0, Math.round(c.y * scale));
		const w = Math.min(img.width - x, Math.round(c.w * scale));
		const h = Math.min(img.height - y, Math.round(c.h * scale));
		if (w < 4 || h < 4) {
			out.push({ ...c, ratio: null, note: "区域过小/超出截图" });
			continue;
		}
		const d = ctx.getImageData(x, y, w, h).data;
		const px = [];
		const hist = new Map();
		for (let i = 0; i < d.length; i += 4) {
			const r = d[i];
			const g = d[i + 1];
			const b = d[i + 2];
			px.push([r, g, b]);
			const k = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
			hist.set(k, (hist.get(k) || 0) + 1);
		}
		let bk = 0;
		let bn = -1;
		for (const [k, n] of hist) {
			if (n > bn) {
				bn = n;
				bk = k;
			}
		}
		const bg = [
			(((bk >> 10) & 31) << 3) + 4,
			(((bk >> 5) & 31) << 3) + 4,
			((bk & 31) << 3) + 4,
		];
		const dist = new Array(px.length);
		let maxD = 0;
		for (let i = 0; i < px.length; i++) {
			const dd =
				Math.abs(px[i][0] - bg[0]) +
				Math.abs(px[i][1] - bg[1]) +
				Math.abs(px[i][2] - bg[2]);
			dist[i] = dd;
			if (dd > maxD) maxD = dd;
		}
		const fgRaw = toRgb(c.color);
		if (!fgRaw || fgRaw[3] <= 0.02) {
			out.push({
				...c,
				ratio: null,
				bg: bg.map(Math.round),
				note: "前景色透明/无法解析",
			});
			continue;
		}
		if (maxD < 40) {
			out.push({
				...c,
				ratio: null,
				bg: bg.map(Math.round),
				note: "区域内无字形对比像素（纯背景/未渲染文字）",
			});
			continue;
		}
		const a = fgRaw[3];
		const fg = [
			fgRaw[0] * a + bg[0] * (1 - a),
			fgRaw[1] * a + bg[1] * (1 - a),
			fgRaw[2] * a + bg[2] * (1 - a),
		];
		const L1 = lum(fg);
		const L2 = lum(bg);
		const ratio = (Math.max(L1, L2) + 0.05) / (Math.min(L1, L2) + 0.05);
		out.push({
			...c,
			ratio: Number(ratio.toFixed(2)),
			bg: bg.map(Math.round),
			fg: fg.map(Math.round),
		});
	}
	return out;
}

export async function contrastPixel(base, outFile) {
	const OUT = outFile || CONTRAST_DEFAULT_OUT;
	let browser = (
		await launchBrowser({ width: CONTRAST_VW, height: CONTRAST_VH })
	).browser;
	const report = [];
	// Chrome 在本机会偶发整进程退出：断连后重建，避免整套件被一次崩溃带垮
	const openContext = async (mode) => {
		const make = async () => {
			const ctx = await browser.newContext({
				viewport: { width: CONTRAST_VW, height: CONTRAST_VH },
			});
			await ctx.addInitScript((v) => {
				try {
					localStorage.setItem("theme", v);
				} catch {}
			}, mode.name);
			return ctx;
		};
		let lastErr = null;
		for (let attempt = 0; attempt < 2; attempt++) {
			try {
				if (!browser.isConnected()) throw new Error("browser closed");
				return await make();
			} catch (e) {
				lastErr = e;
				await browser.close().catch(() => {});
				browser = (
					await launchBrowser({ width: CONTRAST_VW, height: CONTRAST_VH })
				).browser;
			}
		}
		throw lastErr;
	};
	for (const mode of CONTRAST_MODES) {
		// 明/暗偏好走站点自身持久化键（localStorage.theme = light|dark）：手动加 .dark 类会被
		// 站点主题脚本按存储偏好回退，导致同页深/淡混排。initScript 按注册顺序执行，
		// 后注册的 dark 生效。
		let ctx;
		try {
			ctx = await openContext(mode);
		} catch (e) {
			console.log(`[${mode.name}] 上下文创建失败，跳过该模式：${String(e.message).slice(0, 80)}`);
			continue;
		}
		const page = await ctx.newPage();
		for (const p of CONTRAST_PAGES) {
			const label = `${mode.name} ${p}`;
			try {
				await page.goto(base + p, { waitUntil: "load", timeout: 45000 });
				await page.waitForTimeout(1200);
				// 按视口滚动取样：fixed/sticky 元素在整页截图中只渲染在顶部，坐标会错位，
				// 因此改用「视口截图 + 视口坐标」逐屏采集（各屏按 文本|字号 去重）
				const seen = new Set();
				const low = [];
				let total = 0;
				for (const frac of [0, 0.5, 1]) {
					await page.evaluate((f) => {
						const h = Math.max(
							0,
							document.documentElement.scrollHeight - window.innerHeight,
						);
						window.scrollTo(0, Math.round(h * f));
					}, frac);
					await page.waitForTimeout(800);
					const cands = await page.evaluate(collectContrastCandidates);
					if (!Array.isArray(cands)) throw new Error("候选采集失败");
					if (!cands.length) continue;
					const buf = await page.screenshot();
					const b64 = buf.toString("base64");
					const sampled = await page.evaluate(sampleContrast, {
						b64,
						cands,
						vw: CONTRAST_VW,
					});
					if (!Array.isArray(sampled)) throw new Error("取样失败");
					for (const s of sampled) {
						const k = `${s.text}|${s.size}`;
						if (seen.has(k)) continue;
						seen.add(k);
						total++;
						if (s.ratio !== null && s.ratio < s.need) low.push(s);
					}
				}
				report.push({ page: p, mode: mode.name, total, low });
				console.log(`${label} 候选 ${total} / 不达标 ${low.length}`);
				for (const x of low.slice(0, 5))
					console.log(
						`   "${x.text}" r=${x.ratio}/${x.need} ${x.size}px fg=rgb(${x.fg}) bg=rgb(${x.bg})`,
					);
			} catch (e) {
				report.push({
					page: p,
					mode: mode.name,
					error: String(e.message).slice(0, 120),
				});
				console.log(`${label} 出错: ${String(e.message).slice(0, 120)}`);
				await page.goto("about:blank").catch(() => {});
			}
		}
		await ctx.close();
	}
	await browser.close();
	writeFileSync(OUT, JSON.stringify(report, null, 2));
	const all = report.flatMap((r) =>
		(r.low || []).map((x) => ({ page: r.page, mode: r.mode, ...x })),
	);
	const byText = new Map();
	for (const x of all) {
		const k = `${x.mode}|${x.text}|${x.ratio}`;
		if (!byText.has(k)) byText.set(k, { ...x, pages: [x.page] });
		else byText.get(k).pages.push(x.page);
	}
	console.log(
		`\n=== 合计不达标 ${all.length} 条（去重 ${byText.size} 项）→ ${OUT} ===`,
	);
	for (const v of [...byText.values()].sort((a, b) => a.ratio - b.ratio))
		console.log(
			`[${v.mode}] r=${v.ratio}/${v.need} ${v.size}px "${v.text}" fg=rgb(${v.fg}) bg=rgb(${v.bg}) [${v.pages.length} 页]`,
		);
	return true;
}

export async function run(argv = process.argv.slice(2)) {
	const flags = argv.filter((a) => a.startsWith("--"));
	const positional = argv.filter((a) => !a.startsWith("--"));
	const baseArg = positional[0] || null;
	const outArg = positional[1] || null;
	const baselineMode = flags.includes("--baseline");
	return runSuites("visual", [
		["visual", () => visualGate(baseArg || VISUAL_DEFAULT_BASE, baselineMode)],
		[
			"style-snapshot",
			() => styleSnapshot(baseArg || STYLE_DEFAULT_BASE, baselineMode),
		],
		[
			"contrast-pixel",
			() => contrastPixel(baseArg || CONTRAST_DEFAULT_BASE, outArg),
		],
	]);
}

if (isMainModule(import.meta.url)) {
	const ok = await run();
	process.exit(ok ? 0 : 1);
}
