# Eval — conventions for agents

Read `README.md` here and `docs/EVAL.md` before you run or change the eval.

## The OpenRouter evals key

The "SpainAssist Evals" OpenRouter workspace has an API key for model runs: $30 a month on the
key, $10 a day from the workspace's guardrail, no expiry (`infra/terraform/openrouter.tf`).
Terraform keeps it in its state, which only the main checkout can decrypt. Copy it to a file of
your own and never print it:

```sh
(umask 077; infra/terraform/tf.sh output -raw openrouter_evals_api_key > "$SCRATCH/or-evals-key.txt")
```

`output` needs no SSH tunnel. The harness has no OpenRouter provider: run `--provider local
--base-url <proxy>/v1` behind a loopback proxy that adds the key (and any `provider` routing, such
as `{"order": ["meta"], "allow_fallbacks": false}`) to each request.

## Run a local model

Run Inkling 2 Mini (and other local models on MTPLX) with `--retry-tool-calls`. Without it, a
tool call that the model writes as text ends the agent's work, and the run scores 0 for a broken
call, not for the task (3 of 73 Inkling runs on 2026-12-01).

## Summarize a run batch

When a batch of runs ends (for example a `suite --repeat`), give one table with one row for each
model, across all of its runs:

| Model | Mean score | Mean cost per task | Mean time per task |
| --- | --- | --- | --- |
| DeepSeek V4.1 Flash `:high` | 66.7% | $0.053 | 4.0 min |
| GLM 5.3 Flash `:max` | 64.1% | $0.046 | 3.2 min |

- **Mean score**: the mean of the scored runs. Leave out inconclusive runs, and say how many.
- **Mean cost per task**: the cost at API prices. Add `cost.estimateUsd` (or `cost.usd` if there is
  no estimate) of each request in the ledger (`ledger/spend-YYYY-MM.jsonl`), grouped by `runId`.
  Do not use the Cost column of the suite table: with a BYOK provider, the gateway reports about $0.
  For a run with no API cost (for example through Codex), multiply the token counts in its
  `result.json` `usage` by the model's prices. Leave out the judge's cost (`report.md`, "Judge"):
  it is the eval's, not the agent's.
- **API prices**: the reference is OpenRouter's public prices
  (`https://openrouter.ai/api/v1/models`, `pricing`). When the meter's table in `src/llm/cost.ts`
  has no price for a model, add it from there.
- **Mean time per task**: the mean of the Duration column of the suite table.

Then give a breakdown for each fixture or other details only if they are necessary or someone asks
for them.
