# Bake-off scorecard

Same app, same three invariants, same two defects. Measured locally
(macOS arm64, Apple Silicon) with `bash scripts/ci.sh`; CI numbers will differ but
the ratios hold.

## Measured

| Metric | TLA+ (TLC 1.8) | Quint 0.35 (Apalache 0.62) | FizzBee 0.5.4 |
|---|---|---|---|
| Spec length (incl. comments) | 107 lines | 185 lines | 86 lines |
| Pass run | 644 ms | 6 736 ms | 959 ms |
| Defect run | 641 ms | 5 549 ms | 924 ms |
| States explored (fixed) | 79 distinct | symbolic (no count) | 40 |
| Detects lost-update race | ✅ `NoOverdraft` | ✅ | ✅ `LedgerConservation` |
| Detects double charge | ✅ `NoDoubleCharge` | ✅ | ✅ `NoDoubleCharge` |
| Setup cost | JDK + 4.5 MB jar | Node + JVM + Apalache (190 MB) | 1 binary (~70 MB) |
| Restart cost per run | JVM startup | JVM + gRPC server | none |
| Interleaving granularity | explicit actions | explicit actions | **each statement, by default** |
| Native roles / components | ❌ | ❌ | ✅ |
| Auto diagram of components | ❌ | ❌ | ✅ (roles + calls) |
| Trace → diagram | parse TLC text | ITF JSON (no action names) | parse trace text |
| Static types | ❌ | ✅ | ❌ |

## What each tool actually gave us

**TLA+** — smallest state space, fastest wall clock, best-documented semantics.
The failing trace is precise and readable. But it has no notion of components, so
"DFD" has to be derived from the state graph, which is 79 states of noise. The
104-state graph is unreadable as a PR artefact; we project it down to 34 distinct
labels and still cap at 16 nodes.

**Quint** — best *engineering* ergonomics: static types caught two mistakes while
writing the spec (a list-vs-set mixup, and `filter` on a list), the module
instances give clean per-scenario configs, and the source reads like TypeScript.
Cost: Apalache takes ~5.5 s per run and the setup is 190 MB. Its ITF traces do
**not record action names**, so diagrams must be inferred by diffing states — doable
(we do it) but lossy.

**FizzBee** — the only tool where the *diagram problem solves itself*. Roles are
first-class, `atomic` is a keyword you can toggle to reintroduce a defect, and
"does this pass or fail" is readable in seconds. Each statement is a yield point
by default, which makes the read-modify-write race fall out naturally — and makes
`atomic` mean exactly what it should. Cost: no static types, a func cannot be
called inside an `if` condition (we had to inline the dedupe check), and the
ecosystem is young.

## What the bake-off disproved

The plan assumed "CI runs the spec and renders DFD from the model graph". Two
things were false in practice:

1. **A raw state graph is not a flow chart.** TLC emits every reachable state;
   the fixed model has 79 of them. You must project (drop `observed`, `msg`) and
   collapse (34 → 16) before it is reviewable. That projection is judgement, not
   automation — it is the part a human has to own.
2. **A green spec proves nothing on its own.** Every variant passes until you
   reintroduce a defect, *and* until you choose a configuration where the defect is
   visible. Naive-redelivery initially passed in all three tools because a low
   balance tripped "insufficient funds" first; the double charge only appears at
   `InitialBalance = 1000`. That is why `ci.sh` asserts an expected outcome per
   variant rather than just "TLC exited 0".

## Recommendation

- **Keep FizzBee for the PR-facing half.** Its roles make the generated component
  diagram meaningful, and its `atomic` keyword makes defect injection a one-line
  diff, which is the strongest teaching artefact for reviewers.
- **Keep Quint as the engineering standard** if specs are to be maintained
  long-term: types prevent a whole class of agent/authoring mistakes, and the
  module-instance pattern maps cleanly onto per-scenario CI runs.
- **Drop TLA+ from the day-to-day loop**, not because it is worse — it is the
  fastest and the most precisely documented — but because it gives the least
  leverage per line for the artefact you actually want (a diagram a backend
  reviewer will read). Keep it for protocol work where liveness and fairness matter.

If only one survives, pick **FizzBee**; if the team will maintain specs for
years, pick **Quint** and generate diagrams from a small hand-written Mermaid
template alongside the model.
