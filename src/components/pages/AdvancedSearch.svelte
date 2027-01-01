<script lang="ts">
import I18nKey from "@i18n/i18nKey";
import { i18n } from "@i18n/translation";
import { onDestroy, onMount } from "svelte";
import Icon from "@/components/common/Icon.svelte";
import type { SearchResult } from "@/global";
import { searchPostsApi } from "@/utils/search-api";

interface Props {
	title?: string;
	description?: string;
}

const { title = i18n(I18nKey.search), description = "" }: Props = $props();

let keyword = $state("");
let results = $state<SearchResult[]>([]);
let isSearching = $state(false);

const getInitialKeyword = (): string => {
	if (typeof window !== "undefined") {
		const searchParams = new URLSearchParams(window.location.search);
		return searchParams.get("q") || "";
	}
	return "";
};

let requestId = 0;

const search = async () => {
	const currentRequestId = ++requestId;
	const query = keyword.trim();
	if (!query) {
		results = [];
		isSearching = false;
		return;
	}
	isSearching = true;

	try {
		const data = await searchPostsApi(query);
		if (currentRequestId === requestId) results = data;
	} catch (error) {
		if (currentRequestId !== requestId) return;
		console.error("Search error:", error);
		results = [];
	} finally {
		if (currentRequestId === requestId) isSearching = false;
	}
};

onMount(() => {
	const initialKeyword = getInitialKeyword();
	if (initialKeyword) {
		keyword = initialKeyword;
	}
	if (keyword.trim()) {
		search();
	}
});

let debounceTimer: ReturnType<typeof setTimeout> | undefined;
const handleInput = () => {
	if (debounceTimer) clearTimeout(debounceTimer);
	debounceTimer = setTimeout(() => {
		debounceTimer = undefined;
		void search();
	}, 300);
};

onDestroy(() => {
	if (debounceTimer) clearTimeout(debounceTimer);
	// 作废在途请求，卸载后不再写状态
	requestId += 1;
});
</script>

<div class="card-base px-6 py-6 md:px-9 md:py-6 mb-4 rounded-(--radius-large)">

    <div class="mb-4">
        <div class="flex items-center gap-3 mb-3">
            <div class="h-8 w-8 rounded-lg bg-(--primary-fill) flex items-center justify-center text-(--primary-on-fill)">
                <Icon icon="material-symbols:search" class="text-[1.5rem]"></Icon>
            </div>
            <div class="text-3xl font-bold text-90">
                {title}
            </div>
        </div>
        {#if description}
            <p class="text-base text-50 leading-relaxed">
                {description}
            </p>
        {/if}
    </div>

    <div class="relative flex">
        <div class="relative flex-1">
            <div class="absolute inset-y-0 left-0 flex items-center pl-3 pointer-events-none">
                <Icon icon="material-symbols:search" class="text-2xl text-50" />
            </div>
            <input
                type="text"
                class="block w-full p-4 pl-10 text-[16px] md:text-sm bg-transparent border border-black/10 dark:border-white/10 rounded-lg focus:ring-2 focus:ring-(--primary) focus:border-(--primary) hover:border-black/20 dark:hover:border-white/20 text-75 placeholder:opacity-50 transition-colors outline-hidden"
                placeholder={i18n(I18nKey.search)}
                bind:value={keyword}
                oninput={handleInput}
            >
        </div>
    </div>
</div>

<div class="grid grid-cols-1 gap-4">

    <div>
        {#if isSearching}
            <div class="flex justify-center py-10">
                <Icon icon="svg-spinners:ring-resize" class="text-4xl text-(--primary-text)" />
            </div>
        {:else if results.length > 0}
            <div class="space-y-4">
                {#each results as result}
                    <div class="card-base p-6 block rounded-(--radius-large)">
                        <a href={result.url} class="block group">
                            <h5 class="mb-2 text-2xl font-bold tracking-tight text-90 group-hover:text-(--primary) transition-colors">
                                {@html result.meta.title}
                            </h5>
                            <p class="font-normal text-75">
                                {@html result.excerpt}
                            </p>
                        </a>
                    </div>
                {/each}
            </div>
        {:else if keyword}
            <div class="card-base p-10 text-center text-50 rounded-(--radius-large)">
                {i18n(I18nKey.searchNoResults)}
            </div>
        {:else}
             <div class="card-base p-10 text-center text-50 rounded-(--radius-large)">
                {i18n(I18nKey.searchTypeSomething)}
            </div>
        {/if}
    </div>
</div>

<style>

    :global(mark) {
        background: transparent;
        color: var(--primary);
        font-weight: 600;
        padding: 0 0.1em;
    }
</style>