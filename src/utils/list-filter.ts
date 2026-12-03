// name/desc/tags 类字段的「包含匹配」在友链/相册/书签三处内联脚本与 BilibiliGrid 中重复，
// 收敛到一处以保证大小写与空白处理口径一致：查询词去首尾空格并小写，字段逐项小写后做 includes。
import { toInlineFunctionSource } from "@/utils/inline-script";
export function matchesText(
	haystacks: (string | undefined)[],
	query: string,
): boolean {
	const q = query.toLowerCase().trim();
	if (!q) return true;
	for (const h of haystacks) {
		if (typeof h === "string" && h.toLowerCase().includes(q)) {
			return true;
		}
	}
	return false;
}

// is:inline 脚本不进打包器、无法 import；构建期把同一份实现的源码注入到页面 <head>，
// 让三个内联脚本共用它而不是各自再抄一遍谓词（函数体不引用外部变量，minify 后仍自洽）。
export const MATCHES_TEXT_INLINE_SCRIPT = `window.__firedreMatchesText = ${toInlineFunctionSource(matchesText)};`;
