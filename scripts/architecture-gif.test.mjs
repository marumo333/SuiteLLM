import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** GIF の画像セパレータを数える。圧縮データの 0x2C はブロック長で飛ばす。 */
function gifFrames(buf) {
	const sig = buf.toString('ascii', 0, 6);
	assert.ok(sig === 'GIF89a' || sig === 'GIF87a');
	let i = 13;
	const packed = buf[10];
	if (packed & 0x80) i += 3 * (1 << ((packed & 7) + 1));
	let frames = 0;
	while (i < buf.length) {
		const b = buf[i];
		if (b === 0x3b) break;
		if (b === 0x21) {
			i += 2;
			while (i < buf.length && buf[i] !== 0) i += buf[i] + 1;
			i += 1;
			continue;
		}
		if (b === 0x2c) {
			frames += 1;
			const ip = buf[i + 9];
			i += 10;
			if (ip & 0x80) i += 3 * (1 << ((ip & 7) + 1));
			i += 1;
			while (i < buf.length && buf[i] !== 0) i += buf[i] + 1;
			i += 1;
			continue;
		}
		throw new Error(`GIF の未知ブロック ${b} at ${i}`);
	}
	return frames;
}

test('量子化の図は破線を 8 フレームで流す', () => {
	const names = ['quant-factor', 'quant-pack', 'quant-infer'];
	for (const name of names) {
		const buf = readFileSync(join(ROOT, 'docs/architecture', `${name}.gif`));
		assert.equal(gifFrames(buf), 8, name);
	}
});

test('量子化の図は README の欄に収まる', () => {
	const names = ['quant-factor', 'quant-pack', 'quant-infer'];
	for (const name of names) {
		const buf = readFileSync(join(ROOT, 'docs/architecture', `${name}.gif`));
		const w = buf.readUInt16LE(6);
		const h = buf.readUInt16LE(8);
		assert.ok(w >= 640 && w <= 920 && h >= 360 && h <= 800, `${name} は ${w}x${h}`);
	}
});
