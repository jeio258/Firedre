#!/usr/bin/env node
// 后台水合耗时测量：每次 run 新建 context 冷访问 /admin/posts/，记录
// DOMContentLoaded、load、astro-island 的 ssr 属性移除（水合完成）、内容出现时刻与该次页面请求数。
// 用法: node scripts/qa/admin-hydrate.mjs <base-url> [runs=10]
// 账号: 环境变量 ADMIN_EMAIL / ADMIN_PASSWORD（缺省 local@test.dev / TestAdmin#2026）

import { launchBrowser } from "./lib.mjs";

const DEFAULT_RUNS = 10;
const ADMIN_EMAIL = process.env.ADMIN_EMAIL || "local@test.dev";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "TestAdmin#2026";

const TARGET_PATH = "/admin/posts/";
const VIEWPORT = { width: 1440, height: 900 };

// 判定阈值：hydrate p95 与单次最大值
const P95_LIMIT_MS = 300;
const MAX_LIMIT_MS = 500;

const USAGE = `后台水合耗时测量

用法:
  node scripts/qa/admin-hydrate.mjs <base-url> [runs=10]

参数:
  base-url   服务地址，缺协议时按 http 补全，如 http://localhost:8787
  runs       轮数，缺省 ${DEFAULT_RUNS}，每轮新建 context 冷访问 ${TARGET_PATH}

环境变量:
  ADMIN_EMAIL     登录账号，缺省 local@test.dev
  ADMIN_PASSWORD  登录密码，缺省 TestAdmin#2026

判定:
  hydrate p95 < ${P95_LIMIT_MS}ms 且所有轮次 hydrate <= ${MAX_LIMIT_MS}ms 为 PASS，否则退出码 1`;

// 统计表格的行：字段名 + 单位（空串表示计数）
const METRICS = [
	["dcl", "ms"],
	["load", "ms"],
	["hydrate", "ms"],
	["content", "ms"],
	["requests", ""],
];

// 注入页面的探针：只依赖自身作用域，随 context 在页面脚本之前执行。
function installProbe() {
	const now = () => performance.now();
	const state = {
		start: now(),
		dcl: null,
		load: null,
		hydrate: null,
		content: null,
	};
	globalThis.__adminHydrateProbe = state;

	// 内容由客户端渲染，命中任一后台板块标题即视为内容出现
	const seenContent = () => {
		if (state.content !== null) return true;
		const text = document.body ? document.body.innerText : "";
		if (!text) return false;
		if (!/文章管理|站点设置|相册管理/.test(text)) return false;
		state.content = now();
		return true;
	};

	// 页面内不再有带 ssr 的 astro-island 时记为水合完成，多岛场景下即最后一个岛完成的时刻
	// 用 document 作观察目标，覆盖尚在解析中的子树
	new MutationObserver((records) => {
		let removed = false;
		for (const record of records) {
			if (record.type !== "attributes" || record.attributeName !== "ssr")
				continue;
			const el = record.target;
			if (el?.tagName !== "ASTRO-ISLAND") continue;
			if (el.hasAttribute("ssr")) continue;
			removed = true;
		}
		if (removed && !document.querySelector("astro-island[ssr]"))
			state.hydrate = now();
	}).observe(document, {
		attributes: true,
		attributeFilter: ["ssr"],
		subtree: true,
	});

	document.addEventListener(
		"DOMContentLoaded",
		() => {
			state.dcl = now();
			seenContent();
		},
		{ once: true },
	);

	window.addEventListener(
		"load",
		() => {
			state.load = now();
			seenContent();
		},
		{ once: true },
	);

	// 逐帧检查内容文本，命中即停止，超过上限停止以免空转
	const deadline = state.start + 20000;
	const tick = () => {
		if (seenContent() || now() > deadline) return;
		requestAnimationFrame(tick);
	};
	requestAnimationFrame(tick);
}

function printUsage(stream) {
	stream.write(`${USAGE}\n`);
}

// 线性插值取分位数：pos = (n-1)*p，落在两个相邻值之间时按比例插值
function percentile(values, p) {
	const sorted = [...values].sort((a, b) => a - b);
	if (sorted.length === 1) return sorted[0];
	const pos = (sorted.length - 1) * p;
	const lo = Math.floor(pos);
	const hi = Math.ceil(pos);
	return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

const fmt = (v) =>
	v === null || v === undefined ? "n/a" : `${v.toFixed(1)}ms`;
const pad = (s, w) => String(s).padEnd(w, " ");
const leftPad = (s, w) => String(s).padStart(w, " ");

// 登录一次取会话，各 run 通过 storageState 复用 Cookie，
// 每个 run 仍是独立的新 context（无缓存、无前序请求）。
// 登录页当前的账号字段是邮箱输入框 #auth-email（lib.login 按用户名输入框填写），故登录步骤在此实现。
async function signIn(page, base) {
	await page.goto(`${base}/admin/`, { waitUntil: "load", timeout: 60000 });
	const email = page.locator("#auth-email");
	// 登录表单为客户端渲染，水合完成前 DOM 中没有输入框
	await email
		.first()
		.waitFor({ state: "visible", timeout: 10000 })
		.catch(() => {});
	if ((await email.count()) > 0) {
		await email.fill(ADMIN_EMAIL);
		await page.locator('input[type="password"]').first().fill(ADMIN_PASSWORD);
		await page.locator('form button[type="submit"]').first().click();
		await page
			.waitForURL((url) => url.pathname.startsWith("/admin"), {
				timeout: 30000,
			})
			.catch(() => {});
	}
	// 访问一个后台路由确认会话可用：未登录会被重定向到 /login/
	await page.goto(`${base}${TARGET_PATH}`, {
		waitUntil: "domcontentloaded",
		timeout: 60000,
	});
	return new URL(page.url()).pathname.startsWith(TARGET_PATH);
}

// 等待探针写入某个标记；超时返回 false，对应指标按 n/a 上报
async function waitProbe(page, key, timeout) {
	return page
		.waitForFunction(
			(k) => (globalThis.__adminHydrateProbe?.[k] ?? null) !== null,
			key,
			{ timeout },
		)
		.then(
			() => true,
			() => false,
		);
}

async function measureRun(browser, base, storageState) {
	const ctx = await browser.newContext({ viewport: VIEWPORT, storageState });
	try {
		await ctx.addInitScript(installProbe);
		const page = await ctx.newPage();
		let requests = 0;
		page.on("request", () => {
			requests += 1;
		});

		// 等到 DOMContentLoaded 即可，load 由探针在触发时记录：
		// 单个慢资源不会让每轮变成一次导航超时
		await page.goto(`${base}${TARGET_PATH}`, {
			waitUntil: "domcontentloaded",
			timeout: 60000,
		});
		// 水合与内容在 load 之后完成，继续等探针标记
		await waitProbe(page, "hydrate", 20000);
		await waitProbe(page, "load", 5000);
		await waitProbe(page, "content", 5000);

		const probe = await page.evaluate(() => ({
			...globalThis.__adminHydrateProbe,
		}));
		return {
			dcl: probe.dcl ?? null,
			load: probe.load ?? null,
			hydrate: probe.hydrate ?? null,
			content: probe.content ?? null,
			requests,
		};
	} finally {
		await ctx.close();
	}
}

function report(samples) {
	const rows = {};
	for (const [key] of METRICS) {
		const values = samples
			.map((sample) => sample[key])
			.filter((value) => value !== null);
		rows[key] = {
			p50: values.length ? percentile(values, 0.5) : null,
			p95: values.length ? percentile(values, 0.95) : null,
			max: values.length ? Math.max(...values) : null,
		};
	}

	const head = [pad("指标", 10), leftPad("p50", 10), leftPad("p95", 10)];
	console.log(`${head.join("  ")}  ${leftPad("max", 10)}`);
	for (const [key, unit] of METRICS) {
		const row = rows[key];
		// 请求数按整数输出，时间类按一位小数毫秒输出
		const cell = (v) =>
			v === null ? "n/a" : unit ? fmt(v) : String(Math.round(v));
		console.log(
			[
				pad(key, 10),
				leftPad(cell(row.p50), 10),
				leftPad(cell(row.p95), 10),
				leftPad(cell(row.max), 10),
			].join("  "),
		);
	}
	return rows;
}

async function main() {
	const argv = process.argv.slice(2);
	if (argv.includes("--help") || argv.includes("-h")) {
		printUsage(process.stdout);
		return;
	}

	const [rawBase, rawRuns, ...extra] = argv;
	if (!rawBase || extra.length) {
		printUsage(process.stderr);
		process.exitCode = 1;
		return;
	}

	// 缺协议时补 http，便于直接传 localhost:8787
	const withScheme = /^https?:\/\//.test(rawBase)
		? rawBase
		: `http://${rawBase}`;
	const base = withScheme.replace(/\/+$/, "");
	try {
		new URL(base);
	} catch {
		console.error(`[admin-hydrate] 地址无效: ${rawBase}`);
		printUsage(process.stderr);
		process.exitCode = 1;
		return;
	}

	const runs = rawRuns === undefined ? DEFAULT_RUNS : Number(rawRuns);
	if (!Number.isInteger(runs) || runs < 1) {
		console.error(`[admin-hydrate] 轮数无效: ${rawRuns}`);
		printUsage(process.stderr);
		process.exitCode = 1;
		return;
	}

	// lib 负责启动浏览器与首个 context，登录在该 context 内完成
	const { browser, ctx, page } = await launchBrowser(VIEWPORT);
	// 中断时关闭本次启动的浏览器，避免残留进程
	const closeOnSignal = async () => {
		await browser.close().catch(() => {});
		process.exit(130);
	};
	process.once("SIGINT", closeOnSignal);
	process.once("SIGTERM", closeOnSignal);
	let storageState;
	const samples = [];
	try {
		const signedIn = await signIn(page, base);
		if (!signedIn) {
			console.error(
				"[admin-hydrate] 登录未建立会话，检查 ADMIN_EMAIL / ADMIN_PASSWORD",
			);
			process.exitCode = 1;
			return;
		}
		storageState = await ctx.storageState();

		console.log(`目标: ${base}${TARGET_PATH}  轮数: ${runs}`);
		for (let i = 1; i <= runs; i++) {
			const sample = await measureRun(browser, base, storageState);
			samples.push(sample);
			console.log(
				`run ${leftPad(i, 2)}  dcl ${leftPad(fmt(sample.dcl), 8)}  load ${leftPad(fmt(sample.load), 8)}  hydrate ${leftPad(fmt(sample.hydrate), 8)}  content ${leftPad(fmt(sample.content), 8)}  requests ${leftPad(sample.requests, 3)}`,
			);
		}
	} finally {
		process.off("SIGINT", closeOnSignal);
		process.off("SIGTERM", closeOnSignal);
		await browser.close();
	}

	console.log("\n指标统计（时间单位 ms，requests 为次数）");
	const rows = report(samples);

	const hydrateMissing = samples.some((s) => s.hydrate === null);
	const p95Ok = !hydrateMissing && rows.hydrate.p95 < P95_LIMIT_MS;
	const maxOk = !hydrateMissing && rows.hydrate.max <= MAX_LIMIT_MS;

	console.log(
		`\nhydrate p95 ${fmt(rows.hydrate.p95)} < ${P95_LIMIT_MS}ms  ${p95Ok ? "PASS" : "FAIL"}`,
	);
	console.log(
		`hydrate max ${fmt(rows.hydrate.max)} <= ${MAX_LIMIT_MS}ms  ${maxOk ? "PASS" : "FAIL"}`,
	);
	if (hydrateMissing) {
		console.log("存在未取到水合标记的轮次（island 未移除 ssr），按 FAIL 处理");
	}
	const pass = p95Ok && maxOk;
	console.log(`\n结果: ${pass ? "PASS" : "FAIL"}`);
	if (!pass) process.exitCode = 1;
}

try {
	await main();
} catch (err) {
	console.error(`[admin-hydrate] 执行失败: ${err?.message ?? err}`);
	process.exitCode = 1;
}
