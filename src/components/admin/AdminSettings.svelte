<script lang="ts">
import { settingsDefaults as defaultsJson } from "@shared/config/settings-defaults";
import { apiJson, apiJsonCached } from "@/lib/adminApi";
import { clearDraft, getDraft } from "@/lib/adminDrafts";
import { registerSaveAll } from "@/lib/adminSave";
import { invalidate } from "@/lib/adminViewCache";
import { onMountAsync } from "@/utils/svelte-mount";
import {
	CATEGORIES,
	type Field,
	GROUPS,
	type Group,
} from "./adminSettingsSchema";
import JsonEditor from "./JsonEditor.svelte";
import RecordsEditor from "./RecordsEditor.svelte";
import Switch from "./Switch.svelte";

let data = $state<Record<string, Record<string, unknown>>>({});
// 上一次加载/保存时的字段快照：对象型字段被编辑器清空后 data 里只剩空串，
// 旧对象的键只能从快照里拿到（json_patch 删键需要逐键送 null）
let baseline: Record<string, Record<string, unknown>> = {};
let loading = $state(true);
let loadError = $state("");
let saving = $state(false);
let message = $state("");
let loaded = $state(false);

let { cat = 0 }: { cat?: number } = $props();
const baseCat = $derived(typeof cat === "number" ? cat : 0);
// 顶部条点击后在本地接管分类；外部 cat 变化时旧接管自动失效（不额外跑 effect）
let picked = $state<{ base: number; idx: number } | null>(null);
const activeIdx = $derived(picked?.base === baseCat ? picked.idx : baseCat);
const activeCat = $derived(CATEGORIES[activeIdx] ?? CATEGORIES[0]);
const groups = $derived(GROUPS.filter((g) => g.category === activeCat));
// 当前选中的评论类型（独立响应式变量，供显隐逻辑直接引用）
let cmtTypeVal = $state("");

async function load() {
	try {
		const all = (await apiJsonCached("/api/settings/")) as Record<
			string,
			Record<string, unknown>
		>;
		const defaults = defaultsJson as unknown as Record<
			string,
			Record<string, unknown>
		>;
		for (const g of GROUPS) {
			const saved = all[g.key] ?? {};
			const def = defaults[g.key] ?? {};
			const merged: Record<string, unknown> = {};
			for (const f of g.fields) {
				const v = saved[f.name];
				merged[f.name] = v !== undefined ? v : def[f.name];
			}
			data[g.key] = merged;
		}
		data.nav = { ...(defaults.nav ?? {}), ...(all.nav ?? {}) };
		baseline = cloneData(data);
		cmtTypeVal = String(data.comment?.type ?? "");
	} catch {
		loadError = "设置加载失败，请刷新重试";
	}
	loading = false;
	loaded = true;
}

function cycleBool(key: string, field: string) {
	data[key][field] = !data[key][field];
	markDirty();
}

function markDirty() {
	if (!loaded) return;
	message = "有未保存的修改，请点击「保存全部」";
}

// 字段是否可见：带 cmt 标签的字段仅在该评论类型选中时显示
function isFieldVisible(field: Field, t: string = cmtTypeVal): boolean {
	if (field.hidden) return false;
	if (field.cmt) return field.cmt === t;
	return true;
}

type BlockKind = "basic" | "text" | "struct" | "switch" | "page";

const BLOCKS: { kind: BlockKind; title: string }[] = [
	{ kind: "basic", title: "基本选项" },
	{ kind: "text", title: "长文本" },
	{ kind: "struct", title: "结构化数据" },
	{ kind: "switch", title: "开关" },
	{ kind: "page", title: "页面开关" },
];

// 页面开关按存储键前缀识别（pageWidth 是数字项，不在此列）
const PAGE_KEY = /^page[A-Z]/;

function blockOf(field: Field): BlockKind {
	if (field.type === "boolean")
		return PAGE_KEY.test(field.name) ? "page" : "switch";
	if (field.type === "textarea") return "text";
	if (field.type === "json" || field.type === "records") return "struct";
	return "basic";
}

// 6 列栅格：常规项占 2 列（一行 3 个）。余 2 项 → 末两项各占 3 列；
// 余 1 项 → 末四项各占 3 列（两行 × 两个）；单件独占整行以消除空档。
function spanClass(n: number): string {
	const rem = n % 3;
	if (rem === 1) return n === 1 ? "solo" : "rem1";
	if (rem === 2) return "rem2";
	return "";
}

function blocksOf(group: Group) {
	const visible = group.fields.filter((f) => isFieldVisible(f, cmtTypeVal));
	return BLOCKS.map((b) => {
		const fields = visible.filter((f) => blockOf(f) === b.kind);
		return { ...b, fields, span: spanClass(fields.length) };
	}).filter((b) => b.fields.length > 0);
}

// 服务端用 json_patch 合并（缺失键 = 保留旧值），所以「清空」不能用删键表达，
// 必须按字段类型送一个同类型的空值去覆盖：列表送 []（数组整体替换），
// 数字框清空后是 NaN，无「空数字」可表达，回落该组默认值。
// json_patch 对「空对象」是逐键递归的无操作（RFC 7386），送 {} 会保留旧对象，
// 因此对象型字段改为把现有每个键置 null（null = 删键），才能真的落库为空对象。
// 返回 undefined 表示「空串本身就是有效值」，原样发送即可。
function emptyObjectPatch(current: unknown): Record<string, null> {
	let cur = current;
	if (typeof cur === "string") {
		try {
			cur = JSON.parse(cur);
		} catch {
			cur = undefined;
		}
	}
	const keys =
		cur && typeof cur === "object" && !Array.isArray(cur)
			? Object.keys(cur)
			: [];
	// 旧值不是可解析对象时键已不可知，补一个占位键（值 null 会被删除），
	// 让 json_patch 把非对象旧值替换成空对象而不是原样保留
	if (keys.length === 0) keys.push("__cleared");
	return Object.fromEntries(keys.map((k) => [k, null]));
}

/**
 * 对象字段清空的键全集补丁：服务端最新值与本地快照取并集后逐个置 null。
 * 多标签页并发时，其它标签页新增的键只存在于服务端最新值里；本地快照补齐历史键。
 */
function objectClearPatch(
	serverValue: unknown,
	baselineValue: unknown,
): Record<string, null> {
	return {
		...emptyObjectPatch(serverValue),
		...emptyObjectPatch(baselineValue),
	};
}

function clearedValue(group: string, field: Field, current: unknown): unknown {
	if (field.type === "json" || field.type === "records") {
		return (field.objectFields?.length ?? 0) > 0
			? emptyObjectPatch(current)
			: [];
	}
	if (field.type === "number") {
		const def = (
			defaultsJson as unknown as Record<string, Record<string, unknown>>
		)[group]?.[field.name];
		return typeof def === "number" && Number.isFinite(def) ? def : null;
	}
	return undefined;
}

// 设置值全部是 JSON 可序列化数据；用 JSON 克隆避开 $state 代理对象
function cloneData(
	src: Record<string, Record<string, unknown>>,
): Record<string, Record<string, unknown>> {
	return JSON.parse(JSON.stringify(src)) as Record<
		string,
		Record<string, unknown>
	>;
}

/** 「清空」判定：空串 / NaN；对象字段被编辑器清空后也是空串 */
function isCleared(v: unknown): boolean {
	return (
		v === "" || v == null || (typeof v === "number" && !Number.isFinite(v))
	);
}

/** 对象型字段（json/records + objectFields）清空时需逐键送 null，而非空数组 */
function isObjectField(field: Field): boolean {
	return (
		(field.type === "json" || field.type === "records") &&
		(field.objectFields?.length ?? 0) > 0
	);
}

/**
 * 保存前重新拉取该组服务端当前值：对象字段的旧键全集必须以服务端为准。
 * 多标签页并发时本地 baseline 会漏掉其它标签页新增的键，只按快照置 null 清不干净。
 * 拉取失败返回 null，降级用本地快照（不阻断本次保存）。
 */
async function fetchLatestGroup(
	group: string,
): Promise<Record<string, unknown> | null> {
	try {
		return await apiJson<Record<string, unknown>>(
			`/api/settings/?group=${encodeURIComponent(group)}`,
		);
	} catch {
		return null;
	}
}

async function save() {
	saving = true;
	message = "";
	try {
		// 只有被清空的对象型字段才需要最新服务端值；先按组并发拉取，避免串行往返
		const freshGroups = new Set<string>();
		for (const g of GROUPS) {
			const row = data[g.key];
			if (!row) continue;
			for (const f of g.fields) {
				if (!(f.name in row)) continue;
				if (isObjectField(f) && isCleared(row[f.name])) freshGroups.add(g.key);
			}
		}
		const latestByGroup = new Map<string, Record<string, unknown> | null>();
		await Promise.all(
			[...freshGroups].map(async (key) => {
				latestByGroup.set(key, await fetchLatestGroup(key));
			}),
		);

		const out: Record<string, Record<string, unknown>> = {};

		for (const g of GROUPS) {
			const payload = { ...(data[g.key] ?? {}) };
			for (const f of g.fields) {
				if (!(f.name in payload)) continue;
				const v = payload[f.name];
				// 清空（空串 / NaN）必须真的落到存储上，不能按缺失键丢弃——
				// 那样旧值会原样留在库里，用户却以为已清空
				if (isCleared(v)) {
					if (isObjectField(f)) {
						// 键全集 = 服务端最新值 ∪ 本地快照；任一来源不可解析时
						// emptyObjectPatch 会给占位键，保证 json_patch 把旧值整体替换为空对象
						payload[f.name] = clearedValue(
							g.key,
							f,
							objectClearPatch(
								latestByGroup.get(g.key)?.[f.name],
								baseline[g.key]?.[f.name],
							),
						);
						continue;
					}
					const source = v === "" ? (baseline[g.key]?.[f.name] ?? v) : v;
					const next = clearedValue(g.key, f, source);
					if (next !== undefined) payload[f.name] = next;
				}
			}
			out[g.key] = payload;
		}
		out.nav = { ...(data.nav ?? {}) };
		try {
			await apiJson("/api/settings/", {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ groups: out }),
			});
		} catch (err) {
			if (err instanceof TypeError) throw err;
			message = `保存失败：${err instanceof Error ? err.message : ""}`;
			return false;
		}
		message = `已保存 ✓ ${new Date().toLocaleTimeString()}`;
		// 以刚发出的 patch 为新快照（含对象补丁的旧键），下次清空才能继续逐键删除
		baseline = cloneData(out);
		clearDraft("站点设置");
		invalidate("/api/settings/");

		applyHueToAdmin(data.basic?.hue);
		return true;
	} catch {
		message = "网络错误，修改尚未保存";
		return false;
	} finally {
		saving = false;
	}
}

function applyHueToAdmin(hue: unknown) {
	if (typeof document === "undefined") return;

	if (hue == null || hue === "") return;
	const h = Number(hue);
	if (!Number.isFinite(h) || h < 0 || h > 360) return;
	document.documentElement.style.setProperty("--hue", String(h));
	document.body.style.background = getComputedStyle(document.documentElement)
		.getPropertyValue("--page-bg")
		.trim();
}

// 暴露给顶栏「保存全部」
onMountAsync(async () => {
	await load();
	const d = getDraft<Record<string, Record<string, unknown>>>("站点设置");
	if (d) {
		data = d;
		clearDraft("站点设置");
	}
	return registerSaveAll("站点设置", save, () => data);
});
</script>

{#snippet control(group: Group, field: Field)}
	{#if field.type === "select"}
		<select
			aria-label={field.label}
			value={(data[group.key]?.[field.name] as string) ?? ""}
			onchange={(e) => {
				const v = e.currentTarget.value;
				data[group.key][field.name] = v;
				cmtTypeVal = v;
				markDirty();
			}}
		>
			{#each field.options ?? [] as opt}
				<option value={opt.value}>{opt.label}</option>
			{/each}
		</select>
	{:else if field.type === "textarea"}
		<textarea
			aria-label={field.label}
			rows="3"
			value={(data[group.key]?.[field.name] as string) ?? ""}
			placeholder={field.placeholder}
			oninput={(e) => {
				data[group.key][field.name] = e.currentTarget.value;
				markDirty();
			}}
		></textarea>
	{:else if field.type === "json"}
		<JsonEditor
			value={data[group.key]?.[field.name]}
			placeholder={field.placeholder ?? ""}
			fieldLabel={field.label}
			onChange={(v) => {
				data[group.key][field.name] = v;
				markDirty();
			}}
		/>
	{:else if field.type === "records"}
		<RecordsEditor
			value={data[group.key]?.[field.name]}
			recordFields={field.recordFields ?? []}
			objectFields={field.objectFields ?? []}
			groupFields={field.groupFields ?? []}
			itemFields={field.itemFields ?? []}
			indent={field.indent ?? "  "}
			separator={field.separator ?? " "}
			fieldLabel={field.label}
			placeholder={field.placeholder ?? ""}
			onChange={(v) => {
				data[group.key][field.name] = v;
				markDirty();
			}}
		/>
	{:else if field.type === "password"}
		<input
			aria-label={field.label}
			type="password"
			value={(data[group.key]?.[field.name] as string) ?? ""}
			placeholder={field.placeholder}
			autocomplete="off"
			oninput={(e) => {
				data[group.key][field.name] = e.currentTarget.value;
				markDirty();
			}}
		/>
	{:else if field.type === "number"}
		<input
			aria-label={field.label}
			type="number"
			value={(data[group.key]?.[field.name] as number) ?? ""}
			oninput={(e) => {
				data[group.key][field.name] = e.currentTarget.valueAsNumber;
				markDirty();
			}}
		/>
	{:else}
		<input
			aria-label={field.label}
			type="text"
			value={(data[group.key]?.[field.name] as string) ?? ""}
			placeholder={field.placeholder}
			oninput={(e) => {
				data[group.key][field.name] = e.currentTarget.value;
				markDirty();
			}}
		/>
	{/if}
{/snippet}

<div class="ui-page">
	<div class="settings-head">
		<div class="settings-t">
			<h2 class="settings-title">站点设置</h2>
			<span class="settings-count">{activeCat} · {groups.length} 个分组</span>
		</div>
		<p class="settings-note">
			顶部切换分类，下方按组铺开该分类的全部字段；修改后点右上角「保存全部」统一生效。清空文本框会存为空字符串，清空列表/结构会存为空列表/空对象，数字项留空则回到该组默认值；开关只切换真假、下拉只选值，不存在「清空」。保存后不会保留旧值。
		</p>
		<div class="catbar">
			{#each CATEGORIES as c, i (c)}
				<button
					type="button"
					class="catbtn"
					class:on={i === activeIdx}
					onclick={() => (picked = { base: baseCat, idx: i })}
				>{c}</button>
			{/each}
		</div>
	</div>

	{#if message}
		<div class="save-msg" class:err={/失败|错误/.test(message)} role="status">{message}</div>
	{/if}

	{#if loading}
		<div class="ui-empty">加载中…</div>
	{:else if loadError}
		<div class="ui-empty">{loadError}</div>
	{:else}
		{#each groups as group (group.key)}
			<section class="card">
				<header class="cardhead">
					<h4>{group.title}</h4>
					<span class="cnt">{group.fields.filter((f) => isFieldVisible(f, cmtTypeVal)).length} 项</span>
					<code class="gkey">{group.key}</code>
				</header>
				<div class="cardbody">
					{#each blocksOf(group) as block (block.kind)}
						<div class="blk">
							<div class="blk-h">{block.title}</div>
							{#if block.kind === "switch" || block.kind === "page"}
								<div class="swgrid">
									{#each block.fields as field (field.name)}
										<label class="swrow" title={field.hint ?? field.label}>
											<span>{field.label}</span>
											<Switch
												on={data[group.key]?.[field.name] === true}
												label={field.label}
												toggle={() => cycleBool(group.key, field.name)}
											/>
										</label>
									{/each}
								</div>
							{:else if block.kind === "basic"}
								<div class="grid {block.span}">
									{#each block.fields as field (field.name)}
										<div class="fld">
											<span class="lbl" title={field.hint ?? field.label}>{field.label}</span>
											{@render control(group, field)}
										</div>
									{/each}
								</div>
							{:else}
								<div class="stack">
									{#each block.fields as field (field.name)}
										<div class="fld">
											<span class="lbl" title={field.hint ?? field.label}>{field.label}</span>
											{@render control(group, field)}
										</div>
									{/each}
								</div>
							{/if}
						</div>
					{/each}
				</div>
			</section>
		{/each}
	{/if}
</div>
