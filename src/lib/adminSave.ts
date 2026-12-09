// 顶栏「保存全部」的统一注册中心：各编辑器挂载时登记自己的保存逻辑与中文名称
import { setDraft } from "./adminDrafts";

// handler 返回 false 表示保存失败（runSaveAll 据此汇总成败）；返回 true/undefined 视为成功
export type SaveHandler = () =>
	| boolean
	| undefined
	| Promise<boolean | undefined>;

type Registration = {
	label: string;
	handler: SaveHandler;
	collect?: () => unknown;
};

// 同一视图可能登记多个保存项（如站点链接列表 + 域名），因此全部保留：
// 按 label 覆盖会让「保存全部」漏项，切换面板时也只有最后一个草稿被暂存。
const registrations: Registration[] = [];

/** 登记当前视图的保存逻辑，返回注销函数（交给 onMount 清理）。
 * collect 可选：返回可序列化草稿，供切换面板前暂存、回来后恢复。 */
export function registerSaveAll(
	label: string,
	handler: SaveHandler,
	collect?: () => unknown,
): () => void {
	const registration: Registration = { label, handler, collect };
	registrations.push(registration);
	return () => {
		const i = registrations.indexOf(registration);
		if (i >= 0) registrations.splice(i, 1);
	};
}

/** 切换面板前调用：把当前视图所有保存项的草稿暂存，避免未保存编辑丢失 */
export function persistActiveDraft(): void {
	for (const registration of registrations) {
		if (registration.collect)
			setDraft(registration.label, registration.collect());
	}
}

/** 顶栏按钮调用：执行所有已登记的保存逻辑，返回每项成败与对应面板名 */
export type SaveResult = { label: string; ok: boolean; error?: unknown };

export async function runSaveAll(): Promise<SaveResult[]> {
	const results = await Promise.all(
		registrations.map(async (registration): Promise<SaveResult> => {
			const { label, handler } = registration;
			try {
				const r = await handler();
				return { label, ok: r !== false };
			} catch (e) {
				console.error("[save-all]", label, e);
				return { label, ok: false, error: e };
			}
		}),
	);

	// 同 label 的多个 handler 合并为一条，顶栏汇总不会重复计数/重复列名。
	const merged = new Map<string, SaveResult>();
	for (const result of results) {
		const prev = merged.get(result.label);
		if (!prev) merged.set(result.label, result);
		else
			merged.set(result.label, {
				label: result.label,
				ok: prev.ok && result.ok,
				error: prev.error ?? result.error,
			});
	}
	return [...merged.values()];
}
