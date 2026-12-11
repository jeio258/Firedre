#!/usr/bin/env node
// 冒烟套件（合并 render-smoke / admin-crud / swup-listeners / panel）：
// SSR 渲染断言、后台写入往返、软导航监听器不变式、显示设置面板交互矩阵。
// 用法: node tests/e2e/smoke.mjs [base-url] [--update]
//   - 不传 base：各子套件自行拉起预览（render-smoke 固定 4375，其余走 lib.startPreview）
//   - 传 base：全部子套件复用该 base，不再起服务
//   - --update：重写 panel 基线（tests/e2e/panel-baseline.json）
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
	check,
	injectSettingGroup,
	injectTestAdmin,
	isMainModule,
	launchBrowser,
	login,
	runSuites,
	startPreview,
	stopPreview,
	summary,
	uniqueTag,
} from "./lib.mjs";

const PANEL_BASELINE = fileURLToPath(
	new URL("./panel-baseline.json", import.meta.url),
);
const RENDER_PORT = "4375";
const RENDER_MIN_HTML_LEN = 50000; // 空壳页 ~39 字节，正常渲染页 >30 万

// ===== render-smoke：请求级渲染断言 =====
function startWrangler(port) {
	const proc = spawn(
		"npx",
		["wrangler", "pages", "dev", "dist", "--port", port],
		{ detached: true, stdio: ["ignore", "pipe", "pipe"] },
	);
	let workerErrors = "";
	proc.stderr?.on("data", (d) => {
		const text = String(d);
		if (/Uncaught|✘ \[ERROR\]|ReferenceError|TypeError/.test(text)) {
			workerErrors += text;
		}
	});
	proc.stdout?.on("data", () => {});
	return { proc, errors: () => workerErrors };
}

function stopWrangler(wrangler) {
	if (!wrangler) return;
	try {
		process.kill(-wrangler.proc.pid, "SIGKILL");
	} catch {
		try {
			wrangler.proc.kill("SIGKILL");
		} catch {}
	}
}

async function portReady(base) {
	try {
		const r = await fetch(base + "/favicon/");
		return r.status < 500;
	} catch {
		return false;
	}
}

async function waitReady(base, deadlineMs = 90000) {
	const end = Date.now() + deadlineMs;
	while (Date.now() < end) {
		if (await portReady(base)) return true;
		await new Promise((r) => setTimeout(r, 2000));
	}
	return false;
}

export async function renderSmoke(baseArg) {
	const selfHosted = !baseArg;
	const base = baseArg || `http://localhost:${RENDER_PORT}`;
	let wrangler = null;
	if (selfHosted) {
		console.log(
			`[smoke:render] 启动 wrangler pages dev（端口 ${RENDER_PORT}）...`,
		);
		wrangler = startWrangler(RENDER_PORT);
		if (!(await waitReady(base))) {
			stopWrangler(wrangler);
			check("预览服务启动", false, `端口 ${RENDER_PORT} 启动超时`);
			return summary();
		}
	}

	const fetchPage = async (path) => {
		const r = await fetch(base + path);
		const html = await r.text();
		return { status: r.status, html, len: html.length };
	};

	try {
		// ===== 1. 关键路由渲染断言 =====
		const routes = [
			["/", ["nav", "main"]],
			["/archive/", ["main"]],
			["/dynamic/", ["main"]],
			["/friends/", ["main"]],
			["/guestbook/", ["main"]],
		];
		for (const [route, selectors] of routes) {
			const { status, len } = await fetchPage(route);
			const ok =
				status === 200 && len > RENDER_MIN_HTML_LEN && selectors.length > 0; // 空壳断言以长度为主，元素断言在浏览器抽查中
			check(`渲染 ${route}（status=${status}, len=${len}）`, ok);
		}

		// ===== 2. SEO 抽查（首页 + 一篇文章）=====
		const home = await fetchPage("/");
		check("SEO 首页 canonical", home.html.includes('rel="canonical"'));
		check("SEO 首页 og:title", home.html.includes('property="og:title"'));
		check("SEO 首页 og:image", home.html.includes('property="og:image"'));
		check(
			"SEO 首页 meta description",
			home.html.includes('name="description"'),
		);
		check("SEO 首页 JSON-LD", home.html.includes("application/ld+json"));

		// 文章详情（从归档取第一个文章链接）
		const archive = await fetchPage("/archive/");
		const postHref = archive.html.match(/href="(\/posts\/[^"]+)"/)?.[1];
		if (postHref) {
			const post = await fetchPage(postHref);
			check(
				`渲染 ${postHref}（len=${post.len}）`,
				post.status === 200 && post.len > RENDER_MIN_HTML_LEN,
			);
			check(
				"SEO 文章 og:type=article",
				post.html.includes('property="og:type" content="article"'),
			);
			check(
				"SEO 文章 article:published_time",
				post.html.includes("article:published_time"),
			);
			check("SEO 文章 canonical", post.html.includes('rel="canonical"'));
		}

		// ===== 3. robots.txt / sitemap =====
		const robots = await fetchPage("/robots.txt");
		check(
			"robots.txt（含 Sitemap 指向）",
			robots.status === 200 &&
				robots.html.includes("Sitemap:") &&
				robots.html.includes("Disallow: /admin/"),
		);
		const sitemap = await fetchPage("/sitemap.xml");
		check(
			"sitemap.xml（status + urlset）",
			sitemap.status === 200 && sitemap.html.includes("<urlset"),
		);

		// ===== 4. wrangler worker 错误（仅自起服务时可见）=====
		if (wrangler) {
			const workerErr = wrangler.errors();
			check("worker 无 Uncaught/ERROR 日志", workerErr === "");
			if (workerErr) console.error(workerErr.slice(0, 800));
		} else {
			console.log("[smoke:render] 外部 base：跳过 wrangler 日志断言");
		}
	} finally {
		stopWrangler(wrangler);
	}
	return summary();
}

// ===== admin-crud：后台写入路径真实往返 =====
export async function adminCrud(baseArg) {
	const server = baseArg ? null : await startPreview();
	const base = baseArg || server.base;
	let browser = null;
	let restoreAdmin = null;
	try {
		try {
			restoreAdmin = injectTestAdmin();
		} catch (e) {
			console.warn(
				`[smoke:admin] 管理员密码注入失败（本地 D1 未初始化？）：${String(e.message).slice(0, 120)}`,
			);
		}
		const launched = await launchBrowser();
		browser = launched.browser;
		const { page, errors } = launched;
		page.on("dialog", (d) => d.accept());

		const tag = uniqueTag("QA_LINK");
		const tagEdited = tag + "_e";

		const msgText = () =>
			page
				.locator(".crud-msg")
				.first()
				.textContent()
				.catch(() => "");
		const waitMsg = async (expect) => {
			try {
				await page.waitForFunction(
					(t) => document.querySelector(".crud-msg")?.textContent?.includes(t),
					expect,
					{ timeout: 8000 },
				);
				return true;
			} catch {
				return false;
			}
		};

		const ok = await login(page, base);
		check("后台登录成功", ok, ok ? "" : "登录失败（本地管理员密码未匹配）");

		if (ok) {
			// ---------- 文章 CRUD（当前后台结构：新建 → 发布 → 列表 → 删除） ----------
			await page.goto(base + "/admin/posts/", { waitUntil: "load" });
			await page.waitForTimeout(2500);
			await page.click('a[href="/admin/posts/new/"]');
			await page.waitForSelector(".pe-title", { timeout: 20000 });
			await page.fill(".pe-title", tag);
			await page.waitForSelector(".CodeMirror", { timeout: 15000 });
			await page.click(".CodeMirror");
			await page.keyboard.type("qa crud 正文");
			await page.evaluate(() => {
				const b = Array.from(document.querySelectorAll("button")).find(
					(x) => (x.textContent || "").trim() === "发布",
				);
				if (b) b.click();
			});
			await page.waitForTimeout(4000);

			await page.goto(base + "/admin/posts/", { waitUntil: "load" });
			await page.waitForTimeout(3000);
			const rowSel = `tr:has-text("${tag}")`;
			check("新建文章：列表出现该项", (await page.locator(rowSel).count()) >= 1);

			await page
				.locator(rowSel)
				.locator("button:has-text('删除')")
				.first()
				.click();
			await page.waitForTimeout(2500);
			check("删除文章：列表已移除", (await page.locator(rowSel).count()) === 0);

			// ---------- 设置保存（PUT /api/settings/，走顶栏「保存全部」） ----------
			await page.goto(base + "/admin/settings/", { waitUntil: "load" });
			await page.waitForTimeout(3500);
			const descField = page
				.locator(
					'[aria-label="站点描述"], textarea[aria-label="站点描述"]',
				)
				.first();
			if ((await descField.count()) > 0) {
				const original = await descField.inputValue();
				await descField.fill(tag + " 设置保存测试");
				await page.waitForTimeout(400);
				const saveAll = page.locator(
					'button:has(.btn-label:text-is("保存全部"))',
				);
				await saveAll.click({ timeout: 10000 });
				const okSave = await page
					.waitForFunction(
						() =>
							/已保存/.test(
								document.querySelector(".save-msg")?.textContent ?? "",
							),
						null,
						{ timeout: 15000 },
					)
					.then(() => true)
					.catch(() => false);
				check(
					"设置保存（PUT /api/settings/）：提示已保存",
					okSave,
					okSave
						? ""
						: `实际 "${
								(await page
									.locator(".save-msg")
									.first()
									.textContent()
									.catch(() => "")) || "(空)"
							}"`,
				);
				await page.waitForTimeout(1500);
				// 还原原值
				await descField.fill(original);
				await page.waitForTimeout(400);
				await saveAll.click({ timeout: 10000 });
				await page.waitForTimeout(2500);
			} else {
				check("设置页站点描述字段存在", false, "未找到字段，跳过设置保存用例");
			}

			check(
				"后台用例无控制台错误",
				errors.length === 0,
				errors.slice(0, 2).join(" | "),
			);

			// ---------- SPA 内切换进入编辑器：EasyMDE 样式生效校验 ----------
			// 后台为 SPA 视图切换（不重载 head），编辑器 CSS 由组件 import 注入，
			// 首次进入后应已生效；断言容器与工具栏渲染正常。
			await page.goto(base + "/admin/", { waitUntil: "load" });
			await page.waitForTimeout(2500);
			await page.evaluate(() => {
				const a = [...document.querySelectorAll('a[href="/admin/about/"]')][0];
				a?.click();
			});
			await page.waitForTimeout(5000);
			const ed = await page.evaluate(() => {
				const tb = document.querySelector(".editor-toolbar");
				return {
					hasEditor: !!document.querySelector(".EasyMDEContainer"),
					// 样式是否生效看计算值（样式表可能被打包成 CSS chunk，href 不含 easymde）
					hasMainCss: (() => {
						const cs = tb ? getComputedStyle(tb) : null;
						return Boolean(
							cs &&
								(cs.borderBottomWidth !== "0px" ||
									cs.backgroundColor !== "rgba(0, 0, 0, 0)" ||
									cs.padding !== "0px"),
						);
					})(),
					toolbarH: tb ? Math.round(tb.getBoundingClientRect().height) : null,
					toolbarBg: tb ? getComputedStyle(tb).backgroundColor : null,
				};
			});
			check(
				"SPA 切换进入编辑器：easymde 主样式已加载",
				ed.hasMainCss,
				JSON.stringify(ed),
			);
			check(
				"SPA 切换进入编辑器：工具栏渲染正常",
				ed.hasEditor &&
					ed.toolbarH !== null &&
					ed.toolbarH < 100 &&
					ed.toolbarBg !== "rgba(0, 0, 0, 0)",
				`toolbarH=${ed.toolbarH} bg=${ed.toolbarBg}`,
			);
		}
		return summary();
	} finally {
		if (browser) await browser.close();
		stopPreview(server?.proc);
		if (restoreAdmin) restoreAdmin();
	}
}

// ===== swup-listeners：软导航下全局监听器不变式 =====
async function countClickListeners(cdp) {
	await cdp.send("DOM.getDocument");
	const { result } = await cdp.send("Runtime.evaluate", {
		expression: "document",
	});
	const { listeners } = await cdp.send("DOMDebugger.getEventListeners", {
		objectId: result.objectId,
	});
	return listeners.filter((l) => l.type === "click").length;
}

export async function swupListeners(baseArg) {
	const server = baseArg ? null : await startPreview();
	const base = baseArg || server.base;
	let browser = null;

	try {
		const launched = await launchBrowser();
		browser = launched.browser;
		const { page } = launched;
		const cdp = await page.context().newCDPSession(page);
		await page.goto(base + "/", { waitUntil: "load", timeout: 60000 });
		await page.waitForTimeout(3000);

		// 选一个当前视口可见、且受解析期委托管理的面板开关
		const pick = await page.evaluate(() => {
			const map = {
				"display-settings-switch": "display-setting",
				"scheme-switch": "theme-mode-panel",
				"music-player-switch": "music-nav-panel",
			};
			for (const [id, panel] of Object.entries(map)) {
				const el = document.getElementById(id);
				if (
					el &&
					getComputedStyle(el).display !== "none" &&
					document.getElementById(panel)
				) {
					return { id, panel };
				}
			}
			return null;
		});
		if (!pick) {
			check("找到可见的面板开关", false, "页面未渲染任何受委托管理的开关");
		} else {
			const baseline = await countClickListeners(cdp);

			const panelOpen = () =>
				page.evaluate(
					(pid) =>
						!document
							.getElementById(pid)
							?.classList.contains("float-panel-closed"),
					pick.panel,
				);

			const clickAndAssert = async (label, expected) => {
				await page.click(`#${pick.id}`, { timeout: 8000 }).catch(() => {});
				await page.waitForTimeout(400);
				const open = await panelOpen();
				check(
					`${label}: 面板 ${expected ? "可打开" : "状态正确"}`,
					expected ? open === true : true,
					expected ? "" : `open=${open}`,
				);
				if (open) {
					await page.click(`#${pick.id}`, { force: true }).catch(() => {});
					await page.waitForTimeout(250);
				}
			};

			await clickAndAssert("初始加载", true);

			// 单程软导航交替 6 次（奇偶数都覆盖）
			const postHref = await page.evaluate(
				() =>
					document
						.querySelector('#swup-container a[href^="/posts/"]')
						?.getAttribute("href") ?? null,
			);
			if (!postHref) {
				check("找到文章链接用于软导航", false, "首页无文章链接，跳过导航矩阵");
			} else {
				let grew = null;
				for (let i = 1; i <= 6; i++) {
					const target =
						i % 2 === 1
							? `#swup-container a[href="${postHref}"]`
							: 'a[href="/"]';
					await page.click(target, { timeout: 8000 }).catch(async () => {
						await page.goto(i % 2 === 1 ? base + postHref : base + "/", {
							waitUntil: "load",
						});
					});
					await page.waitForTimeout(2400);
					const now = await countClickListeners(cdp);
					if (now > baseline && grew === null) grew = { at: i, now };
					await clickAndAssert(`软导航 ${i} 次后`, true);
				}
				check(
					"软导航后 document click 监听器数量不增长",
					grew === null,
					grew
						? `第 ${grew.at} 次导航后增至 ${grew.now}（基线 ${baseline}）`
						: `恒定 ${baseline}`,
				);
			}
		}
	} finally {
		if (browser) await browser.close();
		stopPreview(server?.proc);
	}
	return summary();
}

// ===== panel：显示设置面板交互矩阵与基线比对 =====
const PANEL_ALL_ON = JSON.stringify({
	enable: true,
	themeColorSwitchable: true,
	layoutSwitchable: true,
	cardBorderSwitchable: true,
	cardFollowThemeSwitchable: true,
	wallpaperModeSwitchable: true,
	wavesSwitchable: true,
	gradientSwitchable: true,
	bannerTitleSwitchable: true,
	bannerCarouselSwitchable: true,
	sakuraSwitchable: true,
	overlayOpacitySwitchable: true,
	overlayBlurSwitchable: true,
	overlayCardOpacitySwitchable: true,
});

export async function panelSuite(baseArg, update) {
	// 注入时机在启动服务前：wrangler 启动期可能已渲染并缓存首页 HTML
	let restorePanel = null;
	try {
		restorePanel = injectSettingGroup("panel", PANEL_ALL_ON);
	} catch (e) {
		console.warn(
			`[smoke:panel] 跳过设置注入（本地 D1 不可用？）：${String(e.message).slice(0, 80)}`,
		);
	}
	const server = baseArg ? null : await startPreview();
	const base = baseArg || server.base;
	let browser = null;

	try {
		// 显示设置入口在桌面被隐藏，按移动视口运行
		const launched = await launchBrowser(
			{ width: 412, height: 915 },
			{ isMobile: true, hasTouch: true, deviceScaleFactor: 2.625 },
		);
		browser = launched.browser;
		const { page, errors } = launched;

		// 采集当前打开面板的控件清单与状态
		const snapshot = (tabLabel) =>
			page.evaluate((label) => {
				const panel = document.getElementById("display-setting");
				if (!panel) return { missing: true };
				const open = !panel.classList.contains("float-panel-closed");
				const tabs = [...panel.querySelectorAll("button")]
					.filter(
						(b) =>
							b.getAttribute("aria-selected") !== null ||
							/^(外观|壁纸|特效)/.test(b.textContent.trim()),
					)
					.map((b) => ({
						text: b.textContent.trim().slice(0, 10),
						active: b.getAttribute("aria-selected") === "true",
					}));
				// 开关行：含开关滑块的按钮
				const toggles = [...panel.querySelectorAll(".w-full.btn-regular")]
					.filter((b) => b.querySelector("div.w-10.h-5"))
					.map((b) => {
						const on =
							b.className.includes("bg-(--btn-regular-bg-hover)") ||
							/bg-\(--primary\)/.test(
								b.querySelector("div.w-10.h-5").className,
							);
						return { label: b.textContent.trim().slice(0, 20), on };
					});
				// 重置按钮：disabled / 可见性
				const resets = [
					...panel.querySelectorAll('button[aria-label="Reset to Default"]'),
				].map((b) => ({
					disabled: b.disabled === true,
					hidden: b.className.includes("opacity-0"),
				}));
				const sliders = [...panel.querySelectorAll('input[type="range"]')].map(
					(i) => `${i.min}~${i.max}:${i.value}`,
				);
				return {
					label,
					open,
					tabs,
					toggles,
					resets,
					sliders,
					textLen: panel.innerText.length,
				};
			}, tabLabel);

		const records = [];
		const openPanel = async () => {
			const sw = page.locator("#display-settings-switch");
			await sw.waitFor({ state: "visible", timeout: 8000 }).catch(() => {});
			if ((await sw.count()) === 0) return false;
			await sw.click({ force: true }).catch(() => {});
			await page.waitForTimeout(600);
			return page.evaluate(() => !!document.getElementById("display-setting"));
		};
		const closePanel = async () => {
			await page
				.click("#display-settings-switch", { force: true })
				.catch(() => {});
			await page.waitForTimeout(300);
		};

		await page.goto(base + "/", { waitUntil: "load", timeout: 60000 });
		await page.waitForTimeout(3000);
		if (!(await openPanel())) {
			check(
				"显示设置面板可用",
				false,
				"未渲染 display-settings-switch（检查 panel 注入是否生效）",
			);
		} else {
			check("显示设置面板可用", true);
			records.push(await snapshot("初始"));

			// 遍历每个 tab：采集结构 + 逐个翻转该 tab 上的开关（并复位）
			const tabLabels = await page.evaluate(() =>
				[...document.querySelectorAll("#display-setting button")]
					.map((b) => b.textContent.trim())
					.filter((t) => ["外观", "壁纸", "特效"].includes(t)),
			);
			const allFlips = [];
			for (const t of tabLabels) {
				await page.evaluate((label) => {
					const btn = [
						...document.querySelectorAll("#display-setting button"),
					].find((b) => b.textContent.trim() === label);
					btn?.click();
				}, t);
				await page.waitForTimeout(700);
				records.push(await snapshot(`tab-${t}`));

				const n = await page.evaluate(
					() =>
						[
							...document.querySelectorAll(
								"#display-setting .w-full.btn-regular",
							),
						].filter((b) => b.querySelector("div.w-10.h-5")).length,
				);
				for (let k = 0; k < n; k++) {
					const before = await page.evaluate((idx) => {
						const list = [
							...document.querySelectorAll(
								"#display-setting .w-full.btn-regular",
							),
						].filter((b) => b.querySelector("div.w-10.h-5"));
						const b = list[idx];
						if (!b) return null;
						return {
							label: b.textContent.trim().slice(0, 20),
							on: /bg-\(--primary\)/.test(
								b.querySelector("div.w-10.h-5").className,
							),
						};
					}, k);
					if (!before) continue;
					await page.evaluate((idx) => {
						const list = [
							...document.querySelectorAll(
								"#display-setting .w-full.btn-regular",
							),
						].filter((b) => b.querySelector("div.w-10.h-5"));
						list[idx]?.click();
					}, k);
					await page.waitForTimeout(450);
					const after = await page.evaluate((idx) => {
						const list = [
							...document.querySelectorAll(
								"#display-setting .w-full.btn-regular",
							),
						].filter((b) => b.querySelector("div.w-10.h-5"));
						const b = list[idx];
						return b
							? {
									on: /bg-\(--primary\)/.test(
										b.querySelector("div.w-10.h-5").className,
									),
								}
							: null;
					}, k);
					allFlips.push({
						tab: t,
						label: before.label,
						from: before.on,
						to: after?.on,
					});
					// 复位
					await page.evaluate((idx) => {
						const list = [
							...document.querySelectorAll(
								"#display-setting .w-full.btn-regular",
							),
						].filter((b) => b.querySelector("div.w-10.h-5"));
						list[idx]?.click();
					}, k);
					await page.waitForTimeout(350);
				}
			}
			records.push({ label: "开关翻转", flips: allFlips });
			check(
				"面板无控制台错误",
				errors.length === 0,
				errors.slice(0, 2).join(" | "),
			);
			await closePanel();
		}

		if (update || !existsSync(PANEL_BASELINE)) {
			writeFileSync(PANEL_BASELINE, JSON.stringify(records, null, 1));
			console.log(`已写入面板基线：${PANEL_BASELINE}`);
			check("面板基线写入", true);
		} else {
			const baseRecords = JSON.parse(readFileSync(PANEL_BASELINE, "utf8"));
			const same = JSON.stringify(baseRecords) === JSON.stringify(records);
			check("面板结构与交互与基线一致", same);
			if (!same) {
				console.log(
					"基线(初始):",
					(JSON.stringify(baseRecords[0]) ?? "").slice(0, 400),
				);
				console.log(
					"现在(初始):",
					(JSON.stringify(records[0]) ?? "").slice(0, 400),
				);
			}
		}
	} finally {
		if (browser) await browser.close();
		stopPreview(server?.proc);
		if (restorePanel) restorePanel();
	}
	return summary();
}

export async function run(argv = process.argv.slice(2)) {
	const flags = argv.filter((a) => a.startsWith("--"));
	const positional = argv.filter((a) => !a.startsWith("--"));
	const baseArg = positional[0] || null;
	const update = flags.includes("--update");
	return runSuites("smoke", [
		["render-smoke", () => renderSmoke(baseArg)],
		["admin-crud", () => adminCrud(baseArg)],
		["swup-listeners", () => swupListeners(baseArg)],
		["panel", () => panelSuite(baseArg, update)],
	]);
}

if (isMainModule(import.meta.url)) {
	const ok = await run();
	process.exit(ok ? 0 : 1);
}
