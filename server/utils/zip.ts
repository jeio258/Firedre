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
