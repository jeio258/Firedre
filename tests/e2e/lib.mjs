import { execFileSync, spawn } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

export const QA_ADMIN_USER = process.env.QA_ADMIN_USER || "admin";
export const QA_ADMIN_PASS = process.env.QA_ADMIN_PASS || "localqa2026";
const DEFAULT_PORT = Number(process.env.QA_PORT || 8787);
// startPreview 记住端口，stopPreview 据此按端口兜底清理
let lastPreviewPort = null;

const results = [];

// 浏览器路径唯一来源：CHROME_PATH 优先，其次 Playwright 自带 Chromium，最后系统 Chrome。
// 不再扫描 ms-playwright 缓存目录（该目录已废弃，浏览器统一用系统 Chrome）。
export async function resolveChromiumExecutable() {
	const fromEnv = process.env.CHROME_PATH;
	if (fromEnv && existsSync(fromEnv)) return fromEnv;
	// 系统完整 Chrome 优先：子进程更少、渲染路径与真实用户一致
	for (const p of [
		"/usr/bin/google-chrome",
		"/usr/bin/google-chrome-stable",
		"/opt/google/chrome/chrome",
		"/usr/bin/chromium",
		"/usr/bin/chromium-browser",
	]) {
		if (existsSync(p)) return p;
	}
	try {
		const { chromium } = await import("playwright");
		const executablePath = chromium.executablePath();
		if (executablePath && existsSync(executablePath)) return executablePath;
	} catch {}
	return null;
}

async function launchChromium(chromium) {
	const executablePath = await resolveChromiumExecutable();
	return chromium.launch({
		...(executablePath ? { executablePath } : { channel: "chrome" }),
		args: ["--no-sandbox"],
	});
}

export function check(name, ok, detail = "") {
	results.push({ name, ok, detail });
	console.log(
		`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  → " + detail : ""}`,
	);
	return ok;
}

export function summary() {
	const failed = results.filter((r) => !r.ok);
	console.log(
		`\n${results.length - failed.length}/${results.length} 通过` +
			(failed.length
				? `，失败：\n  - ${failed.map((f) => f.name).join("\n  - ")}`
				: ""),
	);
	return failed.length === 0;
}

// 合并入口按子套件分段执行：每段开始前清空结果，段末各自 summary()。
export function resetChecks() {
	results.length = 0;
}

// 顺序执行子套件，任一段失败即整体失败（退出码由调用方置为 1）。
// suites: [[name, () => Promise<boolean>], ...]
export async function runSuites(label, suites) {
	let ok = true;
	for (const [name, fn] of suites) {
		resetChecks();
		console.log(`\n[${label}] ▶ ${name}`);
		let passed = false;
		try {
			passed = (await fn()) === true;
		} catch (e) {
			console.error(`\n[${label}] ✗ ${name} 异常: ${e?.stack || e}`);
			check(`${name} 执行无异常`, false, String(e?.message || e).slice(0, 160));
			summary();
		}
		console.log(`[${label}] ${passed ? "✓" : "✗"} ${name}`);
		if (!passed) ok = false;
	}
	console.log(
		ok ? `\n[${label}] ✓ 全部子套件通过` : `\n[${label}] ✗ 存在失败子套件`,
	);
	return ok;
}

// 仅当模块被 node 直接执行时返回 true（被 import 时不触发顶层运行）。
export function isMainModule(metaUrl) {
	if (!process.argv[1]) return false;
	try {
		return metaUrl === pathToFileURL(resolve(process.argv[1])).href;
	} catch {
		return false;
	}
}

export function uniqueTag(prefix = "QA") {
	return `${prefix}_${Date.now().toString(36)}`;
}

function clearHtmlCache() {
	const dir = ".wrangler/state/v3/cache";
	if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
}

export function d1(sql) {
	return execFileSync(
		"npx",
		["wrangler", "d1", "execute", "firedre-blog", "--local", "--command", sql],
		{ encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
	);
}


export function getAdminEmail() {
	const out = d1("SELECT email FROM users WHERE role='admin' LIMIT 1");
	const m = out.match(/"email":\s*"([^"]+)"/);
	return m ? m[1] : null;
}

export function getAdminPasswordHash() {
	const out = d1("SELECT password FROM users WHERE role='admin' LIMIT 1");
	const m = out.match(/"password":\s*"([^"]+)"/);
	return m ? m[1] : null;
}

export function bcryptHash(plain) {
	return execFileSync(
		"node",
		["-e", 'console.log(require("bcryptjs").hashSync(process.env.QA_PW, 10))'],
		{ encoding: "utf8", env: { ...process.env, QA_PW: plain } },
	).trim();
}

export function setAdminPassword(hash) {
	d1(
		`UPDATE users SET password='${hash}' WHERE role='admin'`,
	);
}

// 读取 site_settings 某个分组的原始 JSON 文本（值本身是 JSON 字符串）
export function readSettingGroup(key) {
	const out = d1(`SELECT value FROM site_settings WHERE key='${key}'`);
	const start = out.indexOf("[");
	const end = out.lastIndexOf("]");
	if (start < 0 || end < 0) return null;
	try {
		const parsed = JSON.parse(out.slice(start, end + 1));
		return parsed?.[0]?.results?.[0]?.value ?? null;
	} catch {
		return null;
	}
}

// 写入分组值并返回还原函数
export function injectSettingGroup(key, jsonValue) {
	const original = readSettingGroup(key);
	const esc = (v) => v.replace(/'/g, "''");
	const bumpVersion = () =>
		d1(
			`UPDATE site_settings SET value='${Date.now()}' WHERE key='__firedre_settings_version'`,
		);
	d1(`UPDATE site_settings SET value='${esc(jsonValue)}' WHERE key='${key}'`);
	bumpVersion();
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3100);
	return () => {
		if (original === null) return;
		d1(`UPDATE site_settings SET value='${esc(original)}' WHERE key='${key}'`);
		bumpVersion();
	};
}

// 临时把管理员密码换成已知值，返回还原函数
export function injectTestAdmin() {
	const original = getAdminPasswordHash();
	if (!original) {
		console.warn(
			"未找到本地管理员账号，后台用例将跳过（可先在 /admin/setup/ 创建）",
		);
		return null;
	}
	setAdminPassword(bcryptHash(QA_ADMIN_PASS));
	return () => setAdminPassword(original);
}

async function portReady(base) {
	try {
		const res = await fetch(base + "/", { signal: AbortSignal.timeout(3000) });
		return res.status === 200;
	} catch {
		return false;
	}
}

export async function startPreview(port = DEFAULT_PORT) {
	lastPreviewPort = port;
	if (!existsSync("dist")) {
		throw new Error("未找到 dist/，请先执行 pnpm build");
	}
	clearHtmlCache();
	const base = `http://localhost:${port}`;
	const proc = spawn(
		"npx",
		["wrangler", "pages", "dev", "dist", "--port", String(port)],
		{ detached: true, stdio: ["ignore", "pipe", "pipe"] },
	);
	proc.stdout.on("data", () => {});
	proc.stderr.on("data", () => {});

	const deadline = Date.now() + 90000;
	while (Date.now() < deadline) {
		if (await portReady(base)) return { proc, base };
		await delay(2000);
	}
	stopPreview(proc);
	throw new Error(`预览服务启动超时（端口 ${port}）`);
}

export function stopPreview(proc) {
	if (!proc || proc.killed) return;
	try {
		process.kill(-proc.pid, "SIGKILL");
	} catch {
		try {
			proc.kill("SIGKILL");
		} catch {}
	}
	try {
		execFileSync("pkill", ["-9", "-x", "workerd"], { stdio: "ignore" });
	} catch {}
	// 兜底：daemon 化的 wrangler 可能幸存并重启 workerd，按端口强制释放
	const port = lastPreviewPort;
	lastPreviewPort = null;
	if (port) {
		try {
			execFileSync("fuser", ["-k", `${port}/tcp`], { stdio: "ignore" });
		} catch {}
	}
}

export async function launchBrowser(
	viewport = { width: 1440, height: 900 },
	opts = {},
) {
	const { chromium } = await import("playwright");
	const browser = await launchChromium(chromium);
	const ctx = await browser.newContext({ viewport, ...opts });
	const page = await ctx.newPage();
	const errors = [];
	page.on("console", (m) => {
		if (m.type() === "error") errors.push(m.text().slice(0, 160));
	});
	page.on("pageerror", (e) =>
		errors.push("pageerror: " + String(e).slice(0, 160)),
	);
	return { browser, ctx, page, errors };
}

export async function login(page, base) {
	await page.goto(base + "/admin/", { waitUntil: "load", timeout: 60000 });
	await page.waitForTimeout(2500);
	const pwd = page.locator('input[type="password"]');
	if ((await pwd.count()) > 0) {
		const account = process.env.QA_ADMIN_USER || getAdminEmail() || QA_ADMIN_USER;
		await page.fill('#auth-email, input[type="email"]', account);
		await pwd.first().fill(QA_ADMIN_PASS);
		await page.keyboard.press("Enter");
		await page.waitForTimeout(4000);
	}
	return !(await pwd.count());
}
