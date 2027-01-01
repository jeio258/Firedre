import { settingsDefaults } from "@shared/config/settings-defaults";
import type I18nKey from "./i18nKey";

export type Translation = {
	[K in I18nKey]: string;
};

type LangMap = Record<string, Translation>;

const DEFAULT_LANG = "en";

declare global {
	interface Window {
		// Layout 注入的是当前语言的「键→文案」表（单语言全量，非语言映射）
		__FIREDRE_I18N__?: Translation;
	}
}

type CanonicalLang = "en" | "zh_cn" | "zh_tw" | "ja" | "ru" | "ko";

function canonicalLangKey(lang: string): CanonicalLang {
	const v = (lang || DEFAULT_LANG).toLowerCase().replace(/-/g, "_");
	if (v.startsWith("zh_tw")) return "zh_tw";
	if (v.startsWith("zh")) return "zh_cn";
	if (v.startsWith("ja")) return "ja";
	if (v.startsWith("ru")) return "ru";
	if (v.startsWith("ko")) return "ko";
	return "en";
}

// 服务端：预载全量词典供同步 i18n() 查询（仅 SSR 包，不进客户端首屏资源）；
// 客户端：词典唯一来源为 Layout 按最终语言注入的 __FIREDRE_I18N__，
// 内联经典脚本在 <head> 解析期同步执行，先于 deferred/module 脚本，无需轮询等待。
const maps: LangMap =
	typeof window === "undefined"
		? await (async () => {
				const [en, ja, ko, ru, zhCN, zhTW] = await Promise.all([
					import("./languages/en"),
					import("./languages/ja"),
					import("./languages/ko"),
					import("./languages/ru"),
					import("./languages/zh_CN"),
					import("./languages/zh_TW"),
				]);
				return {
					en: en.en,
					zh_cn: zhCN.zh_CN,
					zh_tw: zhTW.zh_TW,
					ja: ja.ja,
					ru: ru.ru,
					ko: ko.ko,
				};
			})()
		: {};

/** 按语言选取对应词典（供 Layout 服务端注入与客户端显式加载使用） */
export async function loadDictionary(lang: string): Promise<Translation> {
	if (typeof window === "undefined") {
		return getTranslation(lang);
	}
	switch (canonicalLangKey(lang)) {
		case "zh_cn":
			return (await import("./languages/zh_CN")).zh_CN;
		case "zh_tw":
			return (await import("./languages/zh_TW")).zh_TW;
		case "ja":
			return (await import("./languages/ja")).ja;
		case "ru":
			return (await import("./languages/ru")).ru;
		case "ko":
			return (await import("./languages/ko")).ko;
		default:
			return (await import("./languages/en")).en;
	}
}

export function getTranslation(lang: string): Translation {
	if (typeof window !== "undefined") {
		// 客户端所有语言查询统一落到当前注入词典，保证水合前后文案一致
		return window.__FIREDRE_I18N__ ?? ({} as Translation);
	}
	return maps[canonicalLangKey(lang)] || maps[DEFAULT_LANG];
}

export function i18n(key: I18nKey, lang?: string): string {
	if (typeof window !== "undefined" && window.__FIREDRE_I18N__) {
		const injected = window.__FIREDRE_I18N__;
		return injected[key] || key;
	}

	const resolvedLang = lang || settingsDefaults.basic.lang || DEFAULT_LANG;
	const value = getTranslation(resolvedLang)[key];

	// 如果当前语言没有翻译（或为空），则使用中文作为备选
	if (!value && canonicalLangKey(resolvedLang) !== "zh_cn") {
		const chineseValue = getTranslation("zh_cn")[key];
		if (chineseValue) {
			return chineseValue;
		}
	}

	return value || getTranslation(DEFAULT_LANG)[key] || key;
}
