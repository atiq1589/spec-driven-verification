# spec-driven-verification

Formal specification checks for a small payment service, wired into CI, with a
generated flow diagram posted to every pull request.

Three independent models of the same app are maintained — **TLA+**, **Quint** and
**FizzBee** — so the tools can be compared on identical ground. Each model is run
twice per PR: once as written, and once with a **known defect reintroduced**. CI
passes only when the model passes when correct *and* fails when the defect is
present. A spec that never fails proves nothing.

## The system being modelled

```
Client ──► SQS queue ──► PaymentWorker ──► Wallet (DB)
                            (1..2)            balance + processed ids
```

`app/` is a small but honest implementation of that: at-least-once delivery, a
worker that can crash before acking, and two workers processing concurrently.

| File | What it is |
|---|---|
| `app/wallet.mjs` | Balance, dedupe record, and the two ways to charge (atomic vs read-modify-write) |
| `app/worker.mjs` | Message handler with real yield points, plus `AtLeastOnceQueue` |
| `app/scenarios.mjs` | Runs the scenarios and writes `ci-out/app-trace.json` |

The app genuinely exhibits both defects (run `npm run app`):

```
happy-path                   balance=  20 debits=1
crash-redelivery-idempotent  balance= 920 debits=1
crash-redelivery-naive       balance= 840 debits=2   <-- charged twice
concurrent-atomic            balance=  20 debits=1
concurrent-racy              balance=  20 debits=2   <-- lost update
```

## The invariants

All three models check the same three properties:

| Invariant | Meaning | Catches |
|---|---|---|
| `NoOverdraft` | `balance >= 0` | the concurrent read-modify-write race |
| `NoDoubleCharge` | each payment id debited once | redelivery without a dedupe check |
| `LedgerConservation` | `initial - balance == amount * debits` | lost updates that leave the balance looking plausible |

## Run it

```bash
npm run setup    # fetch tla2tools.jar, FizzBee, Quint
npm run check    # run everything, write ci-out/pr-comment.md
```

Individual tools:

```bash
java -cp .tools/tla2tools.jar tlc2.TLC -config specs/tla/PaymentRacy.cfg specs/tla/Payment.tla
npx quint verify specs/quint/Payment.qnt --main=Racy --invariants=NoOverdraft NoDoubleCharge LedgerConservation
.tools/fizzbee/fizz specs/fizzbee/Payment.fizz
```

## What CI does

`.github/workflows/formal-check.yml`:

1. installs the three tools,
2. runs the app scenarios,
3. model-checks every variant of every spec,
4. converts results into a Mermaid **flow diagram** plus any **counterexample trace**,
5. posts (or updates) a single PR comment with the results, and
6. fails the job if any variant misbehaves.

`ci-out/pr-comment.md` is the exact comment that gets posted.

## Layout

```
app/                 runnable service (plain Node, no deps)
specs/tla/           Payment.tla + 3 configs (Fixed / Racy / Naive)
specs/quint/         Payment.qnt + 3 module instances
specs/fizzbee/       Payment.fizz + variant generator
scripts/setup.sh     install tools
scripts/ci.sh        the whole check
scripts/pr-comment.mjs        result -> PR markdown
scripts/tlc-trace-to-mermaid.py   counterexample -> sequence diagram
scripts/itf-to-mermaid.mjs        Quint ITF trace -> sequence diagram
scripts/dot-to-mermaid.py         state graph -> flowchart (projected, capped)
scripts/spec-to-dfd.py            FizzBee roles/calls -> component diagram
```

See [SCORECARD.md](SCORECARD.md) for the measured comparison and a recommendation.
