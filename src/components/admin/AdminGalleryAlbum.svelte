<script lang="ts">
import { onMount } from "svelte";
import { apiJson } from "@/lib/adminApi";
import { registerSaveAll } from "@/lib/adminSave";
import { invalidate } from "@/lib/adminViewCache";
import Switch from "./Switch.svelte";

let { slug = "" } = $props();

let isNew = $derived(slug === "");

let loaded = $state(false);
let loadError = $state("");
let saving = $state(false);
let message = $state("");

let newSlug = $state("");

let hadEncrypted = $state(false);
// 以加载到的原始 frontmatter 为底合并保存，避免冲掉表单外的字段
let originalFm: Record<string, unknown> | null = null;
// 相册正文随 frontmatter 一起回写，编辑时需原样带上
let originalContent = "";

let formTitle = $state("");
let formDate = $state("");
let formLocation = $state("");
let formTags = $state("");
let formCover = $state("");
let formDesc = $state("");

let photosText = $state("");
// 照片元数据表单模型：poster（视频封面）与 date 必须可编辑并原样回写，
// 否则保存相册时这两项会被「每行一个 URL」的文本列表冲掉
type AlbumPhotoForm = {
	url: string;
	type?: string;
	poster: string;
	date: string;
};
let photos: AlbumPhotoForm[] = $state([]);

let hasPassword = $state(false);
let passwordInput = $state("");
let passwordMsg = $state("");
let passwordSaving = $state(false);

let imgbedEnabled = $state(false);
let imgbedEndpoint = $state("");
let imgbedToken = $state("");
let imgbedDir = $state("");
let imgbedSaving = $state(false);
let imgbedTesting = $state(false);
let imgbedMsg = $state("");
let imgbedTestMsg = $state("");
let imgbedFetching = $state(false);

type UploadStatus = "pending" | "uploading" | "done" | "error";
type UploadItem = {
	id: number;
	file: File;
	status: UploadStatus;
	progress: number;
	error: string;
};
let uploadOpen = $state(false);
let uploading = $state(false);
let uploadQueue: UploadItem[] = $state([]);
let uploadIdSeq = 0;
let fileInput: HTMLInputElement | null = $state(null);

let uploadBig = $derived(
	uploadQueue.length > 3 ||
		uploadQueue.some((i) => i.file.size > 8 * 1024 * 1024),
);
let uploadDone = $derived(
	uploadQueue.filter((i) => i.status === "done").length,
);
let uploadCurrent = $derived(
	uploadQueue.find((i) => i.status === "uploading")?.file.name ?? "",
);
let uploadPercent = $derived(
	uploadQueue.length
		? Math.round(
				uploadQueue.reduce(
					(sum, i) =>
						sum +
						(i.status === "done"
							? 100
							: i.status === "uploading"
								? i.progress
								: 0),
					0,
				) / uploadQueue.length,
			)
		: 0,
);

function parsePhotosText(text: string) {
	return text
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean)
		.map((line) => {
			const [url, ...rest] = line.split(/\s+/);
			const meta = rest[0] || "";
			return {
				url,
				type: meta === "video" || meta === "image" ? meta : undefined,
			};
		});
}

function photosToText(list: Array<{ url: string; type?: string }>) {
	return list.map((p) => (p.type ? `${p.url} ${p.type}` : p.url)).join("\n");
}

function toPhotoForm(raw: unknown): AlbumPhotoForm | null {
	if (!raw || typeof raw !== "object") return null;
	const record = raw as Record<string, unknown>;
	const url = String(record.url ?? "").trim();
	if (!url) return null;
	return {
		url,
		type:
			record.type === "video" || record.type === "image"
				? record.type
				: undefined,
		poster: record.poster ? String(record.poster) : "",
		date: record.date ? String(record.date) : "",
	};
}

// 文本列表只承载 url + type：poster/date 按 url 从上一次列表对齐保留，
// 因此改文本、追加新图都不会冲掉已填的封面图与日期
function mergePhotos(
	next: Array<{ url: string; type?: string }>,
	prev: AlbumPhotoForm[],
): AlbumPhotoForm[] {
	const used = new Set<number>();
	return next.map((item) => {
		const index = prev.findIndex((p, i) => !used.has(i) && p.url === item.url);
		if (index < 0)
			return { url: item.url, type: item.type, poster: "", date: "" };
		used.add(index);
		return { ...prev[index], url: item.url, type: item.type };
	});
}

// 只提交真实存在的照片字段：空值不写，避免把可选元数据写成空串
function buildPhotosPayload() {
	const out: Array<Record<string, string>> = [];
	for (const photo of photos) {
		const url = photo.url.trim();
		if (!url) continue;
		const item: Record<string, string> = { url };
		if (photo.type === "video" || photo.type === "image")
			item.type = photo.type;
		const poster = photo.poster.trim();
		if (poster) item.poster = poster;
		const date = photo.date.trim();
		if (date) item.date = date;
		out.push(item);
	}
	return out;
}

async function loadImgbedStatus() {
	try {
		const data = await apiJson<{
			imgbedEnabled?: boolean;
			imgbedEndpoint?: string;
			imgbedToken?: string;
			imgbedDir?: string;
		}>("/api/settings/?group=gallery");
		imgbedEnabled = data.imgbedEnabled === true;
		imgbedEndpoint = data.imgbedEndpoint ?? "";
		imgbedToken = data.imgbedToken ?? "";
		imgbedDir = data.imgbedDir ?? "";
	} catch {
		// 读取失败保持默认状态
	}
}

async function saveImgbed() {
	imgbedSaving = true;
	imgbedMsg = "";
	imgbedTestMsg = "";
	try {
		await apiJson("/api/settings/", {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				group: "gallery",
				data: {
					imgbedEnabled: true,
					imgbedEndpoint: imgbedEndpoint.trim(),
					imgbedToken: imgbedToken.trim(),
					imgbedDir: imgbedDir.trim(),
				},
			}),
		});
		invalidate("/api/settings/");
		imgbedEnabled = true;
		imgbedMsg = "已保存并启用图床 API";
	} catch (err) {
		imgbedMsg = err instanceof Error ? err.message : "网络错误";
	} finally {
		imgbedSaving = false;
	}
}

async function disableImgbed() {
	imgbedSaving = true;
	imgbedMsg = "";
	try {
		await apiJson("/api/settings/", {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				group: "gallery",
				data: { imgbedEnabled: false },
			}),
		});
		invalidate("/api/settings/");
		imgbedEnabled = false;
		imgbedMsg = "已禁用图床 API";
	} catch (err) {
		imgbedMsg = err instanceof Error ? err.message : "网络错误";
	} finally {
		imgbedSaving = false;
	}
}

async function testImgbed() {
	imgbedTesting = true;
	imgbedTestMsg = "";
	try {
		const data = await apiJson<{ count?: number }>(
			"/api/gallery/imgbed-test/",
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					endpoint: imgbedEndpoint.trim(),
					token: imgbedToken.trim(),
					dir: imgbedDir.trim(),
				}),
			},
		);
		imgbedTestMsg = `已连接 · 图床内 ${data.count ?? 0} 个文件`;
	} catch (err) {
		imgbedTestMsg = err instanceof Error ? err.message : "网络错误";
	} finally {
		imgbedTesting = false;
	}
}

function appendPhoto(url: string, type?: string) {
	if (!url) return;
	const line = type ? `${url} ${type}` : url;
	photosText = photosText.trim()
		? `${photosText.replace(/\s+$/, "")}\n${line}`
		: line;
	photos = mergePhotos(parsePhotosText(photosText), photos);
}

// 文本列表是照片顺序/增删的编辑入口，元数据由 mergePhotos 对齐保留
function onPhotosTextInput(event: Event) {
	photosText = (event.currentTarget as HTMLTextAreaElement).value;
	photos = mergePhotos(parsePhotosText(photosText), photos);
}

function openUpload() {
	uploadQueue = [];
	uploadOpen = true;
}

function closeUpload() {
	if (uploading) return;
	uploadOpen = false;
	uploadQueue = [];
}

function onPickFiles(e: Event) {
	const input = e.currentTarget as HTMLInputElement;
	const files = Array.from(input.files ?? []);
	input.value = "";
	if (!files.length) return;
	for (const file of files) {
		uploadQueue.push({
			id: ++uploadIdSeq,
			file,
			status: "pending",
			progress: 0,
			error: "",
		});
	}
	if (!uploading) void runUploadQueue();
}

function uploadOne(item: UploadItem): Promise<{ url: string; type?: string }> {
	return new Promise((resolve, reject) => {
		const xhr = new XMLHttpRequest();
		const fd = new FormData();
		fd.append("file", item.file);
		xhr.open("POST", `/api/gallery/${encodeURIComponent(slug)}/photos/`);
		xhr.upload.onprogress = (e) => {
			if (e.lengthComputable)
				item.progress = Math.round((e.loaded / e.total) * 100);
		};
		xhr.onload = () => {
			if (xhr.status >= 200 && xhr.status < 300) {
				try {
					const data = JSON.parse(xhr.responseText) as {
						url?: string;
						type?: string;
					};
					if (!data.url) {
						reject(new Error("上传响应缺少 url"));
						return;
					}
					resolve({ url: data.url, type: data.type });
				} catch {
					reject(new Error("上传响应解析失败"));
				}
			} else {
				let msg = `上传失败（HTTP ${xhr.status}）`;
				try {
					const data = JSON.parse(xhr.responseText) as {
						message?: string;
						error?: string;
					};
					if (data?.message) msg = data.message;
					else if (data?.error) msg = data.error;
				} catch {
					// 非 JSON 响应体，保留 HTTP 状态提示
				}
				reject(new Error(msg));
			}
		};
		xhr.onerror = () => reject(new Error("网络错误"));
		xhr.send(fd);
	});
}

async function runUploadQueue() {
	uploading = true;
	try {
		for (const item of uploadQueue) {
			if (item.status !== "pending") continue;
			item.status = "uploading";
			item.progress = 0;
			try {
				const res = await uploadOne(item);
				item.status = "done";
				appendPhoto(res.url, res.type);
				await save();
			} catch (err) {
				item.status = "error";
				item.error = err instanceof Error ? err.message : "网络错误";
			}
		}
	} finally {
		uploading = false;
	}
}

type ImgbedPhoto = {
	url: string;
	type?: string;
	poster?: string;
	date?: string;
};

async function fetchFromImgbed() {
	imgbedFetching = true;
	imgbedMsg = "";
	const targetSlug = (isNew ? newSlug.trim() : slug).trim();
	if (!targetSlug) {
		imgbedMsg = "请先填写相册 slug，再拉取图床图片";
		imgbedFetching = false;
		return;
	}
	try {
		const data = await apiJson<{ count?: number; photos?: ImgbedPhoto[] }>(
			`/api/gallery/${encodeURIComponent(targetSlug)}/imgbed/photos/`,
			{ method: "POST" },
		);
		// 后端已把照片写进相册；新建态 slug 仍为空时 load() 会跳过详情，
		// 因此这里直接用返回体回填，避免紧接着的保存把照片清空。
		let list: ImgbedPhoto[] | null = Array.isArray(data.photos)
			? data.photos
			: null;
		if (!list) {
			const detail = await apiJson<{
				frontmatter?: Record<string, unknown>;
			}>(`/api/gallery/${encodeURIComponent(targetSlug)}/`);
			const rawPhotos = detail?.frontmatter?.photos;
			list = Array.isArray(rawPhotos) ? (rawPhotos as ImgbedPhoto[]) : [];
		}
		photos = list.map(toPhotoForm).filter((p): p is AlbumPhotoForm => !!p);
		photosText = photosToText(photos);
		imgbedMsg = `已从图床获取 ${data.count ?? photos.length} 张图片`;
	} catch (err) {
		imgbedMsg = err instanceof Error ? err.message : "网络错误";
	} finally {
		imgbedFetching = false;
	}
}

async function loadPasswordState() {
	// 新建态没有 slug，空段会被路由过滤，请求会落到错误的位置
	if (isNew || !slug) return;
	try {
		const data = await apiJson<{ hasPassword?: boolean }>(
			`/api/gallery/${encodeURIComponent(slug)}/password/`,
		);
		hasPassword = !!data.hasPassword;
	} catch {
		// 读取失败保持默认未设置状态
	}
}

async function savePassword() {
	if (isNew || !slug) return;
	passwordSaving = true;
	passwordMsg = "";
	try {
		const data = await apiJson<{ hasPassword?: boolean }>(
			`/api/gallery/${encodeURIComponent(slug)}/password/`,
			{
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ password: passwordInput }),
			},
		);
		hasPassword = !!data.hasPassword;
		// 后端在明文口令为空时会同时清掉 encrypted 标记，前端状态需跟上
		if (!hasPassword) hadEncrypted = false;
		passwordInput = "";
		passwordMsg = hasPassword ? "已设置相册密码" : "已清除相册密码";
	} catch (err) {
		passwordMsg = err instanceof Error ? err.message : "网络错误";
	} finally {
		passwordSaving = false;
	}
}

async function clearPassword() {
	if (isNew || !slug) return;
	passwordSaving = true;
	passwordMsg = "";
	try {
		await apiJson(`/api/gallery/${encodeURIComponent(slug)}/password/`, {
			method: "DELETE",
		});
		hasPassword = false;
		hadEncrypted = false;
		passwordInput = "";
		passwordMsg = "已清除相册密码";
	} catch (err) {
		passwordMsg = err instanceof Error ? err.message : "网络错误";
	} finally {
		passwordSaving = false;
	}
}

function extractContent(source: string | undefined) {
	if (!source) return "";
	const match = source.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n?([\s\S]*)$/);
	return match ? match[1] : "";
}

async function load() {
	loadError = "";
	if (!isNew) {
		try {
			const data = await apiJson<{
				frontmatter?: Record<string, unknown>;
				source?: string;
			}>(`/api/gallery/${encodeURIComponent(slug)}/`);
			const fm = data?.frontmatter || {};
			// 口令由密码接口单独管理，回传会触发后端重复写入
			const baseFm = { ...fm };
			delete baseFm.password;
			originalFm = baseFm;
			originalContent = extractContent(data?.source);
			formTitle = String(fm.title || "");
			formDate = String(fm.date || "");
			formLocation = String(fm.location || "");
			formTags = Array.isArray(fm.tags) ? fm.tags.join(", ") : "";
			formCover = String(fm.cover || "");
			formDesc = String(fm.desc || "");
			hadEncrypted = fm.encrypted === true;
			photos = Array.isArray(fm.photos)
				? fm.photos.map(toPhotoForm).filter((p): p is AlbumPhotoForm => !!p)
				: [];
			photosText = photosToText(photos);
		} catch (err) {
			loadError = err instanceof TypeError ? "网络错误" : "加载失败";
			message = loadError;
		}
	}
	loaded = true;
	loadPasswordState();
	loadImgbedStatus();
}

function buildFrontmatter() {
	// 以加载到的 frontmatter 为底合并，避免冲掉表单外的字段（source/webdav/comment 等）
	const fm: Record<string, unknown> = { ...(originalFm ?? {}) };
	// source 只在新建时标记；编辑已有相册时保留原值（图床/WebDAV 来源不被改写）
	if (isNew) fm.source = "local";
	if (formTitle.trim()) fm.title = formTitle.trim();
	else delete fm.title;
	if (formDate.trim()) fm.date = formDate.trim();
	else delete fm.date;
	if (formLocation.trim()) fm.location = formLocation.trim();
	else delete fm.location;
	if (formCover.trim()) fm.cover = formCover.trim();
	else delete fm.cover;
	if (formDesc.trim()) fm.desc = formDesc.trim();
	else delete fm.desc;
	const tags = formTags
		.split(/[,，]/)
		.map((t) => t.trim())
		.filter(Boolean);
	if (tags.length) fm.tags = tags;
	else delete fm.tags;
	fm.photos = buildPhotosPayload();
	if (hasPassword || hadEncrypted) fm.encrypted = true;
	else delete fm.encrypted;
	return fm;
}

async function save() {
	if (!loaded || loadError) {
		message = "相册加载失败，请重试后再保存";
		return false;
	}
	saving = true;
	message = "";
	let targetSlug = slug;
	if (isNew) {
		targetSlug = newSlug.trim();
		if (!targetSlug) {
			message = "请填写相册 slug";
			saving = false;
			return false;
		}
	}
	const fm = buildFrontmatter();
	try {
		const payload: { frontmatter: Record<string, unknown>; content?: string } =
			{ frontmatter: fm };
		// 新建时后端默认空正文；编辑时只回写加载到的原始正文
		if (!isNew && originalContent) payload.content = originalContent;
		await apiJson(`/api/gallery/${encodeURIComponent(targetSlug)}/`, {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(payload),
		});
		if (isNew) {
			window.location.href = `/admin/gallery/${encodeURIComponent(targetSlug)}/`;
			return true;
		}
		originalFm = fm;
		message = "已保存";
		return true;
	} catch (err) {
		message = err instanceof Error ? err.message : "网络错误";
		return false;
	} finally {
		saving = false;
	}
}

async function removeAlbum() {
	if (!confirm(`确定删除相册「${slug}」？此操作不可恢复。`)) return;
	saving = true;
	try {
		await apiJson(`/api/gallery/${encodeURIComponent(slug)}/`, {
			method: "DELETE",
		});
		window.location.href = "/admin/gallery/";
		return;
	} catch (err) {
		message = err instanceof TypeError ? "网络错误" : "删除失败";
	} finally {
		saving = false;
	}
}

onMount(() => {
	load();
	return registerSaveAll("相册", save);
});
</script>

<div class="ui-page">
	<div class="ui-head">
		<div>
			<h2 class="ui-title">{isNew ? "创建相册" : `相册：${slug}`}</h2>
			<p class="ui-sub">
				<a href="/admin/gallery/">← 返回相册列表</a>{#if message} · {message}{/if}
			</p>
		</div>
		<div class="ui-acts">
			{#if !isNew}
				<button class="ui-btn" onclick={removeAlbum} disabled={saving}>删除相册</button>
			{/if}
			<button class="ui-btn ui-btn-primary" onclick={save} disabled={saving}>
				{saving ? "保存中…" : isNew ? "创建" : "保存"}
			</button>
		</div>
	</div>

	{#if loaded}

			<section class="ui-card">
				<div class="ui-card-h">相册信息<span class="ui-sub">名称与访问路径必填</span></div>
				<div class="ui-card-b">
					<div class="stack-fields">
						<div class="ui-grid">
							<label class="ui-field">
								<span class="ui-label">名称</span>
								<input class="ui-input" type="text" bind:value={formTitle} placeholder="相册标题" autocomplete="off" />
							</label>
							<label class="ui-field">
								<span class="ui-label">封面备注</span>
								<input class="ui-input" type="text" bind:value={formCover} placeholder="封面图片地址（可选）" autocomplete="off" />
							</label>
							<label class="ui-field">
								<span class="ui-label">日期</span>
								<input class="ui-input" type="text" bind:value={formDate} placeholder="如 2026-08-31" autocomplete="off" />
							</label>
							<label class="ui-field">
								<span class="ui-label">地点</span>
								<input class="ui-input" type="text" bind:value={formLocation} placeholder="如 杭州市" autocomplete="off" />
							</label>
							<label class="ui-field">
								<span class="ui-label">标签（逗号分隔）</span>
								<input class="ui-input" type="text" bind:value={formTags} placeholder="如 旅行, 风景" autocomplete="off" />
							</label>
							<label class="ui-field">
								<span class="ui-label">访问路径（slug）</span>
								{#if isNew}
									<input class="ui-input" type="text" bind:value={newSlug} placeholder="english-slug" autocomplete="off" />
								{:else}
									<input class="ui-input" type="text" value={slug} disabled />
								{/if}
							</label>
							<label class="ui-field" style="grid-column:1/-1">
								<span class="ui-label">描述</span>
								<textarea class="ga-area" rows="3" bind:value={formDesc} placeholder="相册描述（可选）"></textarea>
							</label>
							<label class="check-line" style="grid-column:1/-1">
								<Switch on={hadEncrypted} label="加密相册" toggle={() => (hadEncrypted = !hadEncrypted)} />
								<span class="check-text">加密相册</span>
							</label>
						</div>
					</div>
				</div>
			</section>

		<section class="ui-card">
			<div class="ui-card-h">
				图床 API
				{#if imgbedEnabled}
					<span class="ui-badge">已启用</span>
				{:else if imgbedEndpoint && imgbedToken}
					<span class="ui-badge">已配置</span>
				{:else}
					<span class="ui-badge ui-badge-warn">未配置</span>
				{/if}
			</div>
			<div class="ui-card-b">
				<div class="ui-grid imgbed-grid">
					<label class="ui-field">
						<span class="ui-label">API 端点</span>
						<input class="ui-input" type="text" bind:value={imgbedEndpoint} placeholder="https://…" autocomplete="off" />
					</label>
					<label class="ui-field">
						<span class="ui-label">密钥 Token</span>
						<input class="ui-input" type="password" bind:value={imgbedToken} autocomplete="new-password" />
					</label>
					<label class="ui-field">
						<span class="ui-label">目录</span>
						<input class="ui-input" type="text" bind:value={imgbedDir} placeholder="album" autocomplete="off" />
					</label>
				</div>
				<div class="ga-row-flex">
					<button class="ui-btn" onclick={testImgbed} disabled={imgbedTesting}>
						{imgbedTesting ? "测试中…" : "测试连接"}
					</button>
					<button class="ui-btn ui-btn-primary" onclick={saveImgbed} disabled={imgbedSaving}>
						{imgbedSaving ? "保存中…" : "保存并启用"}
					</button>
					{#if imgbedEnabled}
						<button class="ui-btn ui-btn-ghost" onclick={disableImgbed} disabled={imgbedSaving}>禁用</button>
					{/if}
				</div>
				{#if imgbedMsg}
					<p class="ui-sub">{imgbedMsg}</p>
				{/if}
				{#if imgbedTestMsg}
					<p class="ui-sub">{imgbedTestMsg}</p>
				{/if}
			</div>
		</section>
		<section class="ui-card">
					<div class="ui-card-h card-h-up">
						照片
						<span class="ui-sub">点击可预览</span>
						<button
							class="ui-btn ui-btn-sm ui-btn-primary up-btn"
							onclick={openUpload}
							disabled={isNew}
							title={isNew ? "先保存相册再上传" : "上传到 R2"}
						>上传</button>
					</div>
					<div class="ui-card-b">
						{#if photos.length}
							<div class="photo-grid">
								{#each photos as p}
									<div
										class="photo-tile"
										style={p.url ? `background-image:url('${p.url}')` : ""}
									>
										{#if p.type === "video"}<span class="ui-badge tile-tag">视频</span>{/if}
									</div>
								{/each}
							</div>
							<div class="ui-grid">
								{#each photos as photo, index (index)}
									<div class="ui-field" style="grid-column:1/-1">
										<span class="ui-label">#{index + 1} 照片元数据 · {photo.url}</span>
										<div class="ui-grid">
											<label class="ui-field">
												<span class="ui-label">封面图 poster（视频封面，可选）</span>
												<input class="ui-input" type="text" bind:value={photo.poster} placeholder="封面图地址" autocomplete="off" />
											</label>
											<label class="ui-field">
												<span class="ui-label">日期</span>
												<input class="ui-input" type="text" bind:value={photo.date} placeholder="如 2026-08-31" autocomplete="off" />
											</label>
										</div>
									</div>
								{/each}
							</div>
						{:else}
							<div class="ui-empty">暂无照片，在下方粘贴图片地址或从图床获取</div>
						{/if}
						<label class="ui-field ga-field-wide">
							<span class="ui-label">照片列表（每行一个 URL，可选 type）</span>
							<textarea class="ga-area" rows="6" value={photosText} oninput={onPhotosTextInput} placeholder={"https://…/1.jpg\nhttps://…/2.jpg video"}></textarea>
						</label>
						{#if imgbedEnabled}
							<div class="ga-row-flex">
								<span class="ui-sub">
									图床：{imgbedEndpoint || "（未设置端点）"} ｜ 目录：{imgbedDir || "（根目录）"}
								</span>
								<button class="ui-btn ui-btn-primary" onclick={fetchFromImgbed} disabled={imgbedFetching}>
									{imgbedFetching ? "拉取中…" : "从图床获取图片"}
								</button>
							</div>
						{:else}
							<p class="ui-sub">
								图床 API 未启用，可在上方「图床 API」卡配置端点与密钥并启用。
							</p>
						{/if}
						{#if imgbedMsg}
							<p class="ui-sub">{imgbedMsg}</p>
						{/if}
					</div>
				</section>
		{#if !isNew}
		<section class="ui-card">
					<div class="ui-card-h">访问密码</div>
					<div class="ui-card-b">
						<label class="ui-field ga-field-tall">
							<span class="ui-label">相册访问密码（存 D1，不写入文件）</span>
							<div class="ga-row-flex">
								<input class="ui-input" type="password" bind:value={passwordInput} placeholder={hasPassword ? "已设置密码，输入新密码可修改" : "设置访问密码"} autocomplete="off" />
								<button class="ui-btn ui-btn-primary" onclick={savePassword} disabled={passwordSaving}>
									{passwordSaving ? "保存中…" : "保存密码"}
								</button>
								{#if hasPassword}
									<button class="ui-btn ui-btn-ghost" onclick={clearPassword} disabled={passwordSaving}>清除密码</button>
								{/if}
							</div>
						</label>
						{#if passwordMsg}
							<p class="ui-sub">{passwordMsg}</p>
						{/if}
					</div>
				</section>
		{/if}
	{:else}
		<div class="ui-card"><div class="ui-empty">{message || "加载中…"}</div></div>
	{/if}
</div>

{#if uploadOpen}
	<div class="modal-mask" role="presentation">
		<div class="modal-panel" role="dialog" aria-modal="true" aria-label="上传到 R2">
			<div class="modal-head">
				<span>上传到 R2{#if uploadQueue.length} · {uploadQueue.length} 个文件{/if}</span>
				<button class="ui-btn ui-btn-sm" onclick={closeUpload} disabled={uploading}>关闭</button>
			</div>
			<div class="modal-body">
				{#each uploadQueue as item (item.id)}
					<div class="up-row">
						<div class="up-thumb"></div>
						<div class="up-main">
							<span class="up-name">{item.file.name}</span>
							{#if item.status === "uploading"}
								<div class="up-bar"><div class="up-bar-fill" style={`width:${item.progress}%`}></div></div>
							{:else if item.status === "done"}
								<span class="ui-badge">已完成</span>
							{:else if item.status === "error"}
								<span class="ui-badge ui-badge-warn up-err">{item.error}</span>
							{:else}
								<span class="ui-sub">等待上传</span>
							{/if}
						</div>
					</div>
				{/each}
				{#if !uploadQueue.length}
					<div class="ui-empty">尚未选择文件</div>
				{/if}
			</div>
			<div class="modal-foot">
				<button class="ui-btn" onclick={() => fileInput?.click()} disabled={uploading}>继续添加</button>
				<button class="ui-btn ui-btn-primary" onclick={closeUpload} disabled={uploading}>完成</button>
			</div>
		</div>
	</div>
{/if}

{#if uploading && uploadBig}
	<div class="up-fixed" role="status">
		<span class="up-fixed-text">{uploadDone}/{uploadQueue.length} · {uploadCurrent}</span>
		<div class="up-bar"><div class="up-bar-fill" style={`width:${uploadPercent}%`}></div></div>
	</div>
{/if}

<input class="hidden-input" type="file" multiple accept="image/*,video/*" bind:this={fileInput} onchange={onPickFiles} />
