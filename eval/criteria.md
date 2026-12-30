# Evaluation Criteria — opencode-session-handoff

## Objective gate

Passing `eval/evaluate.sh` (exit 0) is required for promotion. Record the
result under `eval/results/` and in the registry via `lab eval`.

## Judgment rubric

Score each applicable criterion from 0 (poor) to 2 (strong). Record the verdict
and rationale on the promotion PR or in `docs/`.

| Criterion | Weight | Score (0-2) | Notes |
| --- | --- | --- | --- |
| Clarity of purpose and scope | 1 | 2 | Clear plugin boundary, documented non-goals and limits. |
| Correctness and reliability | 2 | 2 | Unit/wiring suites, independent review fixes and isolated 2.6.7 load pass. |
| Usability / design quality | 1 | 2 | Validated options, tools and concise status/error messages; status explains estimate source and handoff usability (2026-12-30). |
| Maintainability and docs | 1 | 2 | OKF docs, decision records and change log kept current. |
| Deployment and rollback readiness | 2 | 2 | Config-only manual install; remove entry/restore config rolls back; manifest documents state. |

## Verdict

- [x] Pass — ready to promote
- [ ] Needs work — return to `lab`

Reviewer: Oracle (independent code review + release audit)
Date: 2026-12-26
Re-check: 2026-12-30 (estimate calibration/compaction, handoff verification and staleness gating, idempotent redaction; 43 tests)
Re-check: 2026-12-30 (`/rotate` command, compaction event name, 2.7.0 isolated verification; 44 tests)
Re-check: 2026-12-30 (Desktop `/rotate` wizard: deterministic four-step rotation over RPC, server command removed for slash precedence, strict mock-host GUI tests and declarations type-check; 46 tests + GUI suites)
Re-check: 2026-12-30 (review fixes: 2.7.0 message shape, idle timestamps, archive blocked by failed repoints, server-clock `now`, 15 s idle grace; regression tests fail without the fixes)
Re-check: 2026-12-30 (live-server review: `status` RPC output schema fixed and verified on 2.7.0 for no-handoff, handoff and refusal answers; 47 tests)
Evidence links: `eval/results/`, `docs/log.md`
