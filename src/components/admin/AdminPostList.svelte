<script lang="ts">
import { onMount } from "svelte";
import { apiJson, apiJsonCached } from "@/lib/adminApi";
import { invalidate } from "@/lib/adminViewCache";

type PostItem = {
	slug: string;
	title: string;
	date: string;
	published: number;
	pin_order?: number;
	password?: string;
};

type ListResult = {
	posts?: PostItem[];
	total?: number;
	page?: number;
	pageSize?: number;
};

const PAGE_SIZE = 20;

let posts = $state<PostItem[]>([]);
let loading = $state(true);
let error = $state("");
let search = $state("");
let status = $state("all"); // all | published | draft
let selected = $state(new Set<string>());
let deleting = $state(false);
// 分页：服务端单页上限 200，旧版写死一次拉 200 条，文章更多时会静默截断
let page = $state(1);
let total = $state(0);
const totalPages = $derived(Math.max(1, Math.ceil(total / PAGE_SIZE)));

let fileInput = $state<HTMLInputElement | null>(null);
let importing = $state(false);
let importMsg = $state("");

async function handleImport(event: Event) {
		const input = event.currentTarget as HTMLInputElement;
		const files = Array.from(input.files || []);
		if (!files.length) return;
		importing = true;
		importMsg = "";
		try {
			const fd = new FormData();
			for (const file of files) fd.append("files", file);
			const res = await fetch("/api/import/md/", {
				method: "POST",
				body: fd,
				credentials: "same-origin",
			});
			const data = (await res.json().catch(() => null)) as
				| { imported?: number; overwritten?: number; skipped?: number; failed?: number; items?: { file: string; status: string; reason?: string }[]; message?: string }
				| null;
			if (!res.ok || !data) {
				importMsg = data?.message || "导入失败";
			} else {
				const parts = [
					`新增 ${data.imported ?? 0}`,
					`覆盖 ${data.overwritten ?? 0}`,
					`跳过 ${data.skipped ?? 0}`,
					`失败 ${data.failed ?? 0}`,
				];
				const bad = (data.items ?? []).filter((i) => i.status === "skipped" || i.status === "failed");
				importMsg = parts.join(" · ") + (bad.length ? `｜${bad.map((i) => `${i.file}: ${i.reason || i.status}`).join("；")}` : "");
				invalidate("/api/posts/");
				await load();
			}
		} catch (e) {
			importMsg = e instanceof Error ? e.message : "导入失败";
		} finally {
			importing = false;
			if (input) input.value = "";
		}
	}

async function load(nextPage = page, silent = false) {
	if (!silent) loading = true;
	error = "";
	try {
		const data = await apiJsonCached<ListResult>(
			// mine=1：非站长作者只取自己的文章（站长不受影响）；与服务端归属过滤配套
			`/api/posts/?page=${nextPage}&pageSize=${PAGE_SIZE}&mine=1`,
		);
		posts = data.posts || [];
		total = data.total ?? posts.length;
		page = data.page ?? nextPage;
	} catch {
		error = "加载失败";
		posts = [];
	}
	if (!silent) loading = false;
}

// 删除后重取当前页（静默，不闪回加载态）；当前页被删空时退回上一页，
// 否则末页删除会让用户停在空列表上
async function refreshAfterWrite() {
	await load(page, true);
	if (posts.length === 0 && page > 1)
		await load(Math.min(page - 1, totalPages), true);
}

async function remove(slug: string) {
	if (!confirm(`确定删除文章「${slug}」？此操作不可恢复。`)) return;
	if (await doDelete(slug)) await refreshAfterWrite();
}

async function doDelete(slug: string): Promise<boolean> {
	try {
		await apiJson(`/api/posts/${encodeURIComponent(slug)}/`, {
			method: "DELETE",
		});
		invalidate("/api/posts/");
		return true;
	} catch (e) {
		alert(e instanceof Error ? e.message : "删除失败");
		return false;
	}
}

async function batchDelete() {
	const list = [...selected];
	if (list.length === 0) return;
	if (!confirm(`确定删除选中的 ${list.length} 篇文章？此操作不可恢复。`))
		return;
	deleting = true;
	for (const slug of list) {
		await doDelete(slug);
	}
	selected = new Set();
	deleting = false;
	await refreshAfterWrite();
}

function toggle(slug: string) {
	if (selected.has(slug)) selected.delete(slug);
	else selected.add(slug);
	selected = new Set(selected);
}

function toggleAll() {
	selected =
		filtered.length > 0 && selected.size === filtered.length
			? new Set()
			: new Set(filtered.map((p) => p.slug));
	selected = new Set(selected);
}

onMount(load);

let filtered = $derived(
	posts.filter((p) => {
		const hitSearch =
			!search ||
			p.title.toLowerCase().includes(search.toLowerCase()) ||
			p.slug.toLowerCase().includes(search.toLowerCase());
		const hitStatus =
			status === "all" ||
			(status === "published" ? p.published === 1 : p.published === 0);
		return hitSearch && hitStatus;
	}),
);
let publishedCount = $derived(posts.filter((p) => p.published === 1).length);
let draftCount = $derived(posts.length - publishedCount);
</script>

<div class="ui-page">
	<div class="ui-head">
		<div>
			<h2 class="ui-title">文章管理</h2>
			<p class="ui-sub">
				共 <b>{total}</b> 篇 · 第 <b>{page}</b>/<b>{totalPages}</b> 页 · 本页已发布 <b>{publishedCount}</b> · 本页草稿 <b>{draftCount}</b>
				{#if selected.size > 0}· 已选 {selected.size}{/if}
			</p>
		</div>
		<div class="ui-acts">
			<button class="ui-btn" onclick={() => fileInput?.click()} disabled={importing}>
				{importing ? "导入中…" : "导入 Markdown"}
			</button>
			<input
				bind:this={fileInput}
				type="file"
				accept=".md,.zip"
				multiple
				hidden
				onchange={handleImport}
			/>
			<a class="ui-btn" href="/api/export/zip/" download>导出全部（.zip）</a>
			<a class="ui-btn ui-btn-primary" href="/admin/posts/new/">新建文章</a>
		</div>
	</div>

	{#if importMsg}
		<p class="ui-sub" style="margin: 0 0 .5rem">{importMsg}</p>
	{/if}

	<div class="ui-card">
		<div class="ui-card-h">
			<span>文章列表</span>
			<div class="ui-acts">
				{#if selected.size > 0}
					<button
						class="ui-btn ui-btn-sm"
						onclick={batchDelete}
						disabled={deleting}
					>
						{deleting ? "删除中…" : `删除选中 (${selected.size})`}
					</button>
				{/if}
			</div>
		</div>

		<div class="ui-card-b">
			<div class="ui-grid">
				<div class="ui-field">
					<label class="ui-label" for="post-status">状态</label>
					<select
						id="post-status"
						class="ui-select"
						aria-label="筛选文章状态"
						bind:value={status}
					>
						<option value="all">全部状态</option>
						<option value="published">已发布</option>
						<option value="draft">草稿</option>
					</select>
				</div>
				<div class="ui-field">
					<label class="ui-label" for="post-search">搜索</label>
					<input
						id="post-search"
						class="ui-input"
						type="search"
						aria-label="搜索文章"
						placeholder="搜索文章…"
						bind:value={search}
					/>
				</div>
			</div>
		</div>

		{#if loading}
			<div class="ui-empty">加载中…</div>
		{:else if error}
			<div class="ui-empty">{error}</div>
		{:else if filtered.length === 0}
			<div class="ui-empty">暂无文章</div>
		{:else}
			<table class="ui-table">
				<thead>
					<tr>
						<th>
							<input
								type="checkbox"
								aria-label="全选文章"
								checked={filtered.length > 0 &&
									selected.size === filtered.length}
								onchange={toggleAll}
							/>
						</th>
						<th>标题</th>
						<th>状态</th>
						<th>操作</th>
					</tr>
				</thead>
				<tbody>
					{#each filtered as post (post.slug)}
						<tr>
							<td>
								<input
									type="checkbox"
									aria-label={`选择文章：${post.title}`}
									checked={selected.has(post.slug)}
									onchange={() => toggle(post.slug)}
								/>
							</td>
							<td>
								<div>{post.title}</div>
								<div class="ui-sub">{post.date} · {post.slug}</div>
							</td>
							<td>
								<div class="ui-acts">
									{#if post.pin_order}<span class="ui-badge ui-badge-warn">置顶</span>{/if}
									{#if post.password}<span class="ui-badge">加密</span>{/if}
									<span class="ui-badge">{post.published === 1 ? "已发布" : "草稿"}</span>
								</div>
							</td>
							<td>
								<div class="ui-acts">
									<a class="ui-btn ui-btn-sm ui-btn-ghost" href={`/admin/posts/edit/${encodeURIComponent(post.slug)}/`}>编辑</a>
									<a class="ui-btn ui-btn-sm ui-btn-ghost" href={`/api/export/md/${encodeURIComponent(post.slug)}/`} download>导出</a>
									<button class="ui-btn ui-btn-sm ui-btn-ghost" onclick={() => remove(post.slug)}>删除</button>
								</div>
							</td>
						</tr>
					{/each}
				</tbody>
			</table>
		{/if}

		{#if !loading && !error && totalPages > 1}
			<div class="ui-card-b">
				<div class="ui-acts">
					<button
						class="ui-btn ui-btn-sm"
						disabled={page <= 1 || loading}
						onclick={() => load(page - 1)}
					>
						上一页
					</button>
					<span class="ui-sub">{page} / {totalPages}</span>
					<button
						class="ui-btn ui-btn-sm"
						disabled={page >= totalPages || loading}
						onclick={() => load(page + 1)}
					>
						下一页
					</button>
				</div>
			</div>
		{/if}
	</div>
</div>
