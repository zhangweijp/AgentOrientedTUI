# LongMemEval P0/P1 validation

2026-12-07 · Actual local validation on macOS arm64 / Node 24.15.0.

## Prepared data and fixed sample

Official cleaned Oracle downloaded from pinned Hugging Face revision
98d7416c24c778c2fee6e6f3006e7a073259d48f.
15,388,478 bytes; SHA256
821a2034d219ab45846873dd14c14f12cfe7776e73527a483f9dac095d38620c.
The initial slow download timed out twice; the final resumable range request
completed, and the complete file was parsed and verified before use.
The official Python evaluator and requirements are downloaded from Git commit
9e0b455f4ef0e2ab8f2e582289761153549043fc and digest-checked.

Frozen sample (seed aotui-longmemeval-pilot-2026-12-07; two hash-ranked IDs per
category):

| Category | IDs |
| --- | --- |
| single-session-user | 86f00804, 6b168ec8 |
| single-session-assistant | e8a79c70, 51b23612 |
| single-session-preference | 1da05512, 0edc2aef |
| multi-session | 1a8a66a6, 8e91e7d9 |
| temporal-reasoning | gpt4_cd90e484, gpt4_59149c77 |
| knowledge-update | cc5ded98, cf22b7bf |
| abstention | ba358f49_abs, gpt4_372c3eed_abs |

All 500 rows validated for official data structure, roles and dates.
14 sampled questions contain 25 historical sessions, 288 messages, and
391,494 bytes of raw history JSON per group. There is one source timestamp
later than the question timestamp (gpt4_cd90e484); retained as supplied.

C+D: 28 QA cases and 25 consolidation stages = 53 minimum adopted requests,
848 conservative stage-round upper bound at 16 rounds per stage.
Two-question C+D pilot (86f00804 and cc5ded98): 4 QA cases,
3 consolidation stages, minimum 7 and conservative upper bound 112 requests.

## Engineering evidence

| Check | Result |
| --- | --- |
| Public dataset and frozen sample provenance | PASS |
| Pinned official evaluator SHA256 / syntax / prompt function on all 14 real reference rows with dummy hypothesis | PASS |
| Real Runtime / AgentDriver / local HTTP fixture, A/B/C/D, 2 synthetic questions | 8 cases, 22 adopted requests, 16/16 checks |
| Budget stop with 13-request cap | exactly 13 requests, incomplete, nonzero exit |
| Report coverage and label-validation self-test | PASS |
| Reject scoring scripted smoke | PASS |
| Actual B/C wire role/date check and D isolation/real updates | PASS |

Final full smoke:
.tmp/longmemeval/runs/smoke-dCwwl0/results.json
and fixture-requests.json (actual loopback provider requests).
Budget test:
.tmp/longmemeval/runs/smoke-HOok9l/results.json.
Logs and dataset plans:
.tmp/longmemeval/validation/, plan-oracle-C-D.json,
plan-two-question-pilot.json, prepare-oracle.json, sample-oracle-14.json.

The smoke App and platform build hashes match the prior successful J08
run-Chx0jP. No changes to Memory App, framework, existing AMB runner/scorer,
user credentials or prompts were required. The consolidation/QA protocol
is a new independent benchmark, not a modification of AMB.

## Outstanding

P2 real DeepSeek Oracle evaluation has not run. No paid inference or Judge
requests were issued by this implementation. Current Python 3.14 lacks
upstream openai/tqdm/backoff/numpy dependencies; official evaluation should
use a separate compatible Python environment with pinned requirements and
independent credentials. The actual upstream scoring service and model
availability remain unverified. S download, S execution, 100-question and
500-question experiments remain future work. Local scripted outcomes are
not model accuracy. No user API key was read or changed.
