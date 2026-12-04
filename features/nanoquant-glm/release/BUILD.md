# Building the modified llama.cpp

This GGUF needs a modified llama.cpp. Stock llama.cpp cannot load it (the expert tensors are NanoQuant factors,
`blk.N.ffn_{gate,up,down}_exps.weight` = V, `.nq_u` = U, `.nq_s2` = s2).

## Source
- llama.cpp upstream commit `8d60873dfb8619f2b5ed31adfbab07cccb40db5c` (2026-11-22)
- `llama.cpp-nq.diff` in this repository: the full difference from that commit (5 files under `src/`, and the tools under `nq/`)

```
git clone https://github.com/ggml-org/llama.cpp
cd llama.cpp
git checkout 8d60873dfb8619f2b5ed31adfbab07cccb40db5c
git apply /path/to/llama.cpp-nq.diff
```

## Build (as measured: WSL2 Ubuntu 24.04, gcc 13.3, cmake 3.28.3, ninja 1.11.1, CUDA 12.9)
CUDA (set the architecture of your GPU; `120a-real` is the RTX 50 series, `80` is A100):
```
cmake -B build-cuda -G Ninja -DCMAKE_BUILD_TYPE=Release -DGGML_CUDA=ON -DCMAKE_CUDA_ARCHITECTURES=120a-real \
      -DGGML_NATIVE=OFF -DGGML_AVX2=ON -DGGML_FMA=ON -DGGML_F16C=ON -DLLAMA_CURL=OFF -DLLAMA_OPENSSL=OFF
cmake --build build-cuda -j 4 --target llama llama-server llama-bench
```
In a container without a GPU driver (no `libcuda.so.1`), add `-DCMAKE_EXE_LINKER_FLAGS=-Wl,--allow-shlib-undefined`.
The llama-server build tries to download a web UI archive; when that fails, the server builds without the UI.

CPU only: the same without `-DGGML_CUDA=ON` and the CUDA options.

## Run (as measured)
RTX 5060 Ti 16 GB + 64 GB RAM (experts in RAM, the rest on the GPU, a 5 GiB MoE cache on the GPU):
```
llama-server -m glm53flash-nq-q8_0.gguf --load-mode none -ngl 99 --cpu-moe --moe-cache-mib 5120 \
             -t 12 -ub 512 -c 4096 -np 1 --jinja
```
A100 80 GB (everything on the GPU): `-ngl 99` without `--cpu-moe`.

The MoE cache works with the factors (U and s2 are cached with V). `--load-mode none` (no mmap) was used in all measurements;
on WSL2 the file was read from the Windows drive (`/mnt/c`).

## Checks included under `nq/`
- `nq-logprob.cpp`: per-token log-probabilities by prefill and by decode, timings, layer dumps
- `nq-factor-case.cpp`, `nq-factor-cache-case.cpp`: the factor ops (and the MoE cache path) against a numpy reference
- `nq-gguf-read.cpp`: lists tensor types and shapes with the ggml GGUF reader
- `convert_nq.py`: the converter (see CONVERT.md)
