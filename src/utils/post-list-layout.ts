// 文章列表布局的单一应用点：首屏同步、面板切换、软导航后重算都走这里。
// 函数体保持自包含（不引用模块级常量/函数），以便 toString 注入 is:inline 首屏脚本。
export type PostListLayout = "list" | "grid";

export interface ApplyPostListLayoutOptions {
	// 首屏同步：禁用过渡并一次性写入类名，避免默认布局闪变
	initial?: boolean;
	// 仅重算瀑布流（图片加载后），不改变当前布局
	masonryOnly?: boolean;
}

export function applyPostListLayout(
	layout: PostListLayout,
	options?: ApplyPostListLayoutOptions,
): void {
	const found = document.getElementById("post-list-container");
	if (!found) return;
	const postListContainer: HTMLElement = found;

	const masonryEnabled =
		postListContainer.getAttribute("data-masonry-enabled") === "true";

	function resetMasonryLayout(): void {
		const container = document.getElementById("post-list-container");
		if (!container) return;

		container.style.height = "";
		container.style.position = "";
		container.style.display = "";

		const items = container.querySelectorAll(".post-card-item");
		items.forEach((item) => {
			// @ts-ignore
			item.style.position = "";
			// @ts-ignore
			item.style.top = "";
			// @ts-ignore
			item.style.left = "";
			// @ts-ignore
			item.style.width = "";
		});
	}

	function applyMasonryLayout(): void {
		const container = document.getElementById("post-list-container");
		if (!container) return;

		const enabled = container.getAttribute("data-masonry-enabled") === "true";
		if (!enabled) return;

		// 仅在 grid 模式下应用
		if (!container.classList.contains("grid-mode")) return;

		const items = Array.from(container.querySelectorAll(".post-card-item"));
		if (items.length === 0) return;

		const gap = 16;
		const columnWidth = Number.parseInt(
			container.getAttribute("data-column-width") || "280",
		);

		container.style.position = "relative";
		container.style.display = "block"; // 覆盖 grid display

		// 使用 offsetWidth 避免 transform: scale 的影响
		const containerWidth = container.offsetWidth;
		// 根据容器宽度和最小列宽动态计算列数
		const colCount = Math.max(
			1,
			Math.floor((containerWidth + gap) / (columnWidth + gap)),
		);
		const itemWidth = (containerWidth - (colCount - 1) * gap) / colCount;
		const colHeights = new Array(colCount).fill(0);

		items.forEach((item) => {
			const colIndex = colHeights.indexOf(Math.min(...colHeights));

			// @ts-ignore
			item.style.position = "absolute";
			// @ts-ignore
			item.style.width = `${itemWidth}px`;
			// @ts-ignore
			item.style.setProperty("height", "auto", "important");

			// @ts-ignore
			const height = item.offsetHeight;

			const top = colHeights[colIndex];
			const left = colIndex * (itemWidth + gap);

			// @ts-ignore
			item.style.top = `${top}px`;
			// @ts-ignore
			item.style.left = `${left}px`;

			colHeights[colIndex] += height + gap;
		});

		container.style.height = `${Math.max(...colHeights)}px`;
	}

	function applyClasses(withMasonry: boolean): void {
		postListContainer.classList.remove(
			"list-mode",
			"grid-mode",
			"post-grid-auto",
		);
		if (layout === "grid") {
			postListContainer.classList.add("grid-mode");
			postListContainer.classList.remove("flex", "flex-col");
			if (masonryEnabled) {
				postListContainer.classList.remove("post-grid-auto");
				if (withMasonry) applyMasonryLayout();
			} else {
				postListContainer.classList.add("post-grid-auto");
				if (withMasonry) resetMasonryLayout();
			}
		} else {
			postListContainer.classList.add(
				"list-mode",
				"flex",
				"flex-col",
				"gap-4",
				"md:gap-4",
			);
			postListContainer.classList.remove("post-grid-auto");
			if (withMasonry) resetMasonryLayout();
		}
	}

	if (options?.masonryOnly) {
		applyMasonryLayout();
		return;
	}

	if (options?.initial) {
		// 首屏：服务端已渲染默认布局，仅当访客偏好不同才进入此路径；禁用过渡后交换类名
		postListContainer.style.transition = "none";
		postListContainer.classList.remove(
			"list-mode",
			"grid-mode",
			"post-grid-auto",
			"flex",
			"flex-col",
			"gap-4",
			"md:gap-4",
		);
		if (layout === "grid") {
			postListContainer.classList.add("grid-mode", "post-grid-auto");
		} else {
			postListContainer.classList.add(
				"list-mode",
				"flex",
				"flex-col",
				"gap-4",
				"md:gap-4",
			);
		}
		void postListContainer.offsetHeight;
		postListContainer.style.transition = "";
		return;
	}

	const isCurrentGrid = postListContainer.classList.contains("grid-mode");
	const isCurrentList = postListContainer.classList.contains("list-mode");
	const currentLayout = isCurrentGrid ? "grid" : isCurrentList ? "list" : null;

	if (!currentLayout) {
		applyClasses(true);
		return;
	}

	if (currentLayout === layout) {
		if (layout === "grid" && masonryEnabled) {
			applyMasonryLayout();
		}
		return;
	}

	postListContainer.classList.add("layout-switching");

	setTimeout(() => {
		applyClasses(true);

		requestAnimationFrame(() => {
			postListContainer.classList.remove("layout-switching");
		});
	}, 200);
}

// is:inline 首屏脚本无法 import，构建期注入同一份实现
export const POST_LIST_LAYOUT_INLINE_SCRIPT = `window.__firedreApplyPostListLayout = ${applyPostListLayout.toString()};`;
