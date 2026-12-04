#!/usr/bin/env python3
# NanoQuant: convert_hf_to_gguf.py for GLM-5.3-Flash (glm5-next), with the routed experts of the chosen layers
# taken from the NanoQuant .nq files instead of the checkpoint.
#
# For each expert projection of a chosen layer it writes
#   blk.N.ffn_{gate,up,down}_exps.weight  Q1_0 {n_in, rank, n_expert}     factor V, block scale 1
#   blk.N.ffn_{gate,up,down}_exps.nq_u    Q1_0 {rank, n_out, n_expert}    factor U, block scale |s1| of the row
#   blk.N.ffn_{gate,up,down}_exps.nq_s2   F16  {n_in, 1, n_expert}        |s2|
# so that W = diag(s1) U V diag(s2) (see llama_model::nq_factor and llm_graph_context::build_lora_mm_id).
#
# .nq (pack-desktop.py write_factor): "<4i" rows, cols, rank, milli; U signs rows x rank and V signs rank x cols,
# row-major, np.packbits(bitorder="little"), bit 1 = -1; s1 fp16 x rows; s2 fp16 x cols.
# Q1_0 (ggml-common.h): 128 elements per block, { ggml_half d; uint8_t qs[16]; }, bit j%8 of qs[j/8], 1 = +d.
#
# usage (the NanoQuant options come first, the rest goes to convert_hf_to_gguf.py):
#   python convert_nq.py --nq-tensors <pack>/tensors [--nq-layers all|3,4] [--yes] <model dir> --outtype bf16 --no-mtp --outfile x.gguf
#     without --yes it only prints the plan (disk, shards, .nq check) and exits
#     metadata (name, base models, tags, size label) can be set with convert_hf_to_gguf.py --metadata <json>;
#     --nq-file-type q1_0 writes general.file_type = MOSTLY_Q1_0
#   python convert_nq.py --nq-tensors <pack>/tensors --nq-selftest 3 --nq-selftest-experts 8 --outfile small.gguf
#     writes the factors of a few experts of one layer to a small GGUF, reads it back and compares the bytes
import argparse
import json
import shutil
import struct
import sys
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "gguf-py"))
import gguf  # noqa: E402

QK = 128
BLOCK = 2 + QK // 8
PROJ_TO_TENSOR = {"gate_proj": "ffn_gate_exps", "up_proj": "ffn_up_exps", "down_proj": "ffn_down_exps"}
N_LAYERS = 45
N_DENSE = 3
N_EXPERTS = 288
OUTTYPE = "auto"


def q1_0_rows(bits: np.ndarray, n_rows: int, row_len: int, scales: np.ndarray) -> np.ndarray:
    per_row = row_len // QK
    qs = np.bitwise_not(bits.reshape(n_rows * per_row, QK // 8))  # .nq: 1 = -1, Q1_0: 1 = +d
    out = np.empty((n_rows * per_row, BLOCK), dtype=np.uint8)
    out[:, 0:2] = np.repeat(scales.astype(np.float16), per_row).view(np.uint8).reshape(-1, 2)
    out[:, 2:] = qs
    return out.reshape(n_rows, per_row * BLOCK)


def nq_path(root: Path, layer: int, expert: int, proj: str) -> Path:
    return root / f"model.language_model.layers.{layer}.mlp.experts.{expert}.{proj}.weight.nq"


def nq_header(path: Path):
    with path.open("rb") as f:
        rows, cols, rank, milli = struct.unpack("<4i", f.read(16))
    expect = 16 + rows * rank // 8 + rank * cols // 8 + rows * 2 + cols * 2
    return rows, cols, rank, milli, expect


def read_nq(path: Path):
    blob = path.read_bytes()
    rows, cols, rank, _milli = struct.unpack_from("<4i", blob, 0)
    if rank % QK or cols % QK:
        raise ValueError(f"{path.name}: rank {rank} and cols {cols} must be multiples of {QK}")
    nu, nv = rows * rank // 8, rank * cols // 8
    off = 16
    u = np.frombuffer(blob, np.uint8, nu, off); off += nu
    v = np.frombuffer(blob, np.uint8, nv, off); off += nv
    s1 = np.abs(np.frombuffer(blob, np.float16, rows, off)); off += rows * 2
    s2 = np.abs(np.frombuffer(blob, np.float16, cols, off)); off += cols * 2
    if off != len(blob):
        raise ValueError(f"{path.name}: length {len(blob)} != {off}")
    return q1_0_rows(u, rows, rank, s1), q1_0_rows(v, rank, cols, np.ones(rank, np.float16)), s2.astype(np.float16)


def layer_factors(root: Path, layer: int, proj: str, experts: range):
    us, vs, s2s = [], [], []
    for xid in experts:
        u, v, s2 = read_nq(nq_path(root, layer, xid, proj))
        us.append(u); vs.append(v); s2s.append(s2[None, :])
    # numpy shapes (n_exp, rank, bytes), (n_exp, n_out, bytes), (n_exp, 1, n_in)
    return np.stack(vs), np.stack(us), np.stack(s2s)


_LAST = {"key": None, "value": None}


def _factors_once(root: Path, layer: int, proj: str, experts: range):
    """the writer asks for V, U and s2 of one projection one after another: build them once, keep only the last one"""
    key = (str(root), layer, proj, experts.start, experts.stop)
    if _LAST["key"] != key:
        _LAST["value"] = None
        _LAST["value"] = layer_factors(root, layer, proj, experts)
        _LAST["key"] = key
    return _LAST["value"]


def add_layer(writer, root: Path, layer: int, experts: range):
    """adds the factors as lazy tensors: the .nq files are read when the writer writes the tensor,
    so the 44 GB of factors are never held in memory at once"""
    from gguf.lazy import LazyNumpyTensor

    rows_cols = {}
    for proj in PROJ_TO_TENSOR:
        rows, cols, rank, _m, _e = nq_header(nq_path(root, layer, experts.start, proj))
        rows_cols[proj] = (rows, cols, rank)
    n = len(experts)
    for proj, tname in PROJ_TO_TENSOR.items():
        rows, cols, rank = rows_cols[proj]
        base = f"blk.{layer}.{tname}"
        shapes = {
            0: ((n, rank, cols // QK * BLOCK), np.uint8),   # V
            1: ((n, rows, rank // QK * BLOCK), np.uint8),   # U
            2: ((n, 1, cols), np.float16),                  # s2
        }
        lazies = []
        for idx in range(3):
            shape, dtype = shapes[idx]
            meta = LazyNumpyTensor.meta_with_dtype_and_shape(dtype, shape)
            fn = (lambda idx=idx, proj=proj: _factors_once(root, layer, proj, experts)[idx])
            lazies.append(LazyNumpyTensor(meta=meta, func=fn))
        writer.add_tensor(base + ".weight", lazies[0], raw_dtype=gguf.GGMLQuantizationType.Q1_0)
        writer.add_tensor(base + ".nq_u", lazies[1], raw_dtype=gguf.GGMLQuantizationType.Q1_0)
        writer.add_tensor(base + ".nq_s2", lazies[2], raw_dtype=gguf.GGMLQuantizationType.F16)


def parse_layers(spec: str):
    if spec == "all":
        return list(range(N_DENSE, N_LAYERS))
    return [int(x) for x in spec.split(",")]


def plan(nq_root: Path, layers, model_dir: Path, outfile: Path):
    """Prints what the conversion reads and writes; returns False if a .nq file is missing or bad, or space is short."""
    ok = True
    expert_bytes = 0
    bad = []
    for layer in layers:
        for xid in range(N_EXPERTS):
            for proj in PROJ_TO_TENSOR:
                p = nq_path(nq_root, layer, xid, proj)
                if not p.exists():
                    bad.append(f"missing {p.name}")
                    continue
                rows, cols, rank, _m, expect = nq_header(p)
                if p.stat().st_size != expect or rank % QK or cols % QK:
                    bad.append(f"bad {p.name}")
                    continue
                expert_bytes += rows * rank // QK * BLOCK + rank * cols // QK * BLOCK + cols * 2
    if bad:
        ok = False
    index = json.loads((model_dir / "model.safetensors.index.json").read_text(encoding="utf-8"))
    shards = sorted(set(index["weight_map"].values()))
    shard_bytes = sum((model_dir / s).stat().st_size for s in shards)
    # non-expert tensors as BF16 (2D and more) and F32 (1D), from the shard headers (see nonexpert_bytes.py)
    non_expert = 0
    for s in shards:
        with (model_dir / s).open("rb") as f:
            n = struct.unpack("<Q", f.read(8))[0]
            head = json.loads(f.read(n))
        head.pop("__metadata__", None)
        for key, meta in head.items():
            if not key.startswith(("model.language_model.", "lm_head.")) or ".mlp.experts." in key:
                continue
            if key.startswith("model.language_model.layers.") and int(key.split(".")[3]) >= N_LAYERS:
                continue  # the MTP layer, --no-mtp
            if key.endswith(("weight_scale_inv", ".weight_scale")):
                continue
            numel = int(np.prod(meta["shape"]))
            f32_2d = (key.endswith("mlp.gate.weight") or "conv1d" in key or "weights_proj" in key
                      or ".hc_" in key or "index_kpool_compress" in key)
            if len(meta["shape"]) < 2 or f32_2d:
                non_expert += numel * 4
            elif OUTTYPE == "q8_0" and meta["shape"][-1] % 32 == 0:
                non_expert += numel * 34 // 32
            else:
                non_expert += numel * 2
    dense_layers = [l for l in range(N_DENSE, N_LAYERS) if l not in layers]
    dense_bytes = len(dense_layers) * N_EXPERTS * 3 * 4096 * 2048 * 2
    out_dir = outfile.parent if outfile.parent.exists() else Path(".")
    free = shutil.disk_usage(out_dir).free
    # a WSL ext4 output reports the virtual disk; its file grows on the Windows drive that holds it (C: here)
    if str(outfile).startswith(("\\\\wsl", "//wsl")) or str(outfile).startswith("/home"):
        host = Path("C:\\") if sys.platform == "win32" else Path("/mnt/c")
        if host.exists():
            free = min(free, shutil.disk_usage(host).free)
    total = expert_bytes + non_expert + dense_bytes
    print(json.dumps({
        "nqLayers": layers,
        "denseExpertLayers": dense_layers,
        "nqFilesBad": bad[:10],
        "nqFilesBadCount": len(bad),
        "expertBytes": expert_bytes,
        "outtype": OUTTYPE,
        "nonExpertBytesEstimate": non_expert,
        "denseExpertBytesBf16Estimate": dense_bytes,
        "totalBytesEstimate": total,
        "outfile": str(outfile),
        "outFree": free,
        "shards": len(shards),
        "shardBytes": shard_bytes,
    }, indent=1))
    # keep 10 GiB free on the drive after writing
    if total + 10 * 1024**3 > free:
        print("not enough free space at the output (10 GiB must stay free)")
        ok = False
    return ok


def selftest(nq_root: Path, layer: int, n_exp: int, outfile: Path):
    experts = range(n_exp)
    writer = gguf.GGUFWriter(str(outfile), "glm5-next")
    add_layer(writer, nq_root, layer, experts)
    writer.write_header_to_file()
    writer.write_kv_data_to_file()
    writer.write_tensors_to_file()
    writer.close()
    reader = gguf.GGUFReader(str(outfile))
    got = {t.name: t for t in reader.tensors}
    result = {"file": str(outfile), "bytes": outfile.stat().st_size, "tensors": {}}
    for proj, tname in PROJ_TO_TENSOR.items():
        v, u, s2 = layer_factors(nq_root, layer, proj, experts)
        base = f"blk.{layer}.{tname}"
        for suffix, ref, qtype in ((".weight", v, "Q1_0"), (".nq_u", u, "Q1_0"), (".nq_s2", s2, "F16")):
            t = got[base + suffix]
            same = np.asarray(t.data).tobytes() == ref.tobytes()
            result["tensors"][base + suffix] = {"type": t.tensor_type.name, "ne": [int(x) for x in t.shape],
                                                "expectType": qtype, "sameBytes": same}
    print(json.dumps(result, indent=1))
    return all(v["sameBytes"] and v["type"] == v["expectType"] for v in result["tensors"].values())


def main():
    ap = argparse.ArgumentParser(add_help=False)
    ap.add_argument("--nq-tensors", required=True)
    ap.add_argument("--nq-layers", default="all")
    ap.add_argument("--nq-selftest", type=int, default=-1)
    ap.add_argument("--nq-selftest-experts", type=int, default=8)
    ap.add_argument("--yes", action="store_true")
    # general.file_type: the --outtype of the other tensors (q8_0 -> 7) by default; "q1_0" writes MOSTLY_Q1_0 (40),
    # since most of the bytes are the Q1_0 factors. The tensor types do not change.
    ap.add_argument("--nq-file-type", choices=["outtype", "q1_0"], default="outtype")
    own, rest = ap.parse_known_args()
    nq_root = Path(own.nq_tensors)
    outfile = Path(rest[rest.index("--outfile") + 1]) if "--outfile" in rest else None
    global OUTTYPE
    OUTTYPE = rest[rest.index("--outtype") + 1] if "--outtype" in rest else "auto"
    if outfile is None:
        raise SystemExit("--outfile is required")

    if own.nq_selftest >= 0:
        sys.exit(0 if selftest(nq_root, own.nq_selftest, own.nq_selftest_experts, outfile) else 1)

    layers = parse_layers(own.nq_layers)
    dirs = [a for a in rest if not a.startswith("-") and Path(a).is_dir()]
    if not dirs:
        raise SystemExit("the model directory is required")
    model_dir = Path(dirs[0])
    if "--no-mtp" not in rest:
        raise SystemExit("--no-mtp is required (the MTP layer is not packed)")
    if not plan(nq_root, layers, model_dir, outfile):
        raise SystemExit("plan check failed")
    if not own.yes:
        print("plan only; add --yes to convert")
        return

    sys.path.insert(0, str(ROOT))
    import convert_hf_to_gguf  # noqa: E402
    from conversion.glm import Glm5NextModel  # noqa: E402

    orig_modify = Glm5NextModel.modify_tensors
    seen: dict[int, int] = {}

    def modify_tensors(self, data_torch, name, bid):
        if ".mlp.experts." in name and bid is not None and bid < self.hparams["num_hidden_layers"] and bid in layers:
            n_experts = self.hparams["n_routed_experts"]
            seen[bid] = seen.get(bid, 0) + 1  # the checkpoint tensor is lazy and is not read
            if seen[bid] < n_experts * 3:
                return
            add_layer(self.gguf_writer, nq_root, bid, range(n_experts))
            return
        yield from orig_modify(self, data_torch, name, bid)

    Glm5NextModel.modify_tensors = modify_tensors
    if own.nq_file_type == "q1_0":
        orig_add_file_type = gguf.GGUFWriter.add_file_type

        def add_file_type(self, ftype):
            orig_add_file_type(self, gguf.LlamaFileType.MOSTLY_Q1_0)

        gguf.GGUFWriter.add_file_type = add_file_type
    sys.argv = [sys.argv[0]] + rest
    convert_hf_to_gguf.main()


if __name__ == "__main__":
    main()
