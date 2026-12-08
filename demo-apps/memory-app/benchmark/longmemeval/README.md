# LongMemEval · AOTUI session-consolidation pilot

This independent benchmark measures **autonomous Memory formation followed by
fresh-session question answering**, not a transcript indexing engine. AMB-Small
remains a separate application/interaction benchmark. Protocol ID:
lme-session-consolidation-v1.

## Source and reproducibility

- Official project: https://github.com/xiaowu0162/LongMemEval
- Cleaned data: https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned
- Dataset revision: 98d7416c24c778c2fee6e6f3006e7a073259d48f.
- Oracle original file: 15,388,478 bytes, SHA256
  821a2034d219ab45846873dd14c14f12cfe7776e73527a483f9dac095d38620c.
- Official evaluator commit: 9e0b455f4ef0e2ab8f2e582289761153549043fc.
  Its unchanged Python files and SHA256 values are verified by evaluate.mjs.
- The data, evidence, official evaluator, and plans live in
  memory-app/.tmp/longmemeval/ (Git-ignored). No added dependencies. The current
  runner requires Driver's finish observer and Memory's timestamp schema description;
  Host, Runtime and SDK are unchanged by this revision.
- Use existing trusted macOS Node 24 and current platform/App builds, as for AMB.
- S is supported by the importer/runner with the same pilot IDs, but its larger
  dataset has not been downloaded or live-tested. M is not implemented.

## Protocol

1. Select 2 questions per disjoint category (six official types excluding
   abstentions, plus abstention): 14 total. Rank by SHA256 of a fixed seed
   and question ID; freeze the manifest before live calls. IDs can be
   selected from this manifest with --ids, never silently resampled.
2. For D, create one unique database per question; for every supplied
   historical session create a fresh Desktop and Driver with the same trusted
   per-question memory scope. Sort by the original wall-clock date, preserving
   input index on ties. Keep every supplied session, including one pilot
   session whose official timestamp is later than question_date; report this
   source anomaly rather than silently correcting the benchmark. No timezone
   is inferred. Original user/assistant text and roles are unchanged.
3. At the end of a historical session append a fixed retrospective memory
   consolidation instruction. The Agent autonomously chooses search/write/
   update/etc. No historical response is regenerated, no transcript is
   inserted directly into SQLite, and no future question, answer, has_answer,
   question type/ID or evidence IDs are supplied as model inputs. Session ID
   appears in private diagnostic evidence only. Historic messages are archived
   data rather than live user instructions. This is session-end consolidation,
   not online per-turn memorization.
4. Close the Driver/Runtime; read the database snapshot in read-only mode
   after closure. On a new session only persisted Memory/Resident state may
   cross the boundary. Search and Recall must start empty. At QA, expose only
   the current question/date and that Agent's actual Memory. No historical
   messages or gold answer are provided to D.
5. A = current question/date alone; B = all history of selected variant;
   C = official Oracle history (for S, load the same ID from Oracle);
   D = autonomous persisted memory. Oracle B and C have identical history
   so default is C,D. No AOTUI tools in A/B/C. All groups use the selected
   model and same generation limits. AOTUI instructions and memory tools
   are present only for D. C is an upper-context baseline, not a guaranteed
   correct answer.
6. A global adopted-model-request cap plus per-stage round limit prevents
   runaway runs. Stop before another case when budget is exhausted.
   An incomplete formation stage does not count as successful QA. The
   finish-reason-and-nonempty-text-v1 policy records each returned response
   in requests[].finish. A length finish is OUTPUT_LIMIT; a stop without
   nonblank visible text is EMPTY_RESPONSE; other unsupported termination
   or tool-calls with no corresponding calls is INCOMPLETE_RESPONSE.
   A normal tool-call response continues within the original budgets.
   Already executed receipts remain evidence: no automatic retry or rollback.
   A normal nonempty report may legitimately make no writes. Earlier runs
   without completionPolicy retain their original evidence and cannot be
   assumed to have observed the new finish contract. Provider transport retries, prices and
   billing may differ from the adopted-request count. Use provider usage to
   estimate token cost after running, not raw history bytes. Driver context
   limits are conservatively measured by UTF-8 bytes; B on S can exceed
   admission even if a provider's token window seems large.

## Commands

From the AgentOrientedTUI root:

~~~sh
NODE24="$HOME/.local/share/fnm/node-versions/v24.15.0/installation/bin/node"
B=demo-apps/memory-app/benchmark/longmemeval
LME=demo-apps/memory-app/.tmp/longmemeval

# Prepare pinned public files and frozen sample. Already done on this machine.
"$NODE24" "$B/prepare.mjs" --download --download-evaluator

# Plan only: no API key, no requests, no persistent memory mutation.
"$NODE24" "$B/runner.mjs" --group C,D

# Deterministic real Driver/Runtime/local HTTP test, not a capability score.
"$NODE24" "$B/runner.mjs" --smoke

# Dataset/adapter and report checks.
"$NODE24" "$B/self-test.mjs"
"$NODE24" "$B/report.mjs" --self-test

# Recommended first real two-question pilot (fixed IDs).
"$NODE24" --env-file=demo-apps/memory-app/benchmark/.env "$B/runner.mjs" \
  --live --group C,D --ids 86f00804,cc5ded98 --max-rounds 16 --max-requests 64

# Full 14-question stratified Oracle pilot. 53 requests is the minimum;
# 256 is a deliberately bounded starting cap, not a completion guarantee.
"$NODE24" --env-file=demo-apps/memory-app/benchmark/.env "$B/runner.mjs" \
  --live --group C,D --max-rounds 16 --max-requests 256
~~~

Only explicit --live invokes a configured real provider. Uses the existing
AMB_MODEL/AMB_PROVIDER/AMB_API_KEY and optional AMB_BASE_URL; the adapter
does not read Host credentials. Do not print or commit the .env file.
Default --max-rounds is 16; --max-requests is mandatory for live and must
cover at least one request per planned stage. Default --max-output remains
2048. The focused diagnostics following the 14-question pilot use two
independent D cases (7 total stages, at most 112 adopted requests):

~~~sh
# Explicitly choose the 8192 arm; use 2048 in a separate clean run
# with these same builds/settings for an exploratory budget comparison.
"$NODE24" --env-file=demo-apps/memory-app/benchmark/.env "$B/runner.mjs" \
  --live --group D --ids cf22b7bf,gpt4_372c3eed_abs \
  --max-rounds 16 --max-requests 112 --max-output 8192

# Offline failure injection. Exit 1 / complete:false are expected;
# all smokeChecks must pass.
"$NODE24" "$B/runner.mjs" --smoke --smoke-incomplete --max-output 8192
~~~

The earlier 2048-token pilot has different App/Driver/harness fingerprints.
Neither focused diagnostic is a full pilot score or a deterministic
comparison with that earlier run. Other supported limits:
--context-window, --max-output, --timeout-ms. With native DeepSeek default
thinking, temperature is omitted by the existing Driver. Evidence records
the requested setting, not a claim of deterministic sampling.

For S (later), run prepare.mjs --variant s --download and use
runner.mjs --variant s --group A,B,C,D. Confirm the plan first; there are
many more histories, and the full-history baseline may exceed byte admission.
The pinned Oracle IDs, questions and answers are checked for equality.

## Results and scoring

Each run creates .tmp/longmemeval/runs/run-*/results.json with a plan,
model/build/data/harness/instruction fingerprints, stage status and usage,
actual adopted message and tool-request evidence in separate stage JSON,
tool receipts, and durable before/after snapshots. Each case has its own
opaque scope and local database. Logs omit private reasoning; actual Driver
history still preserves provider-required continuation data in memory.
Evidence contains public benchmark text and generated memories; keep it
in the ignored local directory.

Completed answers only are exported as C.hypotheses.jsonl etc., with exactly
the official question_id and hypothesis fields. Incomplete/absent cases
remain visible in results.json. Scripted smoke cannot be graded.

The upstream official evaluator needs an independent OpenAI judge
(gpt-4o alias maps to gpt-4o-2024-08-06 in the pinned script). Neither the
availability of that model for your account nor paid scoring is verified here.
The evaluator adapter validates the pinned files and reference hash and prints
the exact command; it does **not** call a model. The current system Python
3.14 lacks the upstream dependencies; use a separate Python 3.11 environment.
For example, using conda if available:

~~~sh
conda create -n lme-judge python=3.11
conda run -n lme-judge python -m pip install -r "$LME/evaluator/requirements-lite.txt"
# Set an independent OPENAI_API_KEY in the chosen environment.
# Replace /actual/run-directory with the Evidence directory printed by the run.
R=/actual/run-directory
"$NODE24" "$B/evaluate.mjs" --run "$R/results.json"
# Only after choosing to pay for independent grading:
conda run -n lme-judge python "$LME/evaluator/evaluate_qa.py" gpt-4o \
  "$R/C.hypotheses.jsonl" "$LME/data/longmemeval_oracle.json"
conda run -n lme-judge python "$LME/evaluator/evaluate_qa.py" gpt-4o \
  "$R/D.hypotheses.jsonl" "$LME/data/longmemeval_oracle.json"
"$NODE24" "$B/report.mjs" --run "$R/results.json"
~~~

Use evaluate.mjs's printed commands for the actual variant and interpreter.
The pinned upstream script writes *.hypotheses.jsonl.eval-results-gpt-4o,
not the older .log naming in upstream README. Report checks model identity,
hypothesis identity, duplicate IDs, coverage and label type. Overall accuracy
remains null unless all planned questions are judged. Observed accuracy is
conditional on evaluated outputs; missing cases do not disappear into a
headline score. Reports separate formation/QA requests and token consumption,
seven exclusive pilot categories (including abstention), and per-case
evidence links. Upstream six-type aggregates can also be calculated with the
pinned print_qa_metrics.py. No direct comparison with full 500-question
leaderboards or official retrieval Recall@K without matching gold session
identities. To diagnose failures, inspect formation snapshots, actual
retrieval/Ref traces and final response rather than infer cause from an
incorrect answer alone.

See VALIDATION.md for actual local results and sample IDs.

## Cognitive efficiency: matched entrance experiment (2026-12-08)

The current runner supports explicit `--entrance both|native|ptc`; the default
is still both. The chosen route is fixed per trusted Source. It changes
business-tool presentation, not the Memory API, permissions, storage or
Ref validation. Standard Desktop tools remain Native.

Local real Driver/Runtime HTTP fixtures complete identical semantic tasks
in all three modes. Native-only reduced total encoded request bytes by
20.51%, and PTC-only by 28.70%, relative to the same-build dual route.
These are transport-byte measurements, not live token or price savings.
See COGNITIVE-EFFICIENCY-VALIDATION.md for the evidence and boundaries.

Run the two previously completed diagnostic cases with the same settings
for all three arms (each arm is independently budget-capped at 112 adopted
requests; no official Judge is invoked):

~~~sh
for ENTRANCE in both native ptc; do
  "$NODE24" --env-file=demo-apps/memory-app/benchmark/.env "$B/runner.mjs" \
    --live --group D --ids cf22b7bf,gpt4_372c3eed_abs \
    --entrance "$ENTRANCE" --max-rounds 16 --max-requests 112 --max-output 8192
done
~~~

Save each printed Evidence directory. After independent official judging
using the existing evaluator commands, compare each candidate against the
new same-build both arm:

~~~sh
"$NODE24" "$B/compare-efficiency.mjs" \
  --baseline /actual/both/run/results.json \
  --candidate /actual/native-or-ptc/run/results.json
~~~

The comparator requires matching fingerprints and ordered D-only plans.
It reports costs even when quality is unverified, but cannot report a
no-regression conclusion without all planned answers independently graded.
Individual answer regressions cannot be concealed by improvements elsewhere.
Review actual durable memories/receipts and use the AMB safety/quality suite
before choosing a default. No benchmark prompts were changed; prior
runs are not a matched control because App and Adapter builds changed.
Do not combine the entrance change with a different output budget or
historical batching protocol in the same controlled comparison.
