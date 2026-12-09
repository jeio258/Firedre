import { onNav } from "@/lib/nav-events";

// 设置实时感知（L2，总指令：动态为唯一主路径）：
// 后台设置变更（版本号递增）后，已打开的页面在前台/导航时拉取最新客户端设置，
// 原地更新 window.__FIREFLY_SETTINGS__——消费方下次命中页面时读到新值。
const versionAttr = "data-settings-version";

let currentVersion = document.documentElement.getAttribute(versionAttr) ?? "";
let checking = false;

// 单次检查上限：请求挂起时靠 AbortSignal 强制结束，避免 checking 永为 true（永久关闭实时感知）
const CHECK_TIMEOUT_MS = 8000;

/** 比对设置版本；有变化则原地更新注入对象。返回是否发生更新。 */
export async function checkSettingsChanged(
	timeoutMs: number = CHECK_TIMEOUT_MS,
): Promise<boolean> {
	if (checking) return false;
	checking = true;
	try {
		const resp = await fetch("/api/settings/client/", {
			cache: "no-store",
			signal: AbortSignal.timeout(timeoutMs),
		});
		if (!resp.ok) return false;
		const data = (await resp.json()) as {
			version?: string;
			settings?: Record<string, unknown>;
		};
		if (!data.version || data.version === currentVersion) return false;
		currentVersion = data.version;
		(window as { __FIREFLY_SETTINGS__?: unknown }).__FIREFLY_SETTINGS__ =
			data.settings ?? {};
		return true;
	} catch {
		return false;
	} finally {
		checking = false;
	}
}

// 触发时机：标签页回到前台 / 导航结算（活跃浏览场景实时感知）
// 模块可能被软导航重复执行：先解绑旧订阅，重复执行时立即补一次版本检查。
type SettingsLiveWindow = Window & { __firedreSettingsLiveInit?: boolean };

let unbindNavReady: (() => void) | null = null;

function setupSettingsLive(): void {
	const w = window as SettingsLiveWindow;

	unbindNavReady?.();
	unbindNavReady = onNav("ready", () => {
		void checkSettingsChanged();
	});

	if (w.__firedreSettingsLiveInit) {
		void checkSettingsChanged();
		return;
	}
	w.__firedreSettingsLiveInit = true;

	document.addEventListener("visibilitychange", () => {
		if (!document.hidden) void checkSettingsChanged();
	});
}

setupSettingsLive();
