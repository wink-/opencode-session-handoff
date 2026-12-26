# opencode-session-handoff

OpenCode V2 context-limit sentinel and structured session handoff plugin

## Layout

- `src/` — implementation
- `scripts/lab.sh` — bring up a disposable local environment
- `scripts/test.sh` — automated tests
- `eval/evaluate.sh` — evaluation entry point; logs go in `eval/results/`
- `deploy/manifest.yaml` — target definitions and health checks (no secrets)
- `docs/` — OKF v0.3 documentation bundle
- `PROJECT.md` — charter, victory criteria, stage, and evaluation plan

## Quick start

```bash
./scripts/lab.sh
~/lab/bin/lab eval opencode-session-handoff
```

Lab rules live in [`~/AGENTS.md`](../../AGENTS.md). This project is built and
evaluated on Oracle; it is deployed on `opencode-plugin` by its target owner, not
from the lab.
