# SuiteLLM

パッケージ名は `marumo-cloud`。Cursor、Claude Code、Codex で同じ契約を使うハーネスのテンプレートと、その上で区切った量子化の実験を同じリポジトリに置く。対象は席・正本・ゲート・cycle（[ADR 0039](docs/decisions/0039-harness-template-cycle-graph.md)）。
ライセンスは [MIT](LICENSE)（Copyright (c) 2026 marumo333）。

手順の本体は [TEMPLATE.md](TEMPLATE.md)。用語は [docs/GLOSSARY.md](docs/GLOSSARY.md)。ここに無い名前は作らない。

## 区切った実験

`features/nanoquant-glm/` は、ガードレールを外した親チェックポイント [`dealignai/GLM-5.3-Flash-UNCENSORED-FP8`](https://huggingface.co/dealignai/GLM-5.3-Flash-UNCENSORED-FP8) を、Samsung Research の NanoQuant（arXiv:2602.06694）で低ランクの ±1 因子に分解した記録である。アーキテクチャは GLM-5.3-Flash（321,323,031,390 パラメータ、アクティブ 18B、45 層、ルーティングされるエキスパート 288、top-8）。分解の入力は親チェックポイントであり、元の `zai-org/GLM-5.3-Flash` は入力にしない。

本番のパックは、ルーティングされるエキスパートだけをランク 1408（実効 1.04296875 bit）で分解し、それ以外は親の型から取り `Q8_0` にした。2026-11-23 に埋め込み、層 0 から 44、出力層まで終えている。推論は llama.cpp のコミット `8d60873dfb8619f2b5ed31adfbab07cccb40db5c` に [`features/nanoquant-glm/release/llama.cpp-nq.diff`](features/nanoquant-glm/release/llama.cpp-nq.diff) を当てた版で行う。素の llama.cpp は変換後の GGUF を読めない。GGUF は 54,163,174,880 バイト（1,635 テンソル）だった。

図の正は [`docs/architecture/quant-factor.mmd`](docs/architecture/quant-factor.mmd) ほか。README には画像だけを出す。実線は進む段、破線は外した段である。

### 1枚の分解

ルーティングされるエキスパートの 1 行列を、ランク 1408 の +1 と -1、および行と列の尺度に分ける。エキスパート以外は分解しない。

![1枚の分解](docs/architecture/quant-factor.gif)

### 本番のパック

校正は WikiText-2 の 64 本。エキスパートだけを分解し、GGUF では U と V を Q1_0、s2 を F16、ほかの 2 次元を Q8_0 にする。スケール調整は省く。

![本番のパック](docs/architecture/quant-pack.gif)

### 推論の積

入力に s2 を掛け、V と U の 2 回の積で戻す。読むのは `llama.cpp-nq.diff` を当てた llama.cpp である。

![推論の積](docs/architecture/quant-infer.gif)

`mmlu` の 5-shot は、記録 [`features/nanoquant-glm/records/mmlu.json`](features/nanoquant-glm/records/mmlu.json) の正答率を設計が丸めた値で、1,026 問が 0.5643、各科目の先頭 4 問を集めた 228 問が 0.5482 である。228 問の親の報告値は [`features/nanoquant-glm/parent-reported.json`](features/nanoquant-glm/parent-reported.json) の 91.2% で、差は設計の品質の線（標準誤差の 2 倍）を超えている。校正に使っていない文では perplexity の比が 3 を超え、生成は繰り返しや崩れた文に落ちる。コード、エージェント、道具の呼び出しには使えない。数値の出典と切り分けは [`features/nanoquant-glm/design.md`](features/nanoquant-glm/design.md) の「結果と区切り」。公開用の下書きは [`features/nanoquant-glm/release/MODEL_CARD.md`](features/nanoquant-glm/release/MODEL_CARD.md)。

2026-12-04 の人の決定で、GLM はここで区切った。公開先 `marumo333/GLM-5.3-Flash-UNCENSORED-NanoQuant` には上げていない。親のシャード、パック、GGUF は消した。残るのは設計、振る舞い、テスト、測定の記録、公開物の下書きである。重みを消したので、上の測りは手元では再現できない。親チェックポイントは Hugging Face から取り直せる。パックの因子を作り直す計算は、設計の見積もりで約 1 週間である。品質の線に当たったあとの測り直しはしない。

見積もりとランクの契約は [`features/nanoquant-glm/requirements.md`](features/nanoquant-glm/requirements.md)。ゲートは重みを入力にしない。進み具合の画面は `features/nanoquant-glm/progress/` にあり、完了の一覧は [`features/nanoquant-glm/tasks.md`](features/nanoquant-glm/tasks.md) である。

## 実行環境

開発は Cursor、Claude Code、Codex。実行は Node.js 22 系と pnpm 10.33.3（corepack）。ゲート（`feature-gate` / OPA）は Linux amd64 の CI と、各ホストの commit 前 hook で通す。macOS、Windows、Linux arm64 ではゲートは動かない。OPA と ripgrep は `scripts/ensure-opa.mjs` と `scripts/ensure-rg.mjs` が `.tools/` へ digest 検証付きで取る。
手元の clone は閲覧と、空リポへの載せに使う。commit とゲートはクラウドまたは Actions で通す。

## 何をするか

- 席: 親はホストの既定。モデル ID は指定しない。検証は親が契約と feature-gate を実行する。検証用の subagent は出さない
- 機能の正本は `features/<slug>/` の振る舞いとテスト。機能ごとに ADR、レビュー、proposed、admitted は作らない
- ゲート: `node scripts/feature-gate.mjs`。policy、契約、`cycle/events.jsonl` の根を見る。自己改善の点火そのものではない
- 管理: skill の使用と省略を `cycle/` に書き、ノード、辺、状態の 3 指標で計る
- 再起: 人間がマージすると次の cycle が開く。Feature 票は開かない。エージェントは自動起動しない
- パッケージ: pnpm（[ADR 0041](docs/decisions/0041-pnpm-package-manager.md)）
- commit: hook 必須。主語は `feat:` / `fix:` / `docs:` 等 + 日本語（[ADR 0042](docs/decisions/0042-always-on-precommit-ja-conventional.md)）。`--no-verify` は拒否される

## 3つのプロバイダ

対応するのは Cursor、Claude Code、Codex の 3 つ。どれで開いても同じ [`AGENTS.md`](AGENTS.md) と [`.claude/AGENTS.md`](.claude/AGENTS.md) を読む。

- Cursor は `.cursor/hooks.json` と `AGENTS.md`
- Claude Code は `AGENTS.md` と `.claude/AGENTS.md` と `.claude/settings.json`
- Codex は `AGENTS.md` と `.codex/hooks.json`

`CLAUDE.md` は置かない。スキルは `.claude/skills` にあり、Codex は `.agents/skills` から同じディレクトリを読む。`pnpm install` は git hooks を入れる。クラウドも手元もプロバイダとモデルは聞かない。実行はホストの既定。答えは共有の yaml には書かない。

## 最初にやること

どのホストでも clone 後は `pnpm install`（git hooks も入る）。プロバイダとモデルは聞かない。実行はホストの既定。プロダクトの始め方は [TEMPLATE.md](TEMPLATE.md) の「プロダクトを始める」。機能ごとに ADR は起票しない。

空リポへ載せる手順は [TEMPLATE.md](TEMPLATE.md)。

クラウドの起動は git clone のあと初期化する。`.cursor/environment.json` の install は `pnpm install --frozen-lockfile` のあと `node scripts/init.mjs --product` を呼び、続けて `git checkout -- docs cycle` で記録を戻す。初期化は、プロダクトの remote なら `cycle/` と `docs/` を空の周に戻す。`cycle/events.jsonl` は空の `C-0001` になり、`required-cycle.json` と `model-routing.yaml` と `code-quality.yaml` は残る。`docs/decisions/` と `docs/GLOSSARY.md` と `docs/multi-agent-and-pins.md` は残し、`docs/learnings.md` は日付付きの記録を落とす。調査と `docs/architecture/` の図は落ちる。残す remote は `marumo333/marumo333-cloud` と `marumo333/cursor-harness` で、テンプレートの remote では消さない。このリポジトリの origin は `marumo333/SuiteLLM` なので、`--product` は蓄積を空にする。戻す checkout を外すと、図と周の記録が消え、ハーネスのテストが落ちる。

完了はクラウドまたは Actions 上で `node scripts/feature-gate.mjs` が緑であること。ハーネスにテストがある変更は `pnpm test` が緑であること（[ADR 0016](docs/decisions/0016-definition-of-done.md)）。

```bash
pnpm install
pnpm test
pnpm opa:test
pnpm opa:gate
```

`opa:test` は `node scripts/feature-gate.mjs --test`、`opa:gate` は引数なしの feature-gate である。

## アーキテクチャ

このハーネスは席、ゲート、cycle で回る。入力は人間の依頼と `features/<slug>/` の振る舞いである。実行は席、token効率化は code-mode と packet、品質ゲートは hooks と OPA と feature-gate、成果は振る舞いのテストと `docs/decisions/` と policy、フィードバックは次の cycle である。監査の主体は親である。モデル ID は指定しない。Uber の Gateway や艦隊は置かない。feature-gate は OPA の判定と契約とレビュー上限を実行する。canon の一覧は opa test が見る。差分の被覆には使わない。正本へは書かない。量子化の図は上の 3 枚である。

### 入口

クラウドの起動は git clone のあと初期化する。三つの入口は同じ `AGENTS.md` を読む。実行はホストの既定。プロバイダとモデルは聞かない。

### モデルとレビュー

常時の席は親である。実行モデルはホストの既定。計画確認のあと、ファイルが重ならないスライスはホストの既定で同時に進めるのが既定。重なるファイルは親が書く。枝に分けて後からマージする十数体は入れない。完成は 1 本の PR。型の正解は `tsc --noEmit`。品質の指摘は親が 1 回、直す、検討、記録、却下に分ける。コードを変えるのは直すだけ。緑のあと二周目は開かない。backend-architect は重ならないスライスの前だけ、security-reviewer は人が明示した 1 回だけである。verifier と reflector は起動せず、feature-gate が 0 回で拒否する。

モデル ID は指定しない。役割と effort は `cycle/model-routing.yaml` に残す。ゲートが見るのは席トークンと件数と effort の幅で、ホストの製品スラッグは見ない。どの agent の定義にも `model:` は置かない。根拠は [モデルの層と並列実行](docs/multi-agent-and-pins.md)。

実行の一覧は Cursor のクラウド実行面で見る。このリポジトリは席の許可とゲートである。数十体を `packet.rego` の席にはしない。根拠は [モデルの層と並列実行](docs/multi-agent-and-pins.md)。

### 監査

受付、計画確認、重ならないスライスは同時、重なるファイルは親、契約と feature-gate、公開、の順で進む。完成は 1 本の PR。
必須の辺は無い。検証用の subagent は出さない。
feature-gate は判定であり、正本へは書かない。正本へ入るのは人間のマージだけ。

### ランタイム

席と強制の層。子へ渡すのは packet だけ。会話履歴と `docs/learnings.md` の全文は継がない。
hooks を踏むのは実装の commit。feature-gate は判定であり、正本へは書かない。
`packet.canon` の deny は `cycle-record` が dispatch を書くときに評価する。

### 再起的自己改善

人間のマージが点火する。`cycle-after-merge` は承認を記録し、次の cycle を開く。Feature 票は作らない。エージェントは自動起動しない。人が残す判断は `docs/decisions/` と `features/<slug>/` である。

## 構成

```
AGENTS.md                 Cursor、Claude Code、Codex が読む契約
.claude/AGENTS.md         ハーネスの正本
.claude/                  エージェント、skill、hook
.cursor/                  Cursor の hook とクラウドの install
.codex/                   Codex の hook
.agents/skills            .claude/skills へのリンク
contracts/                型と振る舞いの契約
cycle/                    周の記録と席のピン
docs/decisions/           人の判断
docs/GLOSSARY.md          用語。ここに無い名前は作らない
docs/learnings.md         実行のメモ
docs/architecture/        図の mermaid と gif
features/nanoquant-glm/   区切った実験の設計、テスト、記録、公開の下書き
policy/                   OPA（ゲートと cycle）
scripts/                  feature-gate、cycle、githooks、commit-msg
TEMPLATE.md               空リポへ載せる手順と、プロダクトの始め方
```

プロダクトの始め方は [TEMPLATE.md](TEMPLATE.md) の「プロダクトを始める」。人の判断は [`docs/decisions/`](docs/decisions/)。
