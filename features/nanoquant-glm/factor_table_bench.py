"""未学習の 16×32 順伝播を、1 本の校正窓で測る。ゲートには入れない。"""
import json
import math
import time

import torch
from torch import nn

from factor_table import VOCAB, FactorTable, load_factors

FACTOR = r"C:\Users\user\nanoquant-work\pipeline-factors\layer-00.json"
OTHER = r"C:\Users\user\nanoquant-work\pipeline-factors\layer-03.json"
CALIB = r"C:\Users\user\nanoquant-work\calib-windows.json"
OUT = r"C:\Users\user\nanoquant-work\factor-table-bench.json"


def measure(model, window, seed):
    device = model.factor.device
    model.eval()
    if not torch.isfinite(model.factor).all() or tuple(model.factor.shape) != (16, 32):
        raise SystemExit("因子の復元が 16×32 の有限値ではない")
    tokens = 256
    reps = 20
    torch.manual_seed(seed)
    if device.type == "cuda":
        torch.cuda.manual_seed_all(seed)
    ids = torch.randint(0, VOCAB, (tokens,), device=device)

    def step():
        with torch.inference_mode():
            return model(ids)

    for _ in range(3):
        step()
    if device.type == "cuda":
        torch.cuda.synchronize()
    started = time.perf_counter()
    for _ in range(reps):
        step()
    if device.type == "cuda":
        torch.cuda.synchronize()
    elapsed = time.perf_counter() - started

    source = torch.tensor(window[:-1], dtype=torch.long)
    target = torch.tensor(window[1:], dtype=torch.long)
    if int(source.min()) < 0 or int(target.max()) >= VOCAB:
        raise SystemExit("校正の番号が語彙の外")
    loss = nn.CrossEntropyLoss(reduction="sum")
    total = 0.0
    count = 0
    for start in range(0, source.numel(), 64):
        chunk_in = source[start : start + 64].to(device)
        chunk_out = target[start : start + 64].to(device)
        with torch.inference_mode():
            total += float(loss(model(chunk_in), chunk_out))
        count += int(chunk_out.numel())
    return {
        "device": torch.cuda.get_device_name(0) if device.type == "cuda" else "cpu",
        "factorShape": [16, 32],
        "factorFinite": True,
        "vocab": VOCAB,
        "timedTokens": tokens,
        "repetitions": reps,
        "elapsedSeconds": elapsed,
        "tokensPerSecond": tokens * reps / elapsed,
        "nextTokenCount": count,
        "meanNllNats": total / count,
        "uniformNllNats": math.log(VOCAB),
    }


def main():
    factors = load_factors(FACTOR)
    same = factors == load_factors(OTHER)
    with open(FACTOR, encoding="utf-8") as handle:
        recorded = json.load(handle)["finalRelativeError"]
    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    model = FactorTable(factors).to(device)
    with open(CALIB, encoding="utf-8") as handle:
        window = json.load(handle)[0]
    report = measure(model, window, seed=0)
    report["factorsSameAsLayer03"] = same
    report["recordedRelativeError"] = recorded
    report["trained"] = False
    with open(OUT, "w", encoding="utf-8") as handle:
        json.dump(report, handle, ensure_ascii=False, indent=2)
        handle.write("\n")
    print(json.dumps(report, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
