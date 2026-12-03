/**
 * 把函数序列化成可内联到 HTML 的脚本源。
 *
 * 构建器开启 keepNames 时会在函数体内注入 `__name(fn, "fn")` 这类命名辅助调用，
 * 它们只在模块作用域存在；直接 toString() 内联会在浏览器里抛 ReferenceError。
 * 这里把这类调用剥掉，函数体本身保持原样。
 */
export function toInlineFunctionSource(
	fn: (...args: never[]) => unknown,
): string {
	return fn
		.toString()
		.replace(/\b__name2?\([^;]*?\);?/g, "")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}
