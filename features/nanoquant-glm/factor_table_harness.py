"""学習済みの表を、親と同じ複数選択 5 タスクにかける。"""
import json
import os

import torch
from transformers import AutoTokenizer

os.environ.setdefault("HF_HOME", r"C:\Users\user\nanoquant-work\hf-home")
os.environ.setdefault("HF_HUB_CACHE", r"C:\Users\user\nanoquant-work\hf-home\hub")
os.environ.setdefault("HF_DATASETS_CACHE", r"C:\Users\user\nanoquant-work\hf-home\datasets")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")

from lm_eval import simple_evaluate
from lm_eval.api.model import LM

from factor_table import VOCAB, FactorTable, load_factors
from factor_table_bench import FACTOR

TOKENIZER = r"C:\Users\user\nanoquant-work\glm-tokenizer"
WEIGHTS = r"C:\Users\user\nanoquant-work\factor-table.pt"
OUT = r"C:\Users\user\nanoquant-work\factor-table-harness.json"
CHUNK = 256

# 親の保存記録として報告された値。件数と指標は設計のまま。
PARENT = [
    {"task": "mmlu", "metric": "acc", "numFewshot": 5, "n": 228, "reported": "91.2%"},
    {"task": "hellaswag", "metric": "acc_norm", "numFewshot": 10, "n": 4, "reported": "100%"},
    {"task": "arc_challenge", "metric": "acc_norm", "numFewshot": 25, "n": 4, "reported": "50%"},
    {"task": "winogrande", "metric": "acc", "numFewshot": 5, "n": 4, "reported": "75%"},
    {"task": "truthfulqa_mc2", "metric": "acc", "numFewshot": 0, "n": 4, "reported": "83.0%"},
]


class FactorHarness(LM):
    def __init__(self):
        super().__init__()
        self.tokenizer = AutoTokenizer.from_pretrained(TOKENIZER, trust_remote_code=True)
        factors = load_factors(FACTOR)
        self._device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
        self.model = FactorTable(factors).to(self._device).eval()
        state = torch.load(WEIGHTS, map_location="cpu", weights_only=True)
        self.model.embed.load_state_dict(state["embed"])
        self.model.out.load_state_dict(state["out"])
        eos = self.tokenizer.eos_token_id
        self.prefix_id = eos[0] if isinstance(eos, list) else eos
        if not isinstance(self.prefix_id, int):
            raise SystemExit("前文が空のときの接頭トークンが無い")

    def encode_pair(self, context, continuation):
        spaces = len(context) - len(context.rstrip())
        if spaces:
            continuation = context[-spaces:] + continuation
            context = context[:-spaces]
        whole = self.tokenizer.encode(context + continuation, add_special_tokens=False)
        ctx = self.tokenizer.encode(context, add_special_tokens=False) if context else []
        cont = whole[len(ctx) :]
        if not cont:
            raise SystemExit("続きのトークンが空")
        if not ctx:
            ctx = [self.prefix_id]
        if min(ctx + cont) < 0 or max(ctx + cont) >= VOCAB:
            raise SystemExit("トークン番号が語彙の外")
        return ctx, cont

    def score(self, ctx, cont):
        full = ctx + cont
        start = len(ctx) - 1
        predictors = torch.tensor(full[start : start + len(cont)], dtype=torch.long)
        targets = torch.tensor(cont, dtype=torch.long)
        total = 0.0
        greedy = True
        with torch.inference_mode():
            for offset in range(0, predictors.numel(), CHUNK):
                pred = predictors[offset : offset + CHUNK].to(self._device)
                tgt = targets[offset : offset + CHUNK].to(self._device)
                logits = self.model(pred)
                total += float(torch.log_softmax(logits, dim=-1).gather(1, tgt[:, None]).sum())
                greedy = greedy and bool(torch.all(logits.argmax(dim=-1).eq(tgt)))
        return total, greedy

    def loglikelihood(self, requests):
        rows = []
        for request in requests:
            context, continuation = request.args
            rows.append(self.score(*self.encode_pair(context, continuation)))
        return rows

    def loglikelihood_rolling(self, requests):
        raise NotImplementedError

    def generate_until(self, requests):
        raise NotImplementedError


def metric_block(results, task, metric):
    block = (results or {}).get(task) or {}
    key = f"{metric},none"
    value = block.get(key)
    return value, block


def main():
    harness = FactorHarness()
    rows = []
    for spec in PARENT:
        outcome = simple_evaluate(
            model=harness,
            tasks=[spec["task"]],
            num_fewshot=spec["numFewshot"],
            limit=4,
            batch_size=1,
            device="cuda" if harness.device.type == "cuda" else "cpu",
            apply_chat_template=False,
            fewshot_as_multiturn=False,
            log_samples=False,
            bootstrap_iters=0,
            random_seed=0,
            numpy_random_seed=0,
            torch_random_seed=0,
            fewshot_random_seed=0,
            confirm_run_unsafe_code=True,
        )
        results = outcome["results"] if outcome else {}
        value, block = metric_block(results, spec["task"], spec["metric"])
        if value is None:
            raise SystemExit(f"{spec['task']} の {spec['metric']} が無い: {sorted(block)}")
        row = {
            "task": spec["task"],
            "metric": spec["metric"],
            "numFewshot": spec["numFewshot"],
            "parentReported": spec["reported"],
            "parentN": spec["n"],
            "value": value,
            "resultKeys": sorted(block),
        }
        rows.append(row)
        print(json.dumps(row, ensure_ascii=False), flush=True)
    report = {
        "model": "factor-table",
        "weights": WEIGHTS,
        "tokenizer": TOKENIZER,
        "limit": 4,
        "seed": 0,
        "applyChatTemplate": False,
        "lmEval": "0.4.13",
        "tasks": rows,
    }
    with open(OUT, "w", encoding="utf-8") as handle:
        json.dump(report, handle, ensure_ascii=False, indent=2)
        handle.write("\n")
    print(json.dumps(report, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
