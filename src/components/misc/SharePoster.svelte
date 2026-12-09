<script lang="ts">
import { onMount } from "svelte";
import Icon from "@/components/common/Icon.svelte";
import {
	drawRoundedRect,
	fitText,
	getLines,
	loadImage,
	resolveImageSource,
	resolveSiteLogoSource,
} from "@/utils/share-poster-utils";
import I18nKey from "../../i18n/i18nKey";
import { i18n } from "../../i18n/translation";

interface Props {
	title: string;
	author: string;
	description?: string;
	pubDate: string;
	coverImage?: string | null;
	coverImageSelector?: string | null;
	url: string;
	siteTitle: string;
	avatar?: string | null;
	avatarSelector?: string | null;
}

const {
	title,
	author,
	description = "",
	pubDate,
	coverImage = null,
	coverImageSelector = null,
	url,
	siteTitle,
	avatar = null,
	avatarSelector = null,
}: Props = $props();

let showModal = $state(false);
let posterImage = $state<string | null>(null);
let themeColor = $state("#558e88");
const headerTextColor = "#1f2937";

onMount(() => {
	// Get theme color from CSS variable
	const temp = document.createElement("div");
	temp.style.color = "var(--primary)";
	temp.style.display = "none";
	document.body.appendChild(temp);
	const computedColor = getComputedStyle(temp).color;
	document.body.removeChild(temp);

	if (computedColor) {
		themeColor = computedColor;
	}
});

async function generatePoster() {
	showModal = true;
	if (posterImage) return;

	try {
		// 按需加载 qrcode（仅生成分享海报时才需要），避免拖慢每篇博文的首屏 JS
		const { default: QRCode } = await import("qrcode");
		const scale = 2;
		const width = 425 * scale;
		const padding = 24 * scale;
		const logoBox = 22 * scale; // 站点 Logo 尺寸

		const qrCodeUrl = await QRCode.toDataURL(url, {
			margin: 1,
			width: 100 * scale,
			color: { dark: "#000000", light: "#ffffff" },
		});
		const resolvedCoverImage = resolveImageSource(
			coverImage,
			coverImageSelector,
		);
		const resolvedAvatar = resolveImageSource(avatar, avatarSelector);
		const resolvedSiteLogo = resolveSiteLogoSource(headerTextColor, logoBox);
		const [qrImg, coverImg, avatarImg, logoImg] = await Promise.all([
			loadImage(qrCodeUrl),
			resolvedCoverImage
				? loadImage(resolvedCoverImage)
				: Promise.resolve(null),
			resolvedAvatar ? loadImage(resolvedAvatar) : Promise.resolve(null),
			resolvedSiteLogo ? loadImage(resolvedSiteLogo) : Promise.resolve(null),
		]);

		const canvas = document.createElement("canvas");
		const ctx = canvas.getContext("2d");
		if (!ctx) throw new Error("Canvas context not available");

		canvas.width = width;

		canvas.height = 1000 * scale;

		const contentWidth = width - padding * 2;
		let currentY = 0;

		const coverHeight = (coverImg ? 200 : 64) * scale;
		currentY += coverHeight;
		currentY += padding; // Gap after cover

		ctx.font = `700 ${24 * scale}px 'Roboto', sans-serif`;
		const titleLines = getLines(ctx, title, contentWidth);
		const titleLineHeight = 30 * scale;
		const titleHeight = titleLines.length * titleLineHeight;
		currentY += titleHeight;
		currentY += 16 * scale; // Gap

		let descHeight = 0;
		if (description) {
			ctx.font = `${14 * scale}px 'Roboto', sans-serif`;
			const descLines = getLines(ctx, description, contentWidth - 16 * scale);

			const maxDescLines = 6;
			const displayDescLines = descLines.slice(0, maxDescLines);
			const descLineHeight = 25 * scale; // 1.8 line-height approx
			descHeight = displayDescLines.length * descLineHeight;
			currentY += descHeight;
		} else {
			currentY += 8 * scale;
		}

		currentY += 16 * scale;
		const footerHeight = 80 * scale; // Avatar/QR plus QR caption
		currentY += footerHeight;
		currentY += 12 * scale; // Bottom padding

		// 4. Resize Canvas to fit content
		canvas.height = currentY;

		ctx.fillStyle = "#ffffff";
		ctx.fillRect(0, 0, canvas.width, canvas.height);

		ctx.save();
		ctx.globalAlpha = 0.1;
		ctx.fillStyle = themeColor;

		ctx.beginPath();
		ctx.arc(width - 25 * scale, 25 * scale, 75 * scale, 0, Math.PI * 2);
		ctx.fill();

		ctx.beginPath();
		ctx.arc(10 * scale, canvas.height - 10 * scale, 50 * scale, 0, Math.PI * 2);
		ctx.fill();
		ctx.restore();

		let dateObj: { day: string; month: string; year: string } | null = null;
		try {
			const d = new Date(pubDate);
			if (!Number.isNaN(d.getTime())) {
				dateObj = {
					day: d.getDate().toString().padStart(2, "0"),
					month: (d.getMonth() + 1).toString().padStart(2, "0"),
					year: d.getFullYear().toString(),
				};
			}
		} catch (e) {}

		if (coverImg) {
			const imgRatio = coverImg.width / coverImg.height;
			const targetRatio = width / coverHeight;
			let sx: number;
			let sy: number;
			let sWidth: number;
			let sHeight: number;

			if (imgRatio > targetRatio) {
				sHeight = coverImg.height;
				sWidth = sHeight * targetRatio;
				sx = (coverImg.width - sWidth) / 2;
				sy = 0;
			} else {
				sWidth = coverImg.width;
				sHeight = sWidth / targetRatio;
				sx = 0;
				sy = (coverImg.height - sHeight) / 2;
			}
			ctx.drawImage(
				coverImg,
				sx,
				sy,
				sWidth,
				sHeight,
				0,
				0,
				width,
				coverHeight,
			);
		} else {
			ctx.save();
			ctx.fillStyle = themeColor;
			ctx.globalAlpha = 0.2;
			ctx.fillRect(0, 0, width, coverHeight);
			ctx.restore();
		}

		const headerHeight = (coverImg ? 44 : 64) * scale;
		const headerCenterY = headerHeight / 2;
		const dateText = dateObj
			? `${dateObj.year}.${dateObj.month}.${dateObj.day}`
			: "";

		ctx.fillStyle = "rgba(255, 255, 255, 0.76)";
		ctx.fillRect(0, 0, width, headerHeight);

		ctx.textAlign = "right";
		ctx.textBaseline = "middle";
		ctx.fillStyle = "rgba(31, 41, 55, 0.68)";
		ctx.font = `${11 * scale}px 'Roboto', sans-serif`;
		const dateWidth = dateText ? ctx.measureText(dateText).width : 0;
		if (dateText) {
			ctx.fillText(dateText, width - padding, headerCenterY);
		}

		ctx.textAlign = "left";
		ctx.fillStyle = headerTextColor;
		ctx.font = `700 ${16 * scale}px 'Roboto', sans-serif`;

		// 站点 Logo，效果对齐导航栏：Logo 在前，标题紧随其后
		const logoGap = 8 * scale;
		let logoW = 0;
		let logoH = 0;
		if (logoImg) {
			const ratio =
				logoImg.width && logoImg.height ? logoImg.width / logoImg.height : 1;
			logoW = ratio >= 1 ? logoBox : logoBox * ratio;
			logoH = ratio >= 1 ? logoBox / ratio : logoBox;
		}
		const siteTitleX = logoImg ? padding + logoW + logoGap : padding;

		const siteTitleText = fitText(
			ctx,
			siteTitle,
			contentWidth -
				(siteTitleX - padding) -
				(dateWidth > 0 ? dateWidth + 16 * scale : 0),
		);

		if (logoImg) {
			// 以标题文字的实际字形高度作为居中基准，避免字体行高导致的视觉错位
			const metrics = ctx.measureText(siteTitleText);
			const ascent = metrics.actualBoundingBoxAscent;
			const descent = metrics.actualBoundingBoxDescent;
			const titleCenterY =
				Number.isFinite(ascent) && Number.isFinite(descent)
					? headerCenterY + (descent - ascent) / 2
					: headerCenterY;
			ctx.drawImage(logoImg, padding, titleCenterY - logoH / 2, logoW, logoH);
		}

		ctx.fillText(siteTitleText, siteTitleX, headerCenterY);

		let drawY = coverHeight + padding;

		ctx.textBaseline = "top";
		ctx.textAlign = "left";
		ctx.font = `700 ${24 * scale}px 'Roboto', sans-serif`;
		ctx.fillStyle = "#111827";
		titleLines.forEach((line) => {
			ctx.fillText(line, padding, drawY);
			drawY += titleLineHeight;
		});
		drawY += 16 * scale - (titleLineHeight - 24 * scale);

		if (description) {
			ctx.fillStyle = "#e5e7eb";
			const descLineH = descHeight;

			drawRoundedRect(
				ctx,
				padding,
				drawY - 8 * scale,
				4 * scale,
				descLineH + 8 * scale,
				2 * scale,
			);
			ctx.fill();

			ctx.font = `${14 * scale}px 'Roboto', sans-serif`;
			ctx.fillStyle = "#4b5563";
			const descLines = getLines(ctx, description, contentWidth - 16 * scale);
			const maxDescLines = 6;

			descLines.slice(0, maxDescLines).forEach((line) => {
				ctx.fillText(line, padding + 16 * scale, drawY);
				drawY += 25 * scale; // line height
			});
		} else {
			drawY += 8 * scale;
		}

		drawY += 8 * scale;
		ctx.beginPath();
		ctx.strokeStyle = "#f3f4f6";
		ctx.lineWidth = 1 * scale;
		ctx.moveTo(padding, drawY);
		ctx.lineTo(width - padding, drawY);
		ctx.stroke();
		drawY += 8 * scale; // Spacing after line

		const footerY = drawY;
		const qrSize = 64 * scale;
		const qrX = width - padding - qrSize;
		const authorY = footerY + 8 * scale;

		if (avatarImg) {
			ctx.save();
			const avatarSize = 64 * scale;
			const avatarX = padding;

			ctx.beginPath();
			ctx.arc(
				avatarX + avatarSize / 2,
				authorY + avatarSize / 2,
				avatarSize / 2,
				0,
				Math.PI * 2,
			);
			ctx.closePath();
			ctx.clip();

			ctx.drawImage(avatarImg, avatarX, authorY, avatarSize, avatarSize);
			ctx.restore();

			ctx.beginPath();
			ctx.arc(
				avatarX + (64 * scale) / 2,
				authorY + (64 * scale) / 2,
				(64 * scale) / 2,
				0,
				Math.PI * 2,
			);
			ctx.strokeStyle = "#ffffff";
			ctx.lineWidth = 2 * scale;
			ctx.stroke();
		}

		const authorTextX =
			padding + (resolvedAvatar ? 64 * scale + 16 * scale : 0);
		const authorMaxWidth = qrX - 24 * scale - authorTextX;
		const textCenterY = authorY + 32 * scale;

		ctx.textAlign = "left";
		ctx.textBaseline = "top";
		ctx.fillStyle = "#9ca3af";
		ctx.font = `${12 * scale}px 'Roboto', sans-serif`;
		ctx.fillText(i18n(I18nKey.author), authorTextX, textCenterY - 20 * scale);

		ctx.fillStyle = "#1f2937";
		ctx.font = `700 ${20 * scale}px 'Roboto', sans-serif`;
		ctx.fillText(
			fitText(ctx, author, authorMaxWidth),
			authorTextX,
			textCenterY + 4 * scale,
		);

		ctx.fillStyle = "#ffffff";
		ctx.shadowColor = "rgba(0, 0, 0, 0.05)";
		ctx.shadowBlur = 4 * scale;
		ctx.shadowOffsetY = 2 * scale;
		drawRoundedRect(ctx, qrX, footerY, qrSize, qrSize, 4 * scale);
		ctx.fill();
		ctx.shadowColor = "transparent"; // Reset shadow

		const qrInnerSize = 56 * scale;
		const qrPadding = (qrSize - qrInnerSize) / 2;
		if (qrImg) {
			ctx.drawImage(
				qrImg,
				qrX + qrPadding,
				footerY + qrPadding,
				qrInnerSize,
				qrInnerSize,
			);
		}

		ctx.textAlign = "center";
		ctx.textBaseline = "top";
		ctx.fillStyle = "#9ca3af";
		ctx.font = `${10 * scale}px 'Roboto', sans-serif`;
		ctx.fillText(
			fitText(ctx, i18n(I18nKey.scanToRead), qrSize),
			qrX + qrSize / 2,
			footerY + qrSize + 6 * scale,
		);

		posterImage = canvas.toDataURL("image/png");
	} catch (error) {
		console.error("Failed to generate poster:", error);
	}
}

function downloadPoster() {
	if (posterImage) {
		const a = document.createElement("a");
		a.href = posterImage;
		a.download = `poster-${title.replace(/\s+/g, "-")}.png`;
		a.click();
	}
}

function closeModal() {
	showModal = false;
}

let copied = $state(false);
function copyLink() {
	navigator.clipboard.writeText(url);
	copied = true;
	setTimeout(() => {
		copied = false;
	}, 2000);
}

function portal(node: HTMLElement) {
	document.body.appendChild(node);
	return {
		destroy() {
			if (node.parentNode) {
				node.parentNode.removeChild(node);
			}
		},
	};
}

function handleWindowKeydown(event: KeyboardEvent) {
	if (showModal && event.key === "Escape") closeModal();
}

function stopPropagation(event: MouseEvent) {
	event.stopPropagation();
}
</script>

<button 
  class="btn-regular rounded-lg h-12 px-6 gap-2 hover:scale-105 active:scale-95 whitespace-nowrap"
  onclick={generatePoster}
  aria-label="Generate Share Poster"
>
  <Icon icon="material-symbols:share" />
  <span>{i18n(I18nKey.shareArticle)}</span>
</button>

<svelte:window onkeydown={handleWindowKeydown} />

{#if showModal}
  <div use:portal class="fixed inset-0 z-9999 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4 transition-opacity" onclick={closeModal}>
    <div role="dialog" aria-modal="true" aria-label={i18n(I18nKey.shareArticle)} class="bg-white dark:bg-gray-800 rounded-2xl max-w-[440px] w-full max-h-[90vh] overflow-y-auto flex flex-col shadow-2xl transform transition-all" onclick={stopPropagation}>

      <div class="p-6 flex justify-center bg-gray-50 dark:bg-gray-900 min-h-[200px] items-center">
        {#if posterImage}
          <img src={posterImage} alt="Poster" class="max-w-full h-auto shadow-lg rounded-lg" />
        {:else}
           <div class="flex flex-col items-center gap-3">
             <div class="w-8 h-8 border-2 border-gray-200 rounded-full animate-spin" style="border-top-color: {themeColor}"></div>
             <span class="text-sm text-gray-500">{i18n(I18nKey.generatingPoster)}</span>
           </div>
        {/if}
      </div>

      <div class="p-4 border-t border-gray-100 dark:border-gray-700 grid grid-cols-2 gap-3">
        <button 
          class="py-3 bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200 rounded-xl font-medium hover:bg-gray-200 dark:hover:bg-gray-600 active:scale-[0.98] transition-all flex items-center justify-center gap-2"
          onclick={copyLink}
        >
          {#if copied}
            <Icon icon="material-symbols:check" />
            <span>{i18n(I18nKey.copied)}</span>
          {:else}
            <Icon icon="material-symbols:link" />
            <span>{i18n(I18nKey.copyLink)}</span>
          {/if}
        </button>
        <button 
          class="py-3 text-white rounded-xl font-medium active:scale-[0.98] transition-all flex items-center justify-center gap-2 shadow-lg disabled:opacity-50 disabled:cursor-not-allowed hover:brightness-90"
          style="background-color: {themeColor};"
          onclick={downloadPoster}
          disabled={!posterImage}
        >
          <Icon icon="material-symbols:download" />
          {i18n(I18nKey.savePoster)}
        </button>
      </div>
    </div>
  </div>
{/if}
