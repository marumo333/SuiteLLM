"""16×32 の因子に埋め込みと出力表を足した順伝播。"""
import unittest

import torch

from factor_table import VOCAB, FactorTable, reconstruct


def term(scale=1.0):
    return {
        "so": [scale] * 16,
        "si": [1.0] * 32,
        "U": [1] * (16 * 4),
        "V": [1] * (4 * 32),
    }


class FactorTableTest(unittest.TestCase):
    def test_one_term_is_output_16_by_input_32(self):
        weight = reconstruct([term()])
        self.assertEqual(tuple(weight.shape), (16, 32))
        self.assertTrue(torch.equal(weight, torch.full((16, 32), 4.0)))

    def test_forward_logits_are_finite_and_factor_is_fixed(self):
        model = FactorTable([term(), term()])
        self.assertEqual(model.embed.weight.shape, (VOCAB, 32))
        self.assertEqual(model.out.weight.shape, (VOCAB, 16))
        self.assertEqual(model.embed.weight.numel() + model.out.weight.numel(), 7_434_240)
        self.assertFalse(model.factor.requires_grad)
        self.assertEqual(model.factor.numel(), 512)
        model.embed.weight.data.fill_(1.0)
        model.out.weight.data.zero_()
        tokens = torch.zeros(3, dtype=torch.long)
        logits = model(tokens)
        self.assertEqual(tuple(logits.shape), (3, VOCAB))
        self.assertTrue(torch.isfinite(logits).all())
        hidden = model.hidden(tokens)
        self.assertEqual(tuple(hidden.shape), (3, 16))
        self.assertTrue(torch.allclose(hidden, torch.full((3, 16), 256.0)))

    def test_step_updates_tables_and_keeps_factor(self):
        torch.manual_seed(0)
        model = FactorTable([term()], vocab=8)
        frozen = model.factor.detach().clone()
        optimizer = torch.optim.SGD(model.parameters(), lr=1e-3)
        source = torch.tensor([0, 1, 2, 3])
        target = torch.tensor([1, 2, 3, 0])
        loss = torch.nn.functional.cross_entropy(model(source), target)
        first = float(loss.detach())
        for _ in range(20):
            optimizer.zero_grad()
            loss = torch.nn.functional.cross_entropy(model(source), target)
            loss.backward()
            optimizer.step()
        self.assertTrue(torch.equal(model.factor, frozen))
        self.assertLess(float(loss.detach()), first)


if __name__ == "__main__":
    unittest.main()
