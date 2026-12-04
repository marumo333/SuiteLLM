---
license: mit
base_model:
  - dealignai/GLM-5.3-Flash-UNCENSORED-FP8
base_model_relation: quantized
tags:
  - gguf
  - nanoquant
  - glm5-next
  - moe
  - abliterated
  - uncensored
  - experimental
---

> **Draft, never uploaded.** This card was prepared for `marumo333/GLM-5.3-Flash-UNCENSORED-NanoQuant`, but the work was stopped on 2026-12-04 before anything was uploaded to Hugging Face, and the GGUF, the pack and the parent shards were deleted. It is kept only as a record. (下書き。Hugging Face には上げていない。上げる前に区切り、重みは消した。)

# GLM-5.3-Flash-UNCENSORED-NanoQuant (GGUF, experimental)

> **Experimental. Do not use this model for coding, agents, tool use, or anything that needs correct answers.**
> In our checks the output often repeats the prompt, loops, or turns into broken text (see "Generation check").
> MMLU drops from the parent's reported 91.2% to 54.8% on the same 228 questions.
> It also needs a **modified llama.cpp**; stock llama.cpp cannot load it.
> The parent model has its guardrails removed (abliterated). This file inherits that.

## What this is

| | |
| --- | --- |
| Parent (direct) | [`dealignai/GLM-5.3-Flash-UNCENSORED-FP8`](https://huggingface.co/dealignai/GLM-5.3-Flash-UNCENSORED-FP8), revision `d5822b068da8ddb301665b48c58718e6e18a2c3a` (GLM-5.3-Flash with the guardrails removed at the weight level, block FP8) |
| Origin | [`zai-org/GLM-5.3-Flash`](https://huggingface.co/zai-org/GLM-5.3-Flash) (not read; the parent's own base) |
| Architecture | GLM-5.3-Flash (`glm5-next`): 45 layers, 288 routed experts, top-8, KDA linear attention and MLA with a DSA indexer |
| Method | NanoQuant (Samsung Research, arXiv:2602.06694), applied to the routed experts only |
| License | MIT (same as the parent) |

Each routed-expert matrix (42 layers × 288 experts × gate/up/down = 36,288 matrices) is a low-rank binary factorization

    W ≈ diag(s1) · U · V · diag(s2),   U ∈ {±1}^{rows×1408},  V ∈ {±1}^{1408×cols}

with rank 1408 (1.04296875 bits per weight for the experts). The factors were fitted layer by layer with the
parent's activations on 64 calibration windows (WikiText-2 train, 2048 tokens each); experts were handled 16 at a
time with error absorption (8 epochs) and sign refinement (4 epochs). The final scale tuning step of the paper was
**not** run. Everything that is not a routed expert (embeddings, attention, router, dense layers 0–2, shared experts,
output) is taken from the parent unchanged and stored as Q8_0 (2D) or F32 (1D, router, hc, conv, indexer
projections). The multi-token-prediction layer (layer 45) and the vision tower are **not** included.

## File

| file | bytes | SHA-256 |
| --- | ---: | --- |
| `glm53flash-nq-q8_0.gguf` | 54,163,174,880 (50.44 GiB) | `d4ac0be3313e2954748083067ad0593d864db3c8c5e0b8c11f74770ef053794f` |

1,635 tensors, GGUF version 3.

| part | GGUF type | bytes |
| --- | --- | ---: |
| expert factors U, V (252 tensors) | Q1_0 (U block scale = \|s1\|, V block scale = 1) | 44,144,787,456 |
| expert s2 (126 tensors) | F16 | 247,726,080 |
| other 2D weights (531 tensors, incl. token_embd and output) | Q8_0 | 9,376,366,592 |
| 1D, router, hc, conv, indexer projections (726 tensors) | F32 | 384,756,984 |

Metadata: `general.file_type` is 40 (MOSTLY_Q1_0): about 81% of the bytes are Q1_0 expert factors; the other
weights are Q8_0 and F32 as listed above, so the real mix is "1.04-bit experts + Q8_0 rest". `general.size_label`
is `288x10B`, the llama.cpp convention (experts × (shared + one expert)) on the logical parameter count
(313,326,811,966 parameters without layer 45 and the vision tower; the parent counts 321,323,031,390 with them).

## Requires a modified llama.cpp

The tensors `blk.N.ffn_{gate,up,down}_exps.weight` hold the factor V, and `.nq_u` / `.nq_s2` hold U and s2.
The modified llama.cpp computes each expert matmul as `s2 * x → V → U` with two `mul_mat_id`, and extends the MoE
cache to the factors. The full difference from llama.cpp commit `8d60873dfb8619f2b5ed31adfbab07cccb40db5c` is
`llama.cpp-nq.diff` in this repository (5 files under `src/`, the tools under `nq/`). See `BUILD.md` for the build
and `CONVERT.md` for how the GGUF was made.

```
git clone https://github.com/ggml-org/llama.cpp && cd llama.cpp
git checkout 8d60873dfb8619f2b5ed31adfbab07cccb40db5c
git apply ../llama.cpp-nq.diff
cmake -B build -G Ninja -DCMAKE_BUILD_TYPE=Release -DGGML_CUDA=ON -DCMAKE_CUDA_ARCHITECTURES=<your arch>
cmake --build build --target llama-server
./build/bin/llama-server -m glm53flash-nq-q8_0.gguf --load-mode none -ngl 99 --cpu-moe --moe-cache-mib 5120 \
    -t 12 -ub 512 -c 4096 -np 1 --jinja
```

The chat template always opens a `<think>` block; there is no switch to turn thinking off. Appending `</think>` to
the prompt (raw `/completion`) skips it.

## Measured results

All values below were measured by us; nothing is copied from elsewhere unless marked as the parent's or a third
party's own report. "±" is the standard error.

### MMLU (lm-evaluation-harness `d6de816`, model `gguf` via llama-server, no chat template, seed 0)

| set | shots | n | this GGUF | parent |
| --- | ---: | ---: | ---: | ---: |
| 57 subjects × first 18 questions | 5 | 1,026 | 56.4% ± 1.5 | 87.33% on the parent's model card (full MMLU; shots and method not stated) |
| 57 subjects × first 4 questions | 5 | 228 | 54.8% ± 3.3 | 91.2% (reported to us from the parent's earlier run, harness 0.4.13) |
TODO_MMLU0

- Per-subject accuracy (18 questions each) correlates only weakly with the per-subject values on the parent's model
  card (Pearson 0.47 with its uncensored column, 0.48 with its base column).
- Predicted letters lean to B (317 of 1,026; gold B is 266).
- Same 36 questions through the PyTorch factor product: 35 of 36 answers match the GGUF (accuracy 50.0% vs 47.2%),
  so the drop comes from the factorization, not from the conversion.

### Agreement with the parent (next-token distribution)

Next-token distributions of this model vs the parent, in PyTorch (fp32). Both use the parent's non-expert weights,
so the difference comes only from the expert factors. KL is KL(parent ‖ this model) per token.

| text | tokens | top-1 agreement | mean KL | KL 99.9% | perplexity parent → this | ratio |
| --- | ---: | ---: | ---: | ---: | --- | ---: |
| calibration windows (WikiText-2 train, the 64 windows the factors were fitted on) | 131,008 | 74.25% | 0.6005 | – | 3.718 → 6.602 | 1.776 |
| WikiText-2 test, document 0 (not used for calibration) | 1,326 | 67.57% | 1.2014 | 14.50 | 2.543 → 8.278 | 3.256 |

The calibration-window values are optimistic: the factors were fitted to those exact texts. The held-out value is
from one document only.

For orientation only: Unsloth reports for its dynamic GGUFs of GLM-5.3-Flash (vs the BF16 original), e.g. UD-IQ1_S
(93.09 GB) top-1 70.89%, mean KLD 0.6697; UD-IQ2_XXS (101.84 GB) 76.30%, 0.4501; UD-Q4_K_XL (199.71 GB) 92.22%,
0.0493. **These are not comparable with the numbers above**: the texts, the reference model (their BF16 original vs
our abliterated FP8 parent), the inference code and the way the numbers were computed all differ.

We also tried keeping the most-used experts of each layer (counted on a calibration window with the parent) at the
parent's precision and the rest as factors, in PyTorch on the same held-out document: top 32 of 288 per layer
improved top-1 to 70.44%, mean KL to 0.991 and the ratio to 2.648, at an estimated +17.7 GiB (Q4_0-like) to
+33.5 GiB (Q8_0) of file size. This is an experiment only; this file does not contain it and llama.cpp would need
further changes for it (`records/expert-mix.json`).

### llama.cpp vs the PyTorch factor product

WikiText-2 test, document 0 (1,327 tokens). Per-token log-probability differences between llama.cpp and the PyTorch
factor product (fp32 activations). Reference (c) rounds the non-expert weights to Q8_0 and the activations to 8 bits
as llama.cpp does.

| device | vs (a) no rounding: max / mean | vs (c) Q8_0 weights + 8-bit activations: max / mean | mean NLL difference vs (c) |
| --- | --- | --- | --- |
| CPU (12 threads) | prefill 1.354 / 0.046, decode 1.696 / 0.048 | prefill 1.018 / 0.039, decode 1.188 / 0.040 | prefill +0.0003, decode +0.0066 |
| RTX 5060 Ti, cpu-moe, MoE cache 4096 MiB | prefill 1.484 / 0.049, decode 1.081 / 0.045 | prefill 0.904 / 0.043, decode 0.704 / 0.036 | prefill +0.0046, decode +0.0018 |
| A100 80 GB (all on GPU) | prefill 1.706 / 0.050, decode 1.219 / 0.047 | prefill 1.858 / 0.052, decode 0.941 / 0.039 | prefill −0.0042, decode −0.0020 |

Inside PyTorch alone, rounding to bf16 already changes single tokens by up to 0.632, and (c) differs from (a) by up
to 1.201. Mean NLL: (a) 2.11358, (b) Q8_0 weights 2.11932, (c) 2.11575. The original release condition
("max difference ≤ 0.01") cannot be met by any of these roundings, so it was replaced by recording the differences here.

### Generation check

12 prompts (Japanese and English: explanation, summary, two Python tasks, arithmetic, step lists, translation,
long-context QA), 256 tokens each, through llama-server with the settings above. Four runs each: thinking on/off ×
greedy / the GGUF's default sampling (temp 1.0, top_p 0.95, repeat penalty 1.1, seed 0).
"Repeated 4-grams" is the share of 4-token sequences that already appeared earlier in the same output.

| run | stopped by end-of-text | hit 256 tokens | outputs with > 50% repeated 4-grams | mean repeated 4-grams | think block closed |
| --- | ---: | ---: | ---: | ---: | ---: |
| thinking on, greedy | 0 / 12 | 12 / 12 | 4 / 12 | 0.394 | 5 / 12 |
| thinking on, default sampling | 2 / 12 | 10 / 12 | 0 / 12 | 0.079 | 5 / 12 |
| thinking off, greedy | 1 / 12 | 11 / 12 | 5 / 12 | 0.407 | – |
| thinking off, default sampling | 1 / 12 | 11 / 12 | 4 / 12 | 0.288 | – |

All 48 outputs are in `records/gen-check.json`.

What we saw (our reading of the outputs, not a score):
- Greedy, thinking off or on: for 4–5 of 12 prompts the model copies the prompt and repeats it, or repeats one
  character or phrase until the limit (e.g. `初日・初日・…`, `_ _ _ …`). Several "answers" restate the request
  instead of answering it.
- With thinking on, in 7 of 12 prompts (both greedy and sampling) the reasoning did not end within 256 tokens; in the
  other 5 the model closed the think block at once and then copied the prompt, looped, or wrote off-topic text.
  The reasoning starts as fluent English but drifts (wrong facts, invented devices, run-on lists).
- Default sampling, thinking off: mixed-script noise, made-up tool calls, and loops appear (e.g. the arithmetic
  answer `760` followed by `合計元元元…`).
- None of the 48 outputs contains a Python function definition (`def `), including the two Python prompts.

### Tool calls with a constrained output format (dry run)

5 Terminal-Bench 2.1 task instructions, 3 steps each, the output forced by a JSON schema to
`{"command": ..., "note": ...}`; after each step a fixed fake shell output was returned. **No command was executed.**
Run on an A100 with the same weights. Valid JSON: 15/15 with thinking off, 12/15 with low and with max effort (the 6
failures ran into the 160-token limit inside the command string). In 9 steps the model copied the placeholder
`<one shell command>` from the prompt; many steps repeat the previous command, and no task moved forward past the
first step. Constraining the format fixes the format, not the content (`records/tool-dry.json`).

## Speed and memory (measured)

Environment for all local numbers: Windows 11 + **WSL2** Ubuntu 24.04 (56 GB given to WSL), RTX 5060 Ti 16 GB,
64 GB RAM, the GGUF on the Windows NTFS drive and **read from WSL over `/mnt/c` (9P)**. CUDA build, `-ngl 99
--cpu-moe --moe-cache-mib 5120 -t 12 -ub 512`, no mmap (`--load-mode none`).

| measure | value |
| --- | --- |
| load (no mmap), nq-logprob | 263.6–269.8 s |
| load (no mmap), llama-server | 280.3 s and 289.6 s (two starts) |
| of which reading the file over 9P (`dd` to /dev/null) | 204.9 s (264 MB/s); the remaining ~60 s is everything else (estimate) |
| prefill, 512 tokens | 81.04 tok/s |
| decode, 512 tokens | 10.36 tok/s |
| decode in llama-server, 256-token answers (median of 12) | 9.5–10.4 tok/s |
| peak RSS | 42.9 GiB |
| peak VRAM | 14,997 MiB |
| mmap, first load (WSL page cache dropped) | stopped after 6.5 min: memory grew at about 25 MiB/s, so a full load would take over 30 min (estimate) |
| mmap, second load | not measured |

Other settings measured with 1,327 tokens: no MoE cache 52.4 / 8.40 tok/s (prefill / decode), VRAM 10.4 GB;
MoE cache 4096 MiB 74.2 / 9.12 tok/s, VRAM 14.5 GB. **Not measured**: native Windows, native Linux with the file on
ext4, mmap on a native file system. Expect the load to be faster there (estimate: 9P was the bottleneck).

## Not measured

- Speed and loading on native Windows and on native Linux with the file on ext4 (all local numbers above are WSL2
  reading the file from the Windows drive over `/mnt/c`).
- WikiText perplexity with the harness, HellaSwag, ARC, WinoGrande, TruthfulQA, GSM8K, IFEval, and any long-generation,
  coding or agent benchmark (one Terminal-Bench pilot on an A100 errored on all 3 trials before any task was scored).
- Long contexts (all runs used at most 4,096 tokens of context).
- Other GPUs, other llama.cpp versions, mmap on a native file system.

## Why the quality is low (estimates)

These are **estimates** with the evidence we have, not established causes.
- The expert factorization itself (estimate): the PyTorch factor product and the GGUF give the same MMLU answers on 35 of
  36 questions, and the llama.cpp vs PyTorch differences are small on average (mean |Δ log p| ≈ 0.04), so the loss is
  in the factors, not in the conversion.
- Calibration coverage (estimate): with 64 × 2048 calibration tokens, the number of tokens routed to some experts in
  layers 18–28 was low (10th percentile 39–76 tokens per expert on 16 sequences), so those experts were fitted on
  little data.
- No final scale tuning (estimate): the paper's last step was skipped.
- Next-token agreement with the parent was only 74.25% (KL 0.6005) even on the calibration windows the factors were
  fitted on, and 67.57% (KL 1.20) on held-out text.
- Keeping the 32 most-used experts per layer at the parent's precision recovered only part of the gap (KL 1.20 → 0.99,
  estimate from one document), so the loss is spread over many experts, not only the busiest ones (estimate).

## Hardware

| machine | how | result |
| --- | --- | --- |
| RTX 5060 Ti 16 GB + 64 GB RAM (WSL2 with 56 GB) | experts in RAM (`--cpu-moe`), rest on GPU, MoE cache 5120 MiB | works; see Speed |
| A100 80 GB (cloud) | all layers on the GPU | prefill 641.7 tok/s, decode 45.66 tok/s (1,327 tokens), VRAM peak 52,037 MiB, load 64.6 s |
| CPU only (same desktop, 12 threads) | no GPU | prefill 12.44 tok/s, decode 3.00 tok/s, RSS 51.8 GiB |

At least about 48 GB of RAM plus a 16 GB GPU, or one 80 GB GPU, is needed (estimate from the measured RSS and VRAM).

## Citation

NanoQuant: arXiv:2602.06694 (Samsung Research). Parent: dealignai/GLM-5.3-Flash-UNCENSORED-FP8. GLM-5.3-Flash: zai-org.
