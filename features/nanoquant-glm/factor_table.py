"""16×32 の因子に、埋め込みと出力表を足した順伝播。表は学習しない。"""
import json

import torch
from torch import nn

VOCAB = 154_880
IN_WIDTH = 32
OUT_WIDTH = 16
RANK = 4


def reconstruct(factors):
    weight = torch.zeros(OUT_WIDTH, IN_WIDTH)
    for factor in factors:
        scale_out = torch.tensor(factor["so"], dtype=torch.float32)
        scale_in = torch.tensor(factor["si"], dtype=torch.float32)
        left = torch.tensor(factor["U"], dtype=torch.float32).reshape(OUT_WIDTH, RANK)
        right = torch.tensor(factor["V"], dtype=torch.float32).reshape(RANK, IN_WIDTH)
        weight = weight + scale_out[:, None] * (left @ right) * scale_in[None, :]
    return weight


def load_factors(path):
    with open(path, encoding="utf-8") as handle:
        payload = json.load(handle)
    return payload["factors"]


class FactorTable(nn.Module):
    def __init__(self, factors, vocab=VOCAB):
        super().__init__()
        self.embed = nn.Embedding(vocab, IN_WIDTH)
        self.out = nn.Linear(OUT_WIDTH, vocab, bias=False)
        self.register_buffer("factor", reconstruct(factors))

    def hidden(self, token_ids):
        return self.embed(token_ids) @ self.factor.transpose(0, 1)

    def forward(self, token_ids):
        return self.out(self.hidden(token_ids))
