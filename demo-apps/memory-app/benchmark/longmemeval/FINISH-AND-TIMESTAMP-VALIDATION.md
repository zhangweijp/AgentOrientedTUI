# 2026-12-08 — response completion and timestamp reliability

## Observed problems

Live evidence: .tmp/longmemeval/runs/run-oXM1IO. At cf22b7bf the second
formation stage received the latest fact in all five actual requests,
performed no successful persistent change, and was incorrectly labeled
COMPLETED when the assistant supplied no ordinary content. The last
reported output was exactly 2048 tokens. There were two empty formation
completions at that cap. The old record does not contain finish reasons;
output truncation is suspected, not established retrospectively.
49 timestamp-related rejected calls supplied strings where integer
epoch milliseconds were required. The final abstention case had a
separate global request-budget exhaustion.

## Implementation boundaries

- Driver's LLMClient retains the installed AI SDK's normalized finishReason
  and rawFinishReason. The optional synchronous onModelFinish observer
  receives the frozen record even when visible text or usage is absent.
  It is separate from message history and tool receipts. No fabricated
  finish event for failed transport/adoption or aborted response.
  No new automatic retry, business rollback, or dispatch change.
- AMB and LongMemEval use one terminal classifier in benchmark/turn-outcome.mjs.
  A normal tool-call response can continue; a normal stop requires nonblank
  visible text to complete. OUTPUT_LIMIT, EMPTY_RESPONSE, INCOMPLETE_RESPONSE
  and missing-event ERROR are not completed tasks. Partial text is preserved
  in ordinary diagnostic message evidence, not exported as a completed answer.
  A failed formation stage blocks subsequent stages for that case, preserving
  actual persistent writes and receipts. The model remains free to decide
  no memory is worth writing, and finish with an explicit short report.
- Memory timestamp Schema adds a description of Unix epoch milliseconds,
  not seconds or ISO strings. The accepted integer interval, validation,
  storage model and semantics are unchanged. The actual Provider wire
  includes the description. A real Runtime integration test rejects an ISO
  date string, accepts the exact integer, and reads it via a time query.
- 2048 remains the default maximum output. 8192 is an explicit diagnostic
  arm. The completion policy is recorded, both harness hashes include the
  common classifier, and the LongMemEval report preserves the configuration.
  Historical artifacts, dataset, instructions, SDK, Runtime, Host and user
  credentials are not modified. No real provider or evaluator calls made.

## Executed local validation (Node 24.15.0, macOS)

| Check | Outcome |
| --- | --- |
| Agent Driver and Memory App builds | PASS |
| Agent Driver all 14 test files | 247/247 PASS |
| Memory unit tests | 46/46 PASS |
| Memory App + install integration tests | 9/9 PASS |
| LongMemEval 8192 normal smoke | 22 requests, 19/19 checks |
| LongMemEval 8192 incomplete-response smoke | 10 requests, 8/8 checks; expected incomplete exit 1 |
| AMB smoke | 23 requests, 13/13 checks |
| LongMemEval self-test (500 official records, wire and 12 outcome cases) | PASS |
| Report self-test | PASS |
| 2048 / 8192 targeted plans | two D cases, 5 formation sessions, 7 total stages, 112 maximum adopted requests |

The failure smoke deliberately produces a partial length-limited QA,
a reasoning-only length-limited formation after a successful write, and a
reasoning-only stop after a successful write. All are incomplete. The
normal QA that reports usage equal to the output cap and actually finishes
with stop still completes: token usage alone does not classify truncation.
Two earlier exact-object tests initially failed because the expected response
shape lacked the newly added finish field. Updating their expectations to
include the real finish metadata yielded a clean all-Driver run.

Evidence (under memory-app/.tmp):
- longmemeval/validation/finish-and-timestamp/
- longmemeval/runs/smoke-K85qIY/results.json
- longmemeval/runs/smoke-S87VgH/results.json
- amb/smoke-l6ojRv/results.json

Current Memory dist SHA256: d18145bf488eabd5998147ba93a7ab9623754cd21461c0d4a7da56852723728a
Current Driver dist SHA256: feb26d72ff87d3a5eea1c2f2e5410792c94b0948c442e070c1c4772634b27fa5
Current instruction SHA256: c96a5b0765d521ca387f00ea61797383339061fcca0d1b70a7d4d827159e9fd4

## Outstanding live diagnosis

Run only cf22b7bf and gpt4_372c3eed_abs in D, with fresh per-question
databases. Use explicit --max-output 8192, --max-rounds 16,
--max-requests 112. If isolating the output-budget effect, run a separate
2048 arm with the same rebuilt configuration and IDs. The old 14-case
run has different App and Driver builds and is not a controlled arm.
Inspect actual finish evidence, timestamp rejection counts, stored
knowledge and answers; a larger output limit does not guarantee success.
No new real scores, claims of accuracy gains or full-pilot result.
