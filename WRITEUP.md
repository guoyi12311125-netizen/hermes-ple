# hermes-ple: a Pi-based harness, and the budget bug that ate the dev set

## Problem & setting

Physical-Engineering's Last Exam asks an agent harness to do real engineering
work — read drawings and specifications, run calculations, and deliver
checked documents — on hidden tasks, with a dev set for local measurement.
The dev set has 29 tasks (`PLE_STATUS_2026-12-08.md`). Each trial runs one
task in a container; the harness talks to the task over a WebSocket protocol,
calls tools against the container filesystem, and is graded on the
deliverables it leaves behind. Two properties of this setting dominate
everything below. First, trials are long: the agent re-reads a large and
growing context on every model request. Second, the local development model
is billed per token, with cache-read input priced far below fresh input, so
the cost of a trial is mostly determined by how many requests it makes, not
by how much new text it produces. A harness that cannot bound its own
request count cannot bound its cost, and — as we found — a budget gate that
counts the wrong tokens cannot distinguish a working agent from a spinning
one.

## Harness design

The entry is deliberately thin. `serve.py` accepts the task over the
protocol and hands it to `harness.py`, which runs one Pi session per task.
`task-tools.ts` points Pi's read, write, edit, and bash tools at the task
container, and `taskbridge.py` carries the competition protocol between the
harness and the evaluator's relay. The one piece of prompt engineering is
the NOTE: a short standing instruction prepended to the task, selectable at
runtime through an environment variable, in two versions (v1, the original;
v2, an explicit engineering-review sequence). Around the model calls sits a
provider policy layer that fails fast on balance and rate-limit errors
instead of retrying into a storm, and usage accounting that reports input,
cache-read, and output tokens to the relay after every response. That
accounting frame is what the evaluator's budget gates consume — which is
where the trouble started.

## The budget bug: cache re-reads counted as work

Our local trials run under per-trial caps on tokens and wall-clock seconds.
The token cap originally charged reported input plus output. But reported
input already includes cache-read tokens, and on a long trial almost all
input is cache re-reads of the same context. The gate therefore measured
context replay, not work: a trial could exhaust its entire token budget
while doing a modest amount of actual engineering, and be aborted as
`budget_exceeded` before producing anything gradable. Worse, the abort
looked identical to a genuinely runaway agent, so the failure mode was
invisible in summary statistics. The fix is one line of accounting: billable
tokens are input minus cache reads plus output. The second half of the fix
addresses the opposite failure. Once cache reads stopped counting, nothing
bounded an agent that spins in place, re-reading its context on every
request: one 30-minute trial burned ¥14.21, with 99% of its input being
cache re-reads (`MUSE_TASK.md`). So the relay now also enforces a per-trial
cap on model requests, counted from the same usage frames, aborting with
the same terminal `budget_exceeded` status. Token caps bound work; request
caps bound spinning. A long-trial harness needs both.

## Evidence

The audit that exposed the bug covered the 14 token-truncated trials in our
largest dev batch. Across those trials, cache hits were 97.32% of input;
the old gate charged 112.5 million tokens in total, of which 96.86% was
cache re-reads (`runs/dev-fix13/scores.md`). In other words, the gate was
almost entirely counting replayed context. That batch, dev-fix13, started
21 tasks and produced 6 measured scores with a mean of 0.359935; the other
15 ended `budget_exceeded` — 14 on the token cap and 1 on the 1800-second
wall clock — and are false truncations of the old gate rather than measured
failures (`runs/dev-fix13/combined-results.json`). The six measured scores
were 0.692308, 0.649351, 0.342593, 0.243243, 0.163934, and 0.068182
(`runs/dev-fix13/combined-results.json`). For scale, an earlier full pass
over all 29 dev tasks under the old accounting measured 16 tasks with a
mean of 0.1356, or 0.0748 on a fixed 29-task denominator
(`PLE_STATUS_2026-12-08.md`). Neither number is a clean capability estimate:
both are contaminated by budget aborts, and we report them only with their
denominators attached.

## Ablation: NOTE v1 vs v2

The one controlled comparison we can defend is the NOTE ablation. On the
same task, five independent trials with NOTE v1 scored a mean of 0.5000
(range 0.4038–0.6971); NOTE v2, the longer engineering-review sequence,
scored a mean of 0.1959 over four measured trials (range 0.0–0.3077), with
a further trial truncated (`PLE_STATUS_2026-12-08.md`). We kept v1. The
result is counterintuitive — the more elaborate checklist did worse — and we
do not have a verified mechanism for it. One possibility is that the longer
standing instruction dilutes task-specific attention (hypothesis,
unverified). What the ablation does establish is procedural: prompt changes
in this setting must be decided by replicated trials, because, as the next
section shows, single trials are close to noise.

## Variance & why single trials lie

The same task, wind-diaphragm-shear, scored 0.1095, 0.2048, and 0.1429 on
three runs — a 1.87× spread between worst and best with no harness change
(`PLE_STATUS_2026-12-08.md`). At that variance, a single trial cannot rank
two harness versions, and a single dev batch cannot certify readiness. It
also means early readings mislead: during the NOTE ablation, a smaller
sample briefly suggested the opposite conclusion from the full one. Our
reporting rule follows from this: every score we quote carries its n and
its range, budget-truncated trials are listed separately and never averaged
in as zeros, and means are always stated with their denominator — measured
tasks only, or the full planned set.

## Current dev measurement

Grading the committed dev artifacts locally against the dev-set graders (no
fresh model run; deepseek-chat as judge) measures 28 of 29 tasks with a mean
of 0.492781, or 0.475789 with the empty task counted as 0
(`runs/*/results.json`; reproduced from the `artifact-grade*` runs). This is
artifact grading, not a fresh-harness score: the artifacts came from earlier
runs of an older harness. The last full fresh pass measured 16 of 29 with a
mean of 0.1356 (`PLE_STATUS_2026-12-08.md`).

## What is still broken

Plenty, and we would rather list it than hide it. The kit's review of
`artifacts/` reports 28 of 29 dev tasks usable and 1 empty:
foundation-strategy has no deliverable under `files/`: two fresh runs with
the final harness ended `budget_exceeded` (30 min, then 2 h; up to 27.6M
input tokens, 97.8% cache reads) without ever attempting a deliverable, and
a third failed in 7 s before its model produced any output; it counts as 0
on the 29-task
denominator. Twenty-five of 29 tasks carry "made
with another version of the dev set", and `manifest.json` records no harness
provenance, because most artifacts were generated by an earlier harness
version and exported without `--url`. The entry is now pinned at commit
`13e007d` (two commits: harness + artifacts, then the restored
solar-witness database snapshot and the Google model config). The request
cap's value is tuned from trajectory step counts rather than from a
controlled sweep, so whether it ever truncates a legitimate long task is
still open (hypothesis, unverified). And the judge's own model usage sits
outside the trial budget ledger, so total spend per trial is still not fully
accounted.

## Next steps

First, re-run the dev set under the final harness with fixed accounting, a
few tasks at a time, checking per-trial cost before committing to the batch
— the artifact grading above is not a substitute for that. Second,
regenerate the dev artifacts with the final harness so the bundled set
matches the submitted code and clears the dev-set-version and provenance
warnings, then submit through the portal. Third, replicate the NOTE ablation
on more than one task before treating v1-over-v2 as settled. The through-line
of this project so far is that harness engineering is mostly accounting:
count the right tokens, cap the right quantity, report the right
denominator — and only then believe the scores.
