import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	GLM_53_FLASH_PARAMS,
	HOST,
	NANOQUANT_LLAMA70_FROM_BYTES,
	NANOQUANT_LLAMA70_TO_BYTES,
	fits,
	scaleBytes,
	weightBytes
} from './estimate.mjs';
import { decodeE4m3, dequantBlock, matrixRank, storedBits, writeReconstructionRecord } from './rank.mjs';

const BF16_BYTES = 641_640_000_000;

test('nanoquant-glm', () => {
	const at055 = weightBytes(GLM_53_FLASH_PARAMS, 550);
	assert.equal(at055, 22_090_958_409);
	assert.equal(fits(at055 + HOST.ramReserveBytes, HOST.ramBytes), true);
	assert.equal(fits(at055, HOST.vramBytes), false);

	const at080 = weightBytes(GLM_53_FLASH_PARAMS, 800);
	assert.equal(at080, 32_132_303_139);
	assert.equal(fits(at080 + HOST.ramReserveBytes, HOST.ramBytes), false);
	assert.equal(fits(at080, HOST.vramBytes), false);

	const likeLlama70 = scaleBytes(BF16_BYTES, NANOQUANT_LLAMA70_FROM_BYTES, NANOQUANT_LLAMA70_TO_BYTES);
	assert.equal(likeLlama70, 26_744_690_105);
	assert.equal(fits(likeLlama70 + HOST.ramReserveBytes, HOST.ramBytes), true);
	assert.equal(fits(likeLlama70, HOST.vramBytes), false);
});

test('4096×2048 を bitsPerWeightMilli 550 で見るとランク 704、格納ビット 4423680', () => {
	const rank = matrixRank(4096, 2048, 550);
	assert.equal(rank, 704);
	assert.equal(storedBits(4096, 2048, rank), 4_423_680);
});

test('復元が非有限、またはノルムが 0 のときは再構成誤差を記録しない', () => {
	const n = 4096 * 2048;
	const finite = new Float64Array(n);
	finite[0] = 1;
	const nonFinite = new Float64Array(n);
	nonFinite[0] = Number.NaN;
	const zero = new Float64Array(n);
	const errors = {
		relativeError: 0.5,
		continuousRelativeError: 0.4,
		device: 'NVIDIA GeForce RTX 4060'
	};
	const path = join(mkdtempSync(join(tmpdir(), 'nq-one-')), 'one-matrix.json');
	const shape = { rows: 4096, cols: 2048 };

	assert.equal(writeReconstructionRecord(path, { ...shape, data: nonFinite }, errors), null);
	assert.equal(existsSync(path), false);
	assert.equal(writeReconstructionRecord(path, { ...shape, data: zero }, errors), null);
	assert.equal(existsSync(path), false);
	assert.equal(
		writeReconstructionRecord(path, { ...shape, data: finite }, { ...errors, relativeError: Number.NaN }),
		null
	);
	assert.equal(existsSync(path), false);

	const written = writeReconstructionRecord(path, { ...shape, data: finite }, errors);
	assert.equal(written.rank, 704);
	assert.equal(written.storedBits, 4_423_680);
	assert.equal(written.solverCommit, 'a9e0a430881ff80d83b622c3129e330dc33c04f5');
	assert.equal(written.seed, 0);
	assert.equal(written.device, 'NVIDIA GeForce RTX 4060');
	assert.equal(existsSync(path), true);
});

test('16×32 の因子に足す表は、パックの機械を置き換えない', () => {
	const design = readFileSync(new URL('./design.md', import.meta.url), 'utf8');
	const vocab = 154_880;
	const embed = vocab * 32;
	const head = vocab * 16;
	const factor = 16 * 32;
	const params = embed + head + factor;
	const bytes = params * 2;
	const macs = 32 * 16 + 16 * vocab;
	const requirements = readFileSync(new URL('./requirements.md', import.meta.url), 'utf8');
	assert.equal(factor, 512);
	assert.equal(embed, 4_956_160);
	assert.equal(head, 2_478_080);
	assert.equal(params, 7_434_752);
	assert.equal(bytes, 14_869_504);
	assert.equal(macs, 2_478_592);
	assert.match(design, /## 16×32 の因子に表を足す場合/);
	assert.match(design, /パックの契約を変えない/);
	assert.match(design, /ゲートはこの節を見ない/);
	assert.match(design, /学習はしない/);
	assert.match(design, /順伝播は `features\/nanoquant-glm\/factor_table.py` である/);
	assert.match(design, /ベンチマークの測定はゲートの外である/);
	assert.match(design, /因子列はこのリポジトリへ入れない/);
	assert.match(design, /この節ではその学習を始めない/);
	assert.match(design, /推論の実行は PyTorch である/);
	assert.match(design, /binary_kernels` は、この形を読まない/);
	assert.match(design, /秒数と tok\/s は未計測である/);
	assert.match(design, /1\.958784297641366e-10/);
	assert.match(design, /154,880/);
	assert.match(design, /14,869,504 バイト/);
	assert.match(design, /2,478,592 回/);
	assert.match(design, /残差の本数/);
	assert.match(design, /RTX 5060 Ti/);
	assert.match(design, /NVIDIA GeForce RTX 4060 8GiB/);
	assert.match(design, /この節はそちらを置き換えない/);
	assert.match(design, /パックの校正手順は変えない/);
	assert.doesNotMatch(requirements, /16×32 の因子に表を足す場合/);
});

test('e4m3 の 1 にブロック尺度を掛けると復元になる', () => {
	assert.equal(decodeE4m3(Uint8Array.of(0x00))[0], 0);
	assert.equal(decodeE4m3(Uint8Array.of(0x38))[0], 1);
	assert.equal(decodeE4m3(Uint8Array.of(0x40))[0], 2);
	assert.equal(decodeE4m3(Uint8Array.of(0xb8))[0], -1);
	assert.equal(decodeE4m3(Uint8Array.of(0x7e))[0], 448);
	assert.equal(Number.isNaN(decodeE4m3(Uint8Array.of(0x7f))[0]), true);
	const restored = dequantBlock(Uint8Array.of(0x38, 0x40, 0x38, 0x30), Float32Array.of(0.5), 2, 2, 128);
	assert.deepEqual(Array.from(restored), [0.5, 1, 0.5, 0.25]);
});

test('本番のパックのエキスパートは bitsPerWeightMilli 1043 でランク 1408', () => {
	assert.equal(matrixRank(4096, 2048, 1043), 1408);
	assert.equal(matrixRank(2048, 4096, 1043), 1408);
	assert.equal(storedBits(4096, 2048, 1408), 8_749_056);
	assert.equal(storedBits(4096, 2048, 1408) / (4096 * 2048), 1.04296875);
	const nqBytes = 16 + (4096 * 1408) / 8 + (1408 * 2048) / 8 + 4096 * 2 + 2048 * 2;
	assert.equal(nqBytes, 1_093_648);
	const experts = 42 * 288 * 3;
	assert.equal(experts, 36_288);
	assert.equal(experts * 4096 * 2048, 304_405_807_104);
	assert.equal(experts * nqBytes, 39_686_298_624);
	const requirements = readFileSync(new URL('./requirements.md', import.meta.url), 'utf8');
	assert.match(requirements, /bitsPerWeightMilli 1043 でランクにする/);
	assert.match(requirements, /ランクを 1408、格納ビットを 8749056 とする/);
});

test('ランク 1408 の因子は Q1_0 の 128 要素のブロックに入る', () => {
	assert.equal(1408 % 128, 0);
	assert.equal(1408 / 128, 11);
	const blockBytes = 2 + 128 / 8;
	assert.equal(blockBytes, 18);
	assert.equal((blockBytes * 8) / 128, 1.125);
	const q1 = (rows, cols) => (rows * cols * blockBytes) / 128;
	// down: 出力 4096 × 入力 2048。U は 4096×1408、V は 1408×2048、s2 は入力 2048 の F16
	const down = q1(4096, 1408) + q1(1408, 2048) + 2048 * 2;
	// gate と up: 出力 2048 × 入力 4096
	const gateUp = q1(2048, 1408) + q1(1408, 4096) + 4096 * 2;
	assert.equal(down, 1_220_608);
	assert.equal(gateUp, 1_224_704);
	const perExpert = down + 2 * gateUp;
	assert.equal(perExpert, 3_670_016);
	assert.equal(perExpert * 42 * 288, 44_392_513_536);
	assert.equal(44_144_787_456 + 247_726_080, 44_392_513_536);
	const requirements = readFileSync(new URL('./requirements.md', import.meta.url), 'utf8');
	assert.match(requirements, /1408 が 128 の倍数/);
	assert.match(requirements, /1 ブロックを 18 バイト/);
	assert.match(requirements, /42 層 × 288 体で 44392513536 バイトとする/);
});

test('本番のパックは llama.cpp の形へ変換して公開する', () => {
	const design = readFileSync(new URL('./design.md', import.meta.url), 'utf8');
	assert.match(design, /## 本番のパック/);
	assert.match(design, /NQ_KEEP_NONEXPERT=1/);
	assert.match(design, /32\.919/);
	assert.match(design, /全層を通した比は、パックの完了のあとのモデル全体の測り/);
	assert.match(design, /1\.776/);
	assert.match(design, /## llama\.cpp への変換/);
	assert.match(design, /パックは作り直さない/);
	assert.match(design, /`Q1_0`/);
	assert.match(design, /素の llama\.cpp は変換後の GGUF を読めない/);
	assert.match(design, /39,686,298,624 バイト/);
	assert.match(design, /44,392,513,536 バイト/);
	assert.doesNotMatch(design, /44,293,423,104/);
	assert.match(design, /`llama\.cpp-nq\.diff`/);
	assert.match(design, /8d60873dfb8619f2b5ed31adfbab07cccb40db5c/);
	assert.doesNotMatch(design, /## デスクトップの推論/);
	assert.doesNotMatch(design, /`arch` が `sm_89`/);
});

test('量子化後の比べは mmlu だけで、照合の差は記録してモデルカードに書く', () => {
	const design = readFileSync(new URL('./design.md', import.meta.url), 'utf8');
	const p = 0.912;
	const n = 228;
	const line = 2 * Math.sqrt((p * (1 - p)) / n);
	assert.equal(Number(line.toFixed(4)), 0.0375);
	assert.ok(p - 0.5482 > line);
	assert.match(design, /### 測った範囲と結果/);
	assert.match(design, /量子化後の比べは `mmlu` だけにした/);
	assert.match(design, /`parent-reported\.json`/);
	assert.match(design, /標準誤差の 2 倍を超えて落ちた」に当たる/);
	assert.match(design, /照合の差を記録し、モデルカードに書く/);
	assert.match(design, /bf16 の丸めだけでも 0\.632/);
	assert.match(design, /`--cpu-moe`/);
	assert.match(design, /エキスパート以外の重みは、2026-11-23 の人の決定で `Q8_0` にした/);
	assert.match(design, /`NQ_SKIP_SCALE=1`/);
	assert.doesNotMatch(design, /照合の差が 0\.01 以下になったあとの次のもの/);
});
