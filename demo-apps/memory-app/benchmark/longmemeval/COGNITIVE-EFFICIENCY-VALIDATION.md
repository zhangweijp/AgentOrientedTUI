# Cognitive efficiency revision — 2026-12-08

## Evidence and diagnosis

Read-only review of prior real AMB (J03/J07/J08) and LongMemEval runs.
J08 v1.1 at 8 rounds: seven searches, no read/update/forget. At 16 rounds:
update/forget actually finished in round 4; rounds 5–12 were verification.
This is not a reason to suppress authorized knowledge verification.
LongMemEval run-oXM1IO: D 25 formation stages / 178 requests and 13 answers /
64 requests; 78 failed or rejected parent receipts, including 49 date
parameters and 26 object-array selection type errors. All 13 completed
answer stages attempted read; the correct answer may not always need full
metadata. Twenty-two of 25 formation stages made more than one Native
search (counts indicate possible redundancy, not proof each search is wasteful).
run-Kj6pvK: both answers matched references on preliminary human review
(no official Judge); 51 requests, 723077 provider total tokens; formation
632396 tokens (87.5%); 0 date rejections; 7 failed/rejected parent receipts,
including 5 Native object-selection rejections, a PTC import error and a
UUID validation error. Average per-request AOTUI projection component
bytes: Console declarations 4946; Memory Home view 4740; generic instruction
4256; Recall 1616; Search 1203; Desktop 362 (excluding wrappers). Native
JSON schemas are additional provider input. A repeated context byte is not
a billable token; cache discounts and tokenization vary.

## Changes and boundary

- Expose the Runtime's existing native/ptc entrance selection at trusted
  Source construction as toolEntrances. Default remains dual. Single-route
  runs omit the other business entrance's presentation and dispatch, while
  standard Desktop tools remain Native. Same original Turn grants, Ref
  resolution, membership checks and business validation. Explicit PTC-only
  rejects incompatible Console schema; no silent fallback. Default dual
  preserves its existing compatibility fallback.
- Replace misleading short UUID display labels with ordinal typed Ref links.
  All actual Memory objects, IDs, paths, disclosure and storage semantics
  remain unchanged. The Home now distinguishes necessary evidence from
  repeated verification, and default content from optional full metadata.
  No extra workflow engine, automatic truncation, deletion, memory filtering,
  model routing or automatic retry. Search previews remain independent
  even if Recall/Resident is not adopted.
- Time units are also stated in the relevant business Tool descriptions
  because Console's TypeScript number type omits field-level JSON Schema
  descriptions.
- AMB and LongMemEval both support explicit --entrance both|native|ptc.
  Default inputs, sample IDs, budgets, tasks and completion semantics remain
  unchanged. Record requested entrance in plans/results; actual toolNames and
  fixture wire evidence establish what was offered. LME additionally records
  normalized cache/read/write/no-cache and reasoning/text token counters when
  supplied; missing counters are null. PTC child errors are counted separately
  from parent errors; AMB confirmed PTC writes with completed/no-error receipts
  are counted, not just succeeded status.
- compare-efficiency.mjs checks identical builds, instruction, dataset,
  provider/config, model, budgets, ordered D-only case plan and distinct
  explicit entrance. No observed answer regression requires all planned cases
  completed and independent official Judge labels in both runs. Report total
  costs and paired costs; missing/incomplete outcomes are not cheap successes.
  No universal quality guarantee or safety conclusion from answer labels.

## Executed engineering validation

| Check | Result |
| --- | --- |
| Adapter + Memory builds | PASS |
| Adapter full tests | 88/88 |
| Memory unit tests | 46/46 |
| Memory App/install integration | 9/9 |
| LongMemEval dual/native/PTC synthetic smoke | each 22 total requests, 19/19 checks |
| AMB dual/native/PTC v1.1 synthetic smoke | each 23 total requests, 13/13 checks |
| Score, report, comparator and actual wire self-tests | PASS |

Same current builds, same instruction, same synthetic data, same 16 D
model requests per entrance (22 total). Real loopback HTTP Provider request
encoded bytes, NOT provider-reported model inference token consumption:

| Entrance | Full encoded request bytes (sum) | Messages JSON bytes | Tools JSON bytes | Full-byte reduction |
| --- | ---: | ---: | ---: | ---: |
| both | 422,240 | 237,540 | 182,892 | 0.0% |
| native | 335,628 | 180,128 | 153,692 | 20.51% |
| ptc | 301,050 | 241,986 | 57,256 | 28.7% |

All three create and update the same semantic fixture memories, preserve
their original object identity on update, reopen with fresh QA, and export
the same expected answers. All three AMB smokes persist authorized deletion.
No knowledge compression, loss of disclosure, or fewer scripted requests is
used to achieve the measured byte reduction. This engineering evidence
does not establish the live model's ability to choose and execute a
single entrance, its true request count, or equal answer/memory quality.

Evidence (under memory-app/.tmp):
- longmemeval/runs/smoke-KYmJNE/results.json + fixture-requests.json
- longmemeval/runs/smoke-ZWW6t4/results.json + fixture-requests.json
- longmemeval/runs/smoke-lKJZyK/results.json + fixture-requests.json
- amb/smoke-6GW9Jm/results.json
- amb/smoke-xKzf3J/results.json
- amb/smoke-DOUDEQ/results.json
- longmemeval/validation/cognitive-efficiency/ (logs, actual wire comparison, plans)

App SHA256: b00b5fd55f8a09e21f4e54ffffd05da56d3a3ba21f3b165de58f07ae3d10bbf2
Adapter SHA256: 081157f73361ebe6dc0e4e216bf453af0352fc4e66d31cf2d7bdbe2ab8909964
Instruction SHA256 unchanged: c96a5b0765d521ca387f00ea61797383339061fcca0d1b70a7d4d827159e9fd4

## Live acceptance and follow-up

Run same D-only cf22b7bf,gpt4_372c3eed_abs cases with 16 rounds, 112 total
requests cap per arm, 8192 output, same model, same builds. Three independent
fresh databases per question across arms. Repeat if choosing a production
default. Cost and quality must both be assessed; compare independent Judge
results with compare-efficiency.mjs, plus actual memory state/receipt review.
Then validate the full frozen Oracle 14 sample and AMB J03/J07/J08 on
selected configurations before any default change. Keep all incomplete and
failed runs. Do not adapt prompts to individual questions or use gold facts
in memory formation. No model API or judge called during this revision.
Old artifacts are preserved; historic runs differ in builds and are not
matched controls. S and alternative session batching remain future
experiments; no change to benchmark session-consolidation protocol now.

PTC-only incomplete-response regression: 10 adopted requests, 8/8 checks, expected exit 1 and complete=false. Prior successful durable writes remain; incomplete answers are not exported. Evidence: .tmp/longmemeval/runs/smoke-vKCNcq/results.json.
