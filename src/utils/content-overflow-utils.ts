import { onNav } from "@/lib/nav-events";

let unbindNavReady: (() => void) | null = null;
let auxiliaryListenersBound = false;

function initCustomScrollbar(): void {
	// 只处理katex元素的滚动条，使用浏览器原生滚动条
	const katexElements = document.querySelectorAll(
		".katex-display:not([data-scrollbar-initialized])",
	) as NodeListOf<HTMLElement>;
	katexElements.forEach((element) => {
		if (!element.parentNode) return;

		const container = document.createElement("div");
		container.className = "katex-display-container";
		element.parentNode.insertBefore(container, element);
		container.appendChild(element);

		// 使用浏览器原生滚动条，无自定义样式
		container.style.cssText = `
			overflow-x: auto;
		`;

		element.setAttribute("data-scrollbar-initialized", "true");
	});
}

function initHorizontalOverflowContainers(): void {
	const markdownTables = document.querySelectorAll(
		".custom-md table:not([data-horizontal-scroll-ready])",
	) as NodeListOf<HTMLElement>;

	markdownTables.forEach((table) => {
		if (
			table.parentElement?.classList.contains("horizontal-scroll-container")
		) {
			table.dataset.horizontalScrollReady = "true";
			return;
		}

		const container = document.createElement("div");
		container.className = "horizontal-scroll-container";
		table.parentNode?.insertBefore(container, table);
		container.appendChild(table);
		table.dataset.horizontalScrollReady = "true";
	});
}

function initContentOverflowEnhancements(): void {
	initCustomScrollbar();
	initHorizontalOverflowContainers();
}

export function scheduleContentOverflowEnhancements(): void {
	requestAnimationFrame(() => {
		initContentOverflowEnhancements();
	});
	setTimeout(() => {
		initContentOverflowEnhancements();
	}, 100);
}

export function registerContentOverflowListeners(): void {
	// 重复调用时先解绑上一次订阅，只保留最新句柄
	unbindNavReady?.();
	unbindNavReady = onNav("ready", scheduleContentOverflowEnhancements);

	if (auxiliaryListenersBound) return;
	auxiliaryListenersBound = true;
	document.addEventListener("password:decrypted", () => {
		setTimeout(scheduleContentOverflowEnhancements, 200);
	});
}
