/**
 * Runs named scenarios against the real app code and emits a JSON trace.
 *
 * The trace is the bridge between code and spec (Level 1: trace validation).
 * Every step records the action taken and the resulting wallet state, so a
 * checker can ask: "could the model ever be in this state?"
 *
 *   node app/scenarios.mjs            # run all scenarios, write ci-out/app-trace.json
 *   node app/scenarios.mjs --json     # same, but print the trace to stdout
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { Wallet } from "./wallet.mjs";
import { AtLeastOnceQueue, handleMessage } from "./worker.mjs";

const PAYMENTS = [
  { paymentId: "p1", amount: 80 },
  { paymentId: "p2", amount: 80 },
];

function recorder() {
  const steps = [];
  return {
    steps,
    hooks: {
      onStep: (s) => steps.push({ step: steps.length, ...s, state: null }),
    },
  };
}

/** Happy path: one message, delivered once, charged once. */
async function happyPath() {
  const wallet = new Wallet({ initial: 100 });
  const queue = new AtLeastOnceQueue([PAYMENTS[0]]);
  const { steps, hooks } = recorder();
  const msg = queue.deliver();
  await handleMessage({ wallet, message: msg, hooks });
  queue.ack(msg);
  return { name: "happy-path", steps, wallet };
}

/** Worker crashes after charging, before acking -> redelivery. */
async function crashRedelivery({ idempotent }) {
  // Balance is high on purpose: insufficient funds must not mask a double charge.
  const wallet = new Wallet({ initial: 1000, idempotent });
  const queue = new AtLeastOnceQueue([PAYMENTS[0]]);
  const { steps, hooks } = recorder();
  let msg = queue.deliver();
  await handleMessage({ wallet, message: msg, hooks });
  queue.expire(); // crash before ack
  msg = queue.deliver();
  await handleMessage({ wallet, message: msg, hooks });
  queue.ack(msg);
  return { name: `crash-redelivery${idempotent ? "-idempotent" : "-naive"}`, steps, wallet };
}

/** Two workers, two messages, non-atomic charge: check-then-act race. */
async function concurrentWorkers({ atomic }) {
  const wallet = new Wallet({ initial: 100, atomic });
  const queue = new AtLeastOnceQueue(PAYMENTS);
  const { steps, hooks } = recorder();
  const m1 = queue.deliver();
  const m2 = queue.deliver();
  await Promise.all([
    handleMessage({ wallet, message: m1, hooks }),
    handleMessage({ wallet, message: m2, hooks }),
  ]);
  queue.ack(m1);
  queue.ack(m2);
  return { name: `concurrent-${atomic ? "atomic" : "racy"}`, steps, wallet };
}

export async function runScenarios() {
  const runs = [
    await happyPath(),
    await crashRedelivery({ idempotent: true }),
    await crashRedelivery({ idempotent: false }),
    await concurrentWorkers({ atomic: true }),
    await concurrentWorkers({ atomic: false }),
  ];

  // Attach the post-state to each step, in the same shape the spec uses.
  return runs.map((r) => {
    let cursor = 0;
    return {
      scenario: r.name,
      steps: r.steps.map((s) => ({ ...s, state: r.wallet.state() })),
      final: r.wallet.state(),
      cursor,
    };
  });
}

const isMain = process.argv[1]?.endsWith("scenarios.mjs");
if (isMain) {
  const traces = await runScenarios();
  mkdirSync("ci-out", { recursive: true });
  writeFileSync("ci-out/app-trace.json", JSON.stringify(traces, null, 2));
  if (process.argv.includes("--json")) console.log(JSON.stringify(traces, null, 2));
  for (const t of traces) {
    const s = t.final;
    console.log(
      `${t.scenario.padEnd(28)} balance=${String(s.balance).padStart(4)} debits=${s.debits} processed=[${s.processed}]`,
    );
  }
}
