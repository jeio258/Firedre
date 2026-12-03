import { redactSensitive } from "@server/settings/sensitive";
import { settingsDefaults } from "@shared/config/settings-defaults";

const CLIENT_SETTING_GROUPS = [
	"basic",
	"theme",
	"panel",
	"effects",
	"mermaid",
	"expressiveCode",
	"nav",
	"post",
] as const;

const clientFlatKeys = new Set<string>();
for (const group of CLIENT_SETTING_GROUPS) {
	const fields = (settingsDefaults as Record<string, Record<string, unknown>>)[
		group
	];
	for (const key of Object.keys(fields ?? {})) clientFlatKeys.add(key);
}

/**
 * 与默认值相同的键不下发：客户端本来就带着 settingsDefaults，
 * 内联一份等值数据等于重复传输。
 */
function diffFromDefaults(value: unknown, base: unknown): unknown | undefined {
	if (Array.isArray(value) || value === null || typeof value !== "object") {
		return value === base ? undefined : value;
	}
	const baseObject = (base ?? {}) as Record<string, unknown>;
	const out: Record<string, unknown> = {};
	for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
		const diff = diffFromDefaults(child, baseObject[key]);
		if (diff !== undefined) out[key] = diff;
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

export function toClientSettings(merged: unknown): Record<string, unknown> {
	const source = (merged ?? {}) as Record<string, unknown>;
	const out: Record<string, unknown> = {};

	for (const group of CLIENT_SETTING_GROUPS) {
		out[group] = { ...((source[group] as Record<string, unknown>) ?? {}) };
	}

	for (const key of clientFlatKeys) {
		if (key in source) out[key] = source[key];
	}

	return redactSensitive(
		diffFromDefaults(out, settingsDefaults) ?? {},
	) as Record<string, unknown>;
}
