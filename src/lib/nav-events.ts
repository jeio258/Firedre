// 导航生命周期总线：全站只有一个发射点，组件从这里订阅。
// 统一前组件分别直连 swup hooks 与 astro:page-load，两套生命周期叠加会出现重复绑定与监听器残留。
export type NavPhase = "start" | "ready";
export type NavHandler = (url: string) => void;

const listeners: Record<NavPhase, Set<NavHandler>> = {
	start: new Set(),
	ready: new Set(),
};

const DEDUPE_MS = 120;
let lastEmit: Record<NavPhase, { url: string; at: number }> = {
	start: { url: "", at: 0 },
	ready: { url: "", at: 0 },
};

/** 订阅导航事件，返回解绑函数；组件卸载时调用解绑 */
export function onNav(phase: NavPhase, handler: NavHandler): () => void {
	listeners[phase].add(handler);
	return () => {
		listeners[phase].delete(handler);
	};
}

/** 发射导航事件；同一 phase 与 url 在去重窗口内只发一次 */
export function emitNav(phase: NavPhase, url: string): void {
	const now = Date.now();
	const last = lastEmit[phase];
	if (last.url === url && now - last.at < DEDUPE_MS) return;
	lastEmit[phase] = { url, at: now };
	for (const handler of [...listeners[phase]]) {
		try {
			handler(url);
		} catch (error) {
			console.error(`[nav-events] ${phase} 订阅回调异常:`, error);
		}
	}
}

/** 当前订阅数（防泄漏断言用） */
export function navListenerCount(phase: NavPhase): number {
	return listeners[phase].size;
}

/** 清空订阅与去重状态（测试用） */
export function resetNavEvents(): void {
	listeners.start.clear();
	listeners.ready.clear();
	lastEmit = { start: { url: "", at: 0 }, ready: { url: "", at: 0 } };
}
