# How the GGUF was made

## Inputs
- Parent: `dealignai/GLM-5.3-Flash-UNCENSORED-FP8`, revision `d5822b068da8ddb301665b48c58718e6e18a2c3a`
  (62 shards, 328,337,456,936 bytes). Read for everything that is not a routed expert.
- NanoQuant pack: one `.nq` file per routed-expert matrix (36,288 files, rank 1408, header `bitsPerWeightMilli` 1043),
  39,686,298,624 bytes. Not uploaded.
  `.nq` layout: `<4i` rows, cols, rank, milli; U signs rows×rank and V signs rank×cols, row-major,
  `np.packbits(bitorder="little")`, bit 1 = −1; s1 fp16 × rows; s2 fp16 × cols.
- llama.cpp `8d60873dfb8619f2b5ed31adfbab07cccb40db5c` with `llama.cpp-nq.diff` (the converter is `nq/convert_nq.py`,
  which uses that tree's `convert_hf_to_gguf.py` and `gguf-py`).
- Python 3.12.10, torch 2.11.0+cu128, transformers 5.16.1, numpy 2.5.2.

## Command
```
python nq/convert_nq.py --nq-tensors <pack>/tensors --nq-file-type q1_0 --yes \
    <parent snapshot> --outtype q8_0 --no-mtp --metadata gguf-metadata.json --outfile glm53flash-nq-q8_0.gguf
```
- Without `--yes` it only prints the plan (all `.nq` lengths, expert and other bytes, shards, free space; it stops when
  less than 10 GiB would stay free).
- The expert factors are lazy tensors read from `.nq` while writing. The signs are bit-inverted bytewise to Q1_0
  (Q1_0: bit 1 = +d); U's block scale is |s1| of the row, V's block scale is 1, s2 is stored as F16 `{n_in, 1, n_expert}`.
- `gguf-metadata.json` (in this repository) sets `general.name`, `general.size_label`, `general.license`,
  `general.base_model.*` (the direct parent and the origin) and `general.tags`.
  `--nq-file-type q1_0` writes `general.file_type = 40` (MOSTLY_Q1_0); the tensor types are not affected.

## Measured run (2026-11-23, Windows 11, output on the NTFS drive)
- 7 min 37 s in total, of which writing 5 min 13 s.
- Output: 54,163,174,880 bytes, 1,635 tensors, SHA-256 `d4ac0be3313e2954748083067ad0593d864db3c8c5e0b8c11f74770ef053794f`.
- The tensor data (54,153,638,912 bytes from offset 9,535,968) has SHA-256
  `fe8490469f985691ea85dc8efc859047a2861c2acdf85e5ad3d9d36e120f1fc9`, the same as the first conversion (which had
  wrong metadata); all 1,635 tensors have the same name, shape, type and per-tensor SHA-256.
- Writing the output from Windows into the WSL ext4 disk ran at 1–3 MB/s and was not usable.

## Checks
- `nq/nq-factor-case.cpp`: with real `.nq` files, the factor ops in ggml match a numpy copy (relative difference 8e-8).
- `nq/nq-factor-cache-case.cpp`: MoE-cache hit + miss equals the direct computation (max difference 0).
- `convert_nq.py --nq-selftest`: bytes written and read back are identical.
- llama.cpp vs the PyTorch factor product on a WikiText-2 test document: see the model card and `records/kernel-check.json`.
