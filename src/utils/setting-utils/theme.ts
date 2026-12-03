import {
	DARK_MODE,
	DEFAULT_THEME,
	LIGHT_MODE,
	SYSTEM_MODE,
} from "@constants/constants";
import {
	getExpressiveCodeConfigFromWindow,
	getSiteConfigFromWindow,
} from "@shared/config/runtime";
import type { LIGHT_DARK_MODE } from "@/types/config";
import { toInlineFunctionSource } from "@/utils/inline-script";
import { siteConfig } from "../../config";
import { createStoredBoolean } from "./shared";

export function getDefaultHue(): number {
	// 权威来源：客户端设置视图（后台配置的色相）；其次页面内的配置载体；最后才兜底到默认色相
	const configured = getSiteConfigFromWindow().themeColor?.hue;
	if (typeof configured === "number" && Number.isFinite(configured)) {
		return configured;
	}
	if (typeof document !== "undefined") {
		const carrier = document.getElementById("config-carrier");
		const parsed = carrier?.dataset.hue
			? Number.parseInt(carrier.dataset.hue, 10)
			: Number.NaN;
		if (Number.isFinite(parsed)) return parsed;
	}
	return 250;
}

function getDefaultTheme(): LIGHT_DARK_MODE {
	// 统一从后台 settings 读取默认主题，静态 config 仅兑底
	return (getSiteConfigFromWindow().themeColor?.defaultMode ??
		siteConfig.themeColor.defaultMode ??
		DEFAULT_THEME) as LIGHT_DARK_MODE;
}

export function getSystemTheme(): LIGHT_DARK_MODE {
	if (typeof window === "undefined") {
		return LIGHT_MODE;
	}
	return window.matchMedia("(prefers-color-scheme: dark)").matches
		? DARK_MODE
		: LIGHT_MODE;
}

// 解析主题（如果是system模式，则获取系统主题）
export function resolveTheme(theme: LIGHT_DARK_MODE): LIGHT_DARK_MODE {
	if (theme === SYSTEM_MODE) {
		return getSystemTheme();
	}
	return theme;
}

export function getHue(): number {
	if (typeof window === "undefined" || !window.localStorage) {
		return getDefaultHue();
	}
	const stored = localStorage.getItem("hue");
	return stored ? Number.parseInt(stored, 10) : getDefaultHue();
}

export function setHue(hue: number): void {
	if (
		typeof window === "undefined" ||
		!window.localStorage ||
		typeof document === "undefined"
	) {
		return;
	}
	// hueSource=user 标记：只有用户真的动过色相才有本地偏好；无标记的存量值会在
	// Layout 的预渲染脚本里被清除并回落云端配置
	applyTheme(getStoredTheme(), {
		...getExpressiveThemeOptions(),
		hue,
		persistHue: true,
	});
}

export interface ApplyThemeOptions {
	darkTheme?: string;
	lightTheme?: string;
	hue?: number | string;
	persistHue?: boolean;
	// swup 只校正代码主题，保留原有「不主动改 dark class」的行为
	syncDarkClass?: boolean;
}

function getExpressiveThemeOptions(): Pick<
	ApplyThemeOptions,
	"darkTheme" | "lightTheme"
> {
	const expressiveCode = getExpressiveCodeConfigFromWindow();
	return {
		darkTheme: expressiveCode.darkTheme,
		lightTheme: expressiveCode.lightTheme,
	};
}

// 主题唯一写入点：dark class / data-theme / --hue。
// 函数体自包含（不引用模块级变量），供 Layout 的 is:inline 脚本 toString 注入。
export function applyTheme(
	theme: LIGHT_DARK_MODE,
	options?: ApplyThemeOptions,
): void {
	if (typeof document === "undefined" || !document.documentElement) {
		return;
	}

	const root = document.documentElement;
	const opts = options ?? {};
	const currentIsDark = root.classList.contains("dark");

	let targetIsDark = currentIsDark;
	if (theme === "dark") {
		targetIsDark = true;
	} else if (theme === "light") {
		targetIsDark = false;
	} else if (
		theme === "system" &&
		typeof window !== "undefined" &&
		typeof window.matchMedia === "function"
	) {
		targetIsDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
	}

	const expectedTheme = targetIsDark ? opts.darkTheme : opts.lightTheme;
	const currentTheme = root.getAttribute("data-theme");
	const needsThemeChange = currentIsDark !== targetIsDark;
	const needsCodeThemeUpdate =
		typeof expectedTheme === "string" && currentTheme !== expectedTheme;

	if (opts.syncDarkClass !== false && needsThemeChange) {
		if (targetIsDark) {
			root.classList.add("dark");
		} else {
			root.classList.remove("dark");
		}
	}

	if (needsCodeThemeUpdate) {
		root.setAttribute("data-theme", expectedTheme);
	}

	if (opts.hue !== undefined && opts.hue !== null) {
		if (opts.persistHue) {
			try {
				localStorage.setItem("hue", String(opts.hue));
				localStorage.setItem("hueSource", "user");
			} catch {}
		}
		root.style.setProperty("--hue", String(opts.hue));
	}
}

export const APPLY_THEME_INLINE_SCRIPT = `window.__firedreApplyTheme = ${toInlineFunctionSource(applyTheme)};`;

export function applyThemeToDocument(theme: LIGHT_DARK_MODE): void {
	applyTheme(theme, getExpressiveThemeOptions());
}

let systemThemeListener:
	| ((e: MediaQueryListEvent | MediaQueryList) => void)
	| null = null;

export function setTheme(theme: LIGHT_DARK_MODE): void {
	if (
		typeof localStorage === "undefined" ||
		typeof localStorage.setItem !== "function"
	) {
		return;
	}

	applyTheme(theme, getExpressiveThemeOptions());

	localStorage.setItem("theme", theme);

	// 如果切换到 system 模式，需要监听系统主题变化
	if (theme === SYSTEM_MODE) {
		setupSystemThemeListener();
	} else {
		// 如果切换其他模式，移除系统主题监听
		cleanupSystemThemeListener();
	}
}

function setupSystemThemeListener(): void {
	cleanupSystemThemeListener();

	if (typeof window === "undefined") {
		return;
	}

	const mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");

	const handleSystemThemeChange = (e: MediaQueryListEvent | MediaQueryList) => {
		const isDark = e.matches;
		const currentIsDark = document.documentElement.classList.contains("dark");

		// 如果主题状态没有变化，直接返回
		if (currentIsDark === isDark) {
			return;
		}

		// 直接应用系统主题，不使用过渡保护类以避免大量重绘
		applyTheme(isDark ? DARK_MODE : LIGHT_MODE, getExpressiveThemeOptions());

		// 触发自定义事件通知其他组件（仅在真正切换时触发）
		window.dispatchEvent(new CustomEvent("theme-change"));
	};

	// 立即调用一次以设置初始状态
	handleSystemThemeChange(mediaQuery);

	// 监听系统主题变化（现代浏览器）
	if (mediaQuery.addEventListener) {
		mediaQuery.addEventListener("change", handleSystemThemeChange);
	} else {
		mediaQuery.addListener(handleSystemThemeChange);
	}

	systemThemeListener = handleSystemThemeChange;
}

function cleanupSystemThemeListener() {
	if (typeof window === "undefined" || !systemThemeListener) {
		return;
	}

	const mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");

	if (mediaQuery.removeEventListener) {
		mediaQuery.removeEventListener("change", systemThemeListener);
	} else {
		mediaQuery.removeListener(systemThemeListener);
	}

	systemThemeListener = null;
}

export function getStoredTheme(): LIGHT_DARK_MODE {
	if (
		typeof localStorage === "undefined" ||
		typeof localStorage.getItem !== "function"
	) {
		return getDefaultTheme();
	}
	return (
		(localStorage.getItem("theme") as LIGHT_DARK_MODE) || getDefaultTheme()
	);
}

export function initThemeListener(): void {
	if (
		typeof localStorage === "undefined" ||
		typeof localStorage.getItem !== "function"
	) {
		return;
	}

	const theme = getStoredTheme();

	// 如果主题是 system 模式，需要监听系统主题变化
	if (theme === SYSTEM_MODE) {
		setupSystemThemeListener();
	}
}

export function getDefaultCardFollowThemeEnabled(): boolean {
	return (
		getSiteConfigFromWindow().card?.followTheme ??
		siteConfig.card?.followTheme ??
		false
	);
}

const cardFollowThemeSetting = createStoredBoolean({
	key: "cardFollowThemeEnabled",
	getDefault: getDefaultCardFollowThemeEnabled,
	afterStore(enabled: boolean): void {
		if (typeof document === "undefined") return;
		if (enabled) document.body.classList.add("card-follow-theme-hue");
		else document.body.classList.remove("card-follow-theme-hue");
	},
});
export function getStoredCardFollowThemeEnabled(): boolean {
	return cardFollowThemeSetting.getStored();
}
export function setCardFollowThemeEnabled(enabled: boolean): void {
	cardFollowThemeSetting.set(enabled);
}
