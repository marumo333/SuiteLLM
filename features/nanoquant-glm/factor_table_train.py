"""校正の 1 本を残し、埋め込みと出力表だけを更新してから同じ測定を行う。"""
import json

import torch
from torch import nn

from factor_table import VOCAB, FactorTable, load_factors
from factor_table_bench import CALIB, FACTOR, measure

EPOCHS = 5
CHUNK = 256
LR = 1e-3
SEED = 0
OUT = r"C:\Users\user\nanoquant-work\factor-table-compare.json"
WEIGHTS = r"C:\Users\user\nanoquant-work\factor-table.pt"
BEFORE = r"C:\Users\user\nanoquant-work\factor-table-bench.json"


def train_epoch(model, windows, device):
    model.train()
    loss_fn = nn.CrossEntropyLoss()
    optimizer = model.optimizer
    total = 0.0
    count = 0
    for window in windows:
        source = torch.tensor(window[:-1], dtype=torch.long)
        target = torch.tensor(window[1:], dtype=torch.long)
        if int(source.min()) < 0 or int(target.max()) >= VOCAB:
            raise SystemExit("校正の番号が語彙の外")
        for start in range(0, source.numel(), CHUNK):
            chunk_in = source[start : start + CHUNK].to(device)
            chunk_out = target[start : start + CHUNK].to(device)
            optimizer.zero_grad(set_to_none=True)
            loss = loss_fn(model(chunk_in), chunk_out)
            loss.backward()
            optimizer.step()
            total += float(loss.detach()) * int(chunk_in.numel())
            count += int(chunk_in.numel())
    return total / count


def main():
    torch.manual_seed(SEED)
    factors = load_factors(FACTOR)
    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    if device.type == "cuda":
        torch.cuda.manual_seed_all(SEED)
    model = FactorTable(factors).to(device)
    frozen = model.factor.detach().cpu().clone()
    model.optimizer = torch.optim.AdamW(model.parameters(), lr=LR, weight_decay=0.01)
    with open(CALIB, encoding="utf-8") as handle:
        windows = json.load(handle)
    with open(BEFORE, encoding="utf-8") as handle:
        first = json.load(handle)
    held_out = windows[0]
    train_windows = windows[1:]
    before = measure(model, held_out, seed=SEED)
    epoch_nll = []
    for epoch in range(EPOCHS):
        nll = train_epoch(model, train_windows, device)
        epoch_nll.append(nll)
        print(f"epoch {epoch + 1} trainNll {nll}", flush=True)
    if not torch.equal(model.factor.detach().cpu(), frozen):
        raise SystemExit("固定した因子が変わった")
    after = measure(model, held_out, seed=SEED)
    torch.save(
        {"embed": model.embed.state_dict(), "out": model.out.state_dict(), "seed": SEED, "epochs": EPOCHS},
        WEIGHTS,
    )
    report = {
        "epochs": EPOCHS,
        "learningRate": LR,
        "heldOutWindow": 0,
        "trainWindows": len(train_windows),
        "trainNllNats": epoch_nll,
        "firstRun": {
            "meanNllNats": first["meanNllNats"],
            "tokensPerSecond": first["tokensPerSecond"],
            "uniformNllNats": first["uniformNllNats"],
            "trained": first["trained"],
        },
        "beforeThisTraining": before,
        "afterTraining": after,
    }
    with open(OUT, "w", encoding="utf-8") as handle:
        json.dump(report, handle, ensure_ascii=False, indent=2)
        handle.write("\n")
    print(json.dumps(report, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
