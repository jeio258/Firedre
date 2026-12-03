// 设置实时感知（L2，总指令：动态为唯一主路径）：
// 后台设置变更（版本号递增）后，已打开的页面在前台/导航时拉取最新客户端设置，
// 写回内联数据节点并派发事件——消费方据此实时重读。
import {
	SETTINGS_NODE_ID,
	writeClientData,
} from "@shared/config/runtime/client-data";

const versionAttr = "data-settings-version";
const EVENT = "firedre:settings-changed";

let currentVersion = document.documentElement.getAttribute(versionAttr) ?? "";
let checking = false;

// 单次检查上限：请求挂起时靠 AbortSignal 强制结束，避免 checking 永为 true（永久关闭实时感知）
const CHECK_TIMEOUT_MS = 8000;

/** 比对设置版本；有变化则原地更新注入对象并派发事件。返回是否发生更新。 */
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
		writeClientData(SETTINGS_NODE_ID, data.settings ?? {});
		document.dispatchEvent(
			new CustomEvent(EVENT, { detail: { version: currentVersion } }),
		);
		return true;
	} catch {
		return false;
	} finally {
		checking = false;
	}
}

// 触发时机：标签页回到前台 / Swup 软导航完成（活跃浏览场景实时感知）
document.addEventListener("visibilitychange", () => {
	if (!document.hidden) void checkSettingsChanged();
});
// astro:page-load 由 Swup 集成在每次软导航后派发（活跃浏览场景实时感知）
document.addEventListener("astro:page-load", () => {
	void checkSettingsChanged();
});
