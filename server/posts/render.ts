import { getPlantumlConfig, getSiteConfig } from "@shared/config/runtime";
import { settingsDefaults } from "@shared/config/settings-defaults";
import type { WikiLinkResolver } from "@shared/plugins/remark-wiki-link-runtime";
// biome-ignore lint/suspicious/noShadowRestrictedNames: 沿用 mdast-util-toString 原名
import { toString } from "mdast-util-to-string";
import { visit } from "unist-util-visit";
import type { PlantUMLConfig } from "@/types/plantumlConfig";
import type { MarkdownHeading } from "../../types/posts";
import { mergeSettings } from "../settings/merge";
import { SETTING_GROUPS } from "../settings/service";
import { ISOLATE_CACHE_TTL_MS } from "../utils/isolateCache";
import { rehypeSanitizeDangerous } from "./sanitize";

type SiteConfig = ReturnType<typeof getSiteConfig>;

/** middleware 写入的 isolate 设置缓存槽（server/utils/isolateCache）；渲染链只读、不触发刷新 */
const SETTINGS_CACHE_SLOT = "middleware.settings";
const ISOLATE_CACHE_STORE = "__FIREDRE_ISOLATE_CACHES__";

interface CachedSettingsEntry {
	version: string;
	value: Record<string, Record<string, unknown>>;
	at: number;
}

export interface RenderRuntimeConfig {
	siteConfig: SiteConfig;
	plantumlConfig: PlantUMLConfig;
	/** 影响 Markdown 产物的设置指纹：变化即需重建 processor / 失效 Markdown 缓存 */
	revision: string;
}

const settingsCacheStore = globalThis as unknown as Record<
	string,
	Record<string, CachedSettingsEntry> | undefined
>;
// 按不可变配置键缓存快照（最多 8 份），不同键互不覆盖，避免单槽跨请求覆写
const resolvedRuntimes = new Map<string, RenderRuntimeConfig>();

/** 与 middleware 同源：设置版本命中且未过期才复用，否则回落运行时默认值 */
function freshSettingsEntry(): CachedSettingsEntry | undefined {
	const entry = settingsCacheStore[ISOLATE_CACHE_STORE]?.[SETTINGS_CACHE_SLOT];
	if (!entry) return undefined;
	return Date.now() - entry.at < ISOLATE_CACHE_TTL_MS ? entry : undefined;
}

/** 只取真正进入 Markdown 产物的字段，避免无关设置变化导致 processor 重建 */
function renderRevision(
	siteConfig: SiteConfig,
	plantumlConfig: PlantUMLConfig,
): string {
	return JSON.stringify([
		siteConfig.site_url,
		siteConfig.post.rehypeCallouts?.theme ?? "",
		siteConfig.imageOptimization?.noReferrerDomains ?? [],
		plantumlConfig.enable,
		plantumlConfig.server,
		plantumlConfig.lightTheme,
		plantumlConfig.darkTheme,
	]);
}

/**
 * 渲染链的运行时配置：优先使用随请求传入的 plantumlConfig，其余读 middleware 已写入的
 * isolate 设置缓存（零 D1 查询），缓存缺失/过期时以 settingsDefaults 兜底。
 * 每次返回独立配置快照，不读写跨请求覆盖的模块级可变单槽。
 */
export function getRenderRuntimeConfig(override?: {
	plantumlConfig?: PlantUMLConfig;
}): RenderRuntimeConfig {
	const entry = freshSettingsEntry();
	const cacheKey = `${entry ? `${entry.version}@${entry.at}` : "defaults"}|${JSON.stringify(override?.plantumlConfig ?? null)}`;
	const cached = resolvedRuntimes.get(cacheKey);
	if (cached) return cached;
	const settings = entry
		? mergeSettings(
				settingsDefaults as unknown as Record<string, Record<string, unknown>>,
				entry.value,
				new Set<string>(SETTING_GROUPS),
			)
		: (settingsDefaults as unknown as Record<string, unknown>);
	const siteConfig = getSiteConfig({ settings });
	const plantumlConfig =
		override?.plantumlConfig ?? getPlantumlConfig({ settings });
	const config: RenderRuntimeConfig = {
		siteConfig,
		plantumlConfig,
		revision: renderRevision(siteConfig, plantumlConfig),
	};
	resolvedRuntimes.set(cacheKey, config);
	while (resolvedRuntimes.size > 8) {
		const oldest = resolvedRuntimes.keys().next().value;
		if (oldest === undefined) break;
		resolvedRuntimes.delete(oldest);
	}
	return config;
}

// 重型 markdown 依赖链（unified + remark/rehype + markdown-preset + katex/mhchem）**不再顶层静态导入**，
// 改为 buildProcessor 内按需 `await import()`：避免它们进入 Worker 冷启动求值（曾致 CPU 超限 1102）。

export { stripMarkdown } from "./markdown";

export interface RenderedMarkdown {
	html: string;
	headings: MarkdownHeading[];
	words: number;
	minutes: number;
	excerpt: string;
	frontmatter: Record<string, unknown>;
}

export interface RenderMarkdownOptions {
	frontmatter?: Record<string, unknown>;

	resolveWikiLink?: WikiLinkResolver;

	/** 按内容特征裁剪重型插件；缺省全部启用，保持既有语义 */
	features?: MarkdownFeatureFlags;

	/** 请求级 PlantUML 配置（来自 middleware locals）；不传则从已缓存设置快照推导 */
	plantumlConfig?: PlantUMLConfig;
}

export interface MarkdownFeatureFlags {
	math?: boolean;
	callouts?: boolean;
	codeGroup?: boolean;
	diagrams?: boolean;
	github?: boolean;
}

/**
 * 从源码探测所需的 Markdown 特性（只做廉价字符串匹配，无 AST）。
 * 判断保守：命中任一可疑模式就启用，宁多算不漏渲染。
 */
export function detectMarkdownFeatures(
	source: string,
): Required<MarkdownFeatureFlags> {
	// 数学：$...$ / $$...$$（remark-math 语法）
	const math = /\$\$[\s\S]*?\$\$|\$[^$\n]+\$/.test(source);
	// 标注块：:::note / > [!NOTE]（rehype-callouts / admonition）
	const callouts =
		/^:::+|\n:::+|\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]/i.test(source);
	// 代码分组：` ```group ` 或 tab 语法
	const codeGroup = /```+\s*(?:group|tabs?)\b/i.test(source);
	// 图表：mermaid / plantuml fenced block
	const diagrams = /```+\s*(?:mermaid|plantuml|puml)\b/i.test(source);
	// GitHub 卡片：::github{repo="owner/repo"}
	const github = /::github\{/.test(source);

	return { math, callouts, codeGroup, diagrams, github };
}

function remarkReadingTimeLocal() {
	return (tree: unknown, file: { data?: Record<string, unknown> }) => {
		const textOnPage = toString(tree as never);
		// 与 Firefly remark-reading-time 相同的估算
		const words = countTextWords(textOnPage);
		const minutes = Math.max(1, Math.round(words / 200));
		const fm = (file.data?.frontmatter ?? {}) as Record<string, unknown>;
		fm.words = words;
		fm.minutes = minutes;
		file.data = { ...(file.data || {}), frontmatter: fm };
	};
}

function remarkExcerptLocal() {
	return (tree: unknown, file: { data?: Record<string, unknown> }) => {
		let excerpt = "";
		for (const node of (tree as { children?: unknown[] }).children ?? []) {
			if ((node as { type?: string }).type !== "paragraph") continue;
			excerpt = toString(node as never);
			break;
		}
		const fm = (file.data?.frontmatter ?? {}) as Record<string, unknown>;
		fm.excerpt = excerpt;
		file.data = { ...(file.data || {}), frontmatter: fm };
	};
}

function countTextWords(text: string): number {
	const trimmed = text.trim();
	if (!trimmed) return 0;
	const cjk =
		trimmed.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g)?.length ?? 0;
	const words = trimmed.split(/\s+/).filter(Boolean).length;
	return cjk + words;
}

function rehypeCollectHeadings() {
	return (tree: unknown, file: { data?: Record<string, unknown> }) => {
		const headings: MarkdownHeading[] = [];
		visit(
			tree as never,
			(node: {
				type?: string;
				tagName?: string;
				properties?: Record<string, unknown>;
			}) => {
				if (node.type !== "element" || typeof node.tagName !== "string") return;
				const m = /^h([1-6])$/.exec(node.tagName);
				if (!m) return;
				const depth = Number.parseInt(m[1], 10);
				const text = toString(node as never);
				const slug = String(node.properties?.id || "");
				headings.push({ depth, slug, text });
			},
		);
		file.data = { ...(file.data || {}), headings };
	};
}

interface PlantUmlCodeNode {
	type: string;
	lang?: string;
	value?: string;
	data?: unknown;
}

/** 与 remark-plantuml 同语义，但配置在 processor 构建时闭包固定，绝不读取全局可变配置 */
type PlantumlEncoder = typeof import("@shared/plugins/plantuml-encoder.js");

function remarkPlantumlWithConfig(
	config: PlantUMLConfig,
	{ buildUrl, encodePlantUML, injectTheme }: PlantumlEncoder,
) {
	return () => (tree: unknown) => {
		if (config.enable === false) return;
		visit(tree as never, "code", (node) => {
			const n = node as unknown as PlantUmlCodeNode;
			const lang = typeof n.lang === "string" ? n.lang.toLowerCase() : "";
			if (lang !== "plantuml" || !n.value?.trim()) return;
			const code = n.value;
			const lightSource = injectTheme(code, config.lightTheme);
			const darkSource = injectTheme(code, config.darkTheme);
			const lightUrl = buildUrl(config.server, encodePlantUML(lightSource));
			const darkUrl =
				darkSource === lightSource
					? lightUrl
					: buildUrl(config.server, encodePlantUML(darkSource));
			n.type = "plantuml";
			n.data = {
				hName: "div",
				hProperties: {
					className: ["plantuml-container"],
					"data-plantuml-light": lightUrl,
					"data-plantuml-dark": darkUrl,
					"data-plantuml-alt": code.slice(0, 200),
				},
				hChildren: [{ type: "text", value: code }],
			};
			n.value = undefined;
		});
	};
}

interface UnifiedProcessor {
	use(...args: unknown[]): UnifiedProcessor;
	process(input: { value: string; data: Record<string, unknown> }): Promise<{
		value: unknown;
		data: { frontmatter?: unknown; headings?: unknown };
	}>;
}

async function buildProcessor(
	resolveWikiLink: WikiLinkResolver | null,
	features: Required<MarkdownFeatureFlags>,
	runtime: RenderRuntimeConfig,
) {
	const { siteConfig, plantumlConfig } = runtime;
	const [
		{ unified },
		{ default: remarkParse },
		{ default: remarkGfm },
		{ default: remarkSmartypants },
		{ default: remarkRehype },
		{ default: rehypeRaw },
		{ default: rehypeStringify },
		{ sharedRemarkPlugins, sharedRehypePlugins },
		{ remarkWikiLinkRuntime },
		{ remarkPlantuml: sharedRemarkPlantuml },
		plantumlEncoder,
	] = await Promise.all([
		import("unified"),
		import("remark-parse"),
		import("remark-gfm"),
		import("remark-smartypants"),
		import("remark-rehype"),
		import("rehype-raw"),
		import("rehype-stringify"),
		import("@shared/plugins/markdown-preset.mjs"),
		import("@shared/plugins/remark-wiki-link-runtime"),
		import("@shared/plugins/remark-plantuml.js"),
		import("@shared/plugins/plantuml-encoder.js"),
	]);
	// mhchem 扩展（副作用：向 katex 注册 mhchem 宏）
	await import("katex/dist/contrib/mhchem.mjs");

	const remarkPreset = sharedRemarkPlugins({
		readingTime: remarkReadingTimeLocal,
		wikiLink: [
			remarkWikiLinkRuntime,
			{
				resolve: (contentPath: string) =>
					resolveWikiLink
						? resolveWikiLink(contentPath)
						: Promise.resolve(null),
			},
		],
		excerpt: remarkExcerptLocal,
		math: features.math,
	});
	// 将读取全局配置的共享 remarkPlantuml 替换为当前配置闭包版本
	remarkPreset.plugins = remarkPreset.plugins.map((plugin: unknown) =>
		plugin === sharedRemarkPlantuml
			? remarkPlantumlWithConfig(plantumlConfig, plantumlEncoder)
			: plugin,
	);

	return (unified() as unknown as UnifiedProcessor)
		.use(remarkParse)
		.use(remarkGfm)
		.use(remarkSmartypants)
		.use(remarkPreset)
		.use(remarkRehype, { allowDangerousHtml: true })
		.use(rehypeRaw)
		.use(rehypeSanitizeDangerous)
		.use(
			sharedRehypePlugins(siteConfig, {
				beforeAutolink: [rehypeCollectHeadings],
				features: {
					math: features.math,
					callouts: features.callouts,
					codeGroup: features.codeGroup,
					diagrams: features.diagrams,
					github: features.github,
				},
			}),
		)
		.use(rehypeStringify, { allowDangerousHtml: true });
}

// unified processor 建链成本 15–26ms；插件注册后无请求级可变状态，按身份复用。
// 无解析器（多数页面）按 5 个特性位 + 渲染设置指纹分桶；有解析器（文章
// wiki-link）解析器是模块级闭包（buildWikiLinkResolver 每次新建），用 WeakMap
// 以身份为键避免请求泄漏，桶内再按特性位 + 设置指纹分桶。
const featureKey = (features: Required<MarkdownFeatureFlags>) =>
	[
		features.math ? 1 : 0,
		features.callouts ? 1 : 0,
		features.codeGroup ? 1 : 0,
		features.diagrams ? 1 : 0,
		features.github ? 1 : 0,
	].join("");
// 设置指纹会随后台修改增加新桶，限制桶数量避免长期留存已废弃的 processor
const MAX_PROCESSOR_BUCKETS = 48;
const featureProcessors = new Map<string, Promise<UnifiedProcessor>>();
const resolverProcessors = new WeakMap<
	object,
	Map<string, Promise<UnifiedProcessor>>
>();

function rememberProcessor(
	buckets: Map<string, Promise<UnifiedProcessor>>,
	key: string,
	value: Promise<UnifiedProcessor>,
): void {
	buckets.set(key, value);
	while (buckets.size > MAX_PROCESSOR_BUCKETS) {
		const oldest = buckets.keys().next().value;
		if (oldest === undefined) break;
		buckets.delete(oldest);
	}
}

function getProcessor(
	resolveWikiLink: WikiLinkResolver | null,
	features: Required<MarkdownFeatureFlags>,
	config: RenderRuntimeConfig,
): Promise<UnifiedProcessor> {
	const key = `${featureKey(features)}::${config.revision}`;
	if (!resolveWikiLink) {
		let cached = featureProcessors.get(key);
		if (!cached) {
			const pending = buildProcessor(null, features, config);
			cached = pending.catch((error) => {
				if (featureProcessors.get(key) === cached)
					featureProcessors.delete(key);
				throw error;
			});
			rememberProcessor(featureProcessors, key, cached);
		}
		return cached;
	}
	let buckets = resolverProcessors.get(resolveWikiLink as object);
	if (!buckets) {
		buckets = new Map();
		resolverProcessors.set(resolveWikiLink as object, buckets);
	}
	let cached = buckets.get(key);
	if (!cached) {
		const pending = buildProcessor(resolveWikiLink, features, config);
		const targetBuckets = buckets;
		cached = pending.catch((error) => {
			if (targetBuckets.get(key) === cached) targetBuckets.delete(key);
			throw error;
		});
		rememberProcessor(buckets, key, cached);
	}
	return cached;
}

export async function renderMarkdown(
	content: string,
	options: RenderMarkdownOptions = {},
): Promise<RenderedMarkdown> {
	const features = {
		math: true,
		callouts: true,
		codeGroup: true,
		diagrams: true,
		github: true,
		...options.features,
	} as Required<MarkdownFeatureFlags>;
	const processor = await getProcessor(
		options.resolveWikiLink ?? null,
		features,
		getRenderRuntimeConfig(
			options.plantumlConfig
				? { plantumlConfig: options.plantumlConfig }
				: undefined,
		),
	);
	const data: Record<string, unknown> = {
		frontmatter: options.frontmatter ?? {},
	};
	const file = await processor.process({ value: content, data });
	const fm = (file.data.frontmatter ?? {}) as Record<string, unknown>;
	const headings = (file.data.headings ?? []) as MarkdownHeading[];
	return {
		html: String(file.value),
		headings,
		words: typeof fm.words === "number" ? fm.words : 0,
		minutes: typeof fm.minutes === "number" ? fm.minutes : 0,
		excerpt: typeof fm.excerpt === "string" ? fm.excerpt : "",
		frontmatter: fm,
	};
}
