import {
	I18N_NODE_ID,
	readClientData,
} from "@shared/config/runtime/client-data";
import { settingsDefaults } from "@shared/config/settings-defaults";
import type I18nKey from "./i18nKey";

export type Translation = {
	[K in I18nKey]: string;
};

type LangMap = Record<string, Translation>;

const DEFAULT_LANG = "en";

// 客户端：使用 Layout 注入的当前语言表（六语言全量不进 bundle）；
// 服务端/Node（SSR、测试）：动态加载全部语言。
const maps: LangMap = await (async () => {
	if (typeof window !== "undefined") {
		// 词典是 <head> 里的 application/json 节点，module 脚本在其后执行，读取必命中；
		// 不再轮询等待（原来的 60×25ms 等待循环已删）。
		const injected = readClientData<Translation>(I18N_NODE_ID);
		if (injected) {
			return Object.fromEntries(
				[
					"en",
					"en_us",
					"en_gb",
					"en_au",
					"zh_cn",
					"zh_tw",
					"ja",
					"ja_jp",
					"ru",
					"ru_ru",
					"ko",
					"ko_kr",
				].map((l) => [l, injected]),
			);
		}
		return {};
	}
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
		en_us: en.en,
		en_gb: en.en,
		en_au: en.en,
		zh_cn: zhCN.zh_CN,
		zh_tw: zhTW.zh_TW,
		ja: ja.ja,
		ja_jp: ja.ja,
		ru: ru.ru,
		ru_ru: ru.ru,
		ko: ko.ko,
		ko_kr: ko.ko,
	};
})();

export function getTranslation(lang: string): Translation {
	// 浏览器分支读同一节点：读不到时返回空表，保证调用方永不拿到 undefined
	const injected =
		typeof window !== "undefined"
			? readClientData<Translation>(I18N_NODE_ID)
			: undefined;
	return (
		maps[lang.toLowerCase()] ||
		maps[DEFAULT_LANG] ||
		injected ||
		({} as Translation)
	);
}

export function i18n(key: I18nKey): string {
	const lang = (
		(settingsDefaults.basic as { lang?: string }).lang || DEFAULT_LANG
	).toLowerCase();
	const value = getTranslation(lang)[key];

	// 如果当前语言没有翻译（或为空），则使用中文作为备选
	if (!value && lang !== "zh_cn") {
		const chineseValue = getTranslation("zh_cn")[key];
		if (chineseValue) {
			return chineseValue;
		}
	}

	return value || getTranslation(DEFAULT_LANG)[key];
}
