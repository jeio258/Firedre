// 极简 ZIP 写入（STORE，无压缩）：Cloudflare Worker 环境无需引入第三方库。
// 仅支持一次写入全部条目，内存占用 = 文件总量 + 目录表，适合文章导出（数 MB 级）。

const CRC_TABLE = (() => {
	const table = new Uint32Array(256);
	for (let i = 0; i < 256; i++) {
		let c = i;
		for (let k = 0; k < 8; k++) {
			c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		}
		table[i] = c >>> 0;
	}
	return table;
})();

function crc32(data: Uint8Array): number {
	let c = 0xffffffff;
	for (let i = 0; i < data.length; i++) {
		c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
	}
	return (c ^ 0xffffffff) >>> 0;
}

function dosDateTime(d: Date): { time: number; date: number } {
	const year = Math.max(1980, d.getFullYear());
	return {
		time:
			((d.getHours() & 0x1f) << 11) |
			((d.getMinutes() & 0x3f) << 5) |
			((d.getSeconds() / 2) & 0x1f),
		date:
			(((year - 1980) & 0x7f) << 9) |
			(((d.getMonth() + 1) & 0xf) << 5) |
			(d.getDate() & 0x1f),
	};
}

export interface ZipEntry {
	name: string;
	data: Uint8Array;
	mtime?: Date;
}

export function buildZip(entries: ZipEntry[]): Uint8Array {
	const encoder = new TextEncoder();
	const chunks: Uint8Array[] = [];
	const central: Uint8Array[] = [];
	let offset = 0;

	for (const entry of entries) {
		const nameBytes = encoder.encode(entry.name);
		const crc = crc32(entry.data);
		const { time, date } = dosDateTime(entry.mtime ?? new Date());

		const local = new Uint8Array(30 + nameBytes.length);
		const lv = new DataView(local.buffer);
		lv.setUint32(0, 0x04034b50, true);
		lv.setUint16(4, 20, true); // version needed
		lv.setUint16(6, 0x0800, true); // UTF-8 文件名
		lv.setUint16(8, 0, true); // STORE
		lv.setUint16(10, time, true);
		lv.setUint16(12, date, true);
		lv.setUint32(14, crc, true);
		lv.setUint32(18, entry.data.length, true);
		lv.setUint32(22, entry.data.length, true);
		lv.setUint16(26, nameBytes.length, true);
		lv.setUint16(28, 0, true);
		local.set(nameBytes, 30);

		const dir = new Uint8Array(46 + nameBytes.length);
		const dv = new DataView(dir.buffer);
		dv.setUint32(0, 0x02014b50, true);
		dv.setUint16(4, 20, true); // version made by
		dv.setUint16(6, 20, true); // version needed
		dv.setUint16(8, 0x0800, true);
		dv.setUint16(10, 0, true);
		dv.setUint16(12, time, true);
		dv.setUint16(14, date, true);
		dv.setUint32(16, crc, true);
		dv.setUint32(20, entry.data.length, true);
		dv.setUint32(24, entry.data.length, true);
		dv.setUint16(28, nameBytes.length, true);
		dv.setUint16(30, 0, true);
		dv.setUint16(32, 0, true);
		dv.setUint16(34, 0, true);
		dv.setUint16(36, 0, true);
		dv.setUint32(38, 0, true);
		dv.setUint32(42, offset, true);
		dir.set(nameBytes, 46);

		chunks.push(local, entry.data);
		central.push(dir);
		offset += local.length + entry.data.length;
	}

	const centralSize = central.reduce((n, c) => n + c.length, 0);
	const end = new Uint8Array(22);
	const ev = new DataView(end.buffer);
	ev.setUint32(0, 0x06054b50, true);
	ev.setUint16(8, entries.length, true);
	ev.setUint16(10, entries.length, true);
	ev.setUint32(12, centralSize, true);
	ev.setUint32(16, offset, true);

	const total = offset + centralSize + end.length;
	const out = new Uint8Array(total);
	let pos = 0;
	for (const chunk of chunks) {
		out.set(chunk, pos);
		pos += chunk.length;
	}
	for (const chunk of central) {
		out.set(chunk, pos);
		pos += chunk.length;
	}
	out.set(end, pos);
	return out;
}

// ---------- 读取 ----------

export interface ZipReadEntry {
	name: string;
	data: Uint8Array;
	mtime: Date;
}

function u16(dv: DataView, at: number) {
	return dv.getUint16(at, true);
}
function u32(dv: DataView, at: number) {
	return dv.getUint32(at, true);
}

async function inflateRaw(
	data: Uint8Array,
	maxOutputBytes?: number,
): Promise<Uint8Array> {
	const stream = new Blob([data as unknown as BlobPart])
		.stream()
		.pipeThrough(new DecompressionStream("deflate-raw"));
	if (maxOutputBytes === undefined)
		return new Uint8Array(await new Response(stream).arrayBuffer());

	// 分块读取并在达到上限时立即取消流：不信任中央目录声明的 uncompressed size，
	// 防止伪造声明大小的 zip bomb 一次性撑爆内存。
	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (value) {
				total += value.byteLength;
				if (total > maxOutputBytes) throw new Error("ZIP 解压后总大小超过上限");
				chunks.push(value);
			}
		}
	} catch (error) {
		await reader.cancel().catch(() => {});
		throw error;
	} finally {
		reader.releaseLock();
	}
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
}

export interface ReadZipLimits {
	maxEntries?: number;
	maxUncompressedBytes?: number;
}

/**
 * 解析 ZIP（STORE 与 DEFLATE）。返回全部文件条目。
 * 只支持常见布局（无 ZIP64、无加密）；遇到不支持项直接抛错，由调用方转为可读失败原因。
 */
export async function readZip(
	buffer: Uint8Array,
	limits: ReadZipLimits = {},
): Promise<ZipReadEntry[]> {
	const dv = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
	let eocd = -1;
	for (
		let i = buffer.length - 22;
		i >= Math.max(0, buffer.length - 65558);
		i--
	) {
		if (u32(dv, i) === 0x06054b50) {
			eocd = i;
			break;
		}
	}
	if (eocd < 0) throw new Error("ZIP 结构无效：未找到目录结束记录");

	const count = u16(dv, eocd + 10);
	if (limits.maxEntries !== undefined && count > limits.maxEntries)
		throw new Error(`ZIP 条目数超过上限（${limits.maxEntries}）`);
	let at = u32(dv, eocd + 16);
	const out: ZipReadEntry[] = [];
	const decoder = new TextDecoder();
	let uncompressedTotal = 0;
	let actualUncompressedTotal = 0;

	for (let i = 0; i < count; i++) {
		if (at < 0 || at + 46 > buffer.length || u32(dv, at) !== 0x02014b50)
			throw new Error("ZIP 结构无效：中央目录损坏");
		const flags = u16(dv, at + 8);
		const method = u16(dv, at + 10);
		const time = u16(dv, at + 12);
		const date = u16(dv, at + 14);
		const compSize = u32(dv, at + 20);
		const uncompSize = u32(dv, at + 24);
		const nameLen = u16(dv, at + 28);
		const extraLen = u16(dv, at + 30);
		const commentLen = u16(dv, at + 32);
		const localAt = u32(dv, at + 42);
		if (at + 46 + nameLen + extraLen + commentLen > buffer.length)
			throw new Error("ZIP 结构无效：中央目录越界");
		const name = decoder.decode(buffer.subarray(at + 46, at + 46 + nameLen));

		uncompressedTotal += uncompSize;
		if (
			limits.maxUncompressedBytes !== undefined &&
			uncompressedTotal > limits.maxUncompressedBytes
		)
			throw new Error("ZIP 解压后总大小超过上限");

		if (flags & 0x1) throw new Error(`ZIP 含加密条目，不支持：${name}`);
		if (localAt + 30 > buffer.length || u32(dv, localAt) !== 0x04034b50)
			throw new Error("ZIP 结构无效：文件头损坏");

		const localNameLen = u16(dv, localAt + 26);
		const localExtraLen = u16(dv, localAt + 28);
		const dataAt = localAt + 30 + localNameLen + localExtraLen;
		if (dataAt + compSize > buffer.length)
			throw new Error("ZIP 结构无效：条目数据越界");
		const raw = buffer.subarray(dataAt, dataAt + compSize);

		const remainingBudget =
			limits.maxUncompressedBytes === undefined
				? undefined
				: limits.maxUncompressedBytes - actualUncompressedTotal;
		let data: Uint8Array;
		if (method === 0) {
			if (remainingBudget !== undefined && raw.byteLength > remainingBudget)
				throw new Error("ZIP 解压后总大小超过上限");
			data = raw;
		} else if (method === 8) {
			data = await inflateRaw(raw, remainingBudget);
		} else throw new Error(`ZIP 压缩方式不支持（${method}）：${name}`);

		if (remainingBudget !== undefined && data.byteLength > remainingBudget)
			throw new Error("ZIP 解压后总大小超过上限");
		actualUncompressedTotal += data.byteLength;

		out.push({
			name,
			data,
			mtime: new Date(
				1980 + ((date >> 9) & 0x7f),
				((date >> 5) & 0xf) - 1,
				date & 0x1f,
				(time >> 11) & 0x1f,
				(time >> 5) & 0x3f,
				(time & 0x1f) * 2,
			),
		});
		at += 46 + nameLen + extraLen + commentLen;
	}
	return out;
}
