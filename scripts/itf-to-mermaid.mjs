#!/usr/bin/env node
/**
 * Turn a Quint ITF trace (ci-out/*.itf.json) into a Mermaid sequence diagram.
 *
 * ITF records state, not action names, so we infer the step from what changed
 * between two states. That inference is exactly the kind of gap that makes
 * "generate the diagram from the tool output" harder than it looks.
 *
 *   node scripts/itf-to-mermaid.mjs in.itf.json out.md [title]
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

const [src, out, title = "Quint trace"] = process.argv.slice(2);

const unwrap = (v) => {
  if (v === null || v === undefined) return v;
  if (typeof v === "object") {
    if ("#bigint" in v) return Number(v["#bigint"]);
    if ("#map" in v) return new Map(v["#map"].map(([k, val]) => [unwrap(k), unwrap(val)]));
    if ("#set" in v) return v["#set"].map(unwrap);
    if ("#tup" in v) return v["#tup"].map(unwrap);
    if ("#unserializable" in v) return v["#unserializable"];
  }
  return v;
};

const trace = JSON.parse(readFileSync(src, "utf8"));
const vars = trace.vars ?? [];
const short = (name) => name.split("::").pop();
const pick = (state, field) => {
  const key = vars.find((v) => short(v) === field);
  return key ? unwrap(state[key]) : undefined;
};

const fmt = (v) => {
  if (v instanceof Map) return `{${[...v.entries()].map(([k, val]) => `${k}:${val}`).join(",")}}`;
  if (Array.isArray(v)) return `[${v.join(",")}]`;
  return String(v);
};

function actionBetween(prev, cur) {
  const bal = pick(prev, "balance");
  const nbal = pick(cur, "balance");
  const pcPrev = pick(prev, "pc");
  const pcCur = pick(cur, "pc");
  const qPrev = pick(prev, "queue");
  const qCur = pick(cur, "queue");
  const mPrev = pick(prev, "msg");
  const mCur = pick(cur, "msg");

  const pcOf = (pc, w) => (pc instanceof Map ? pc.get(w) : undefined);
  const pcs = pcPrev instanceof Map ? [...pcPrev.keys()] : [1, 2];
  const workerOf = (from, to) => pcs.find((w) => pcOf(from, w) !== pcOf(to, w));

  if (pcPrev instanceof Map && pcCur instanceof Map) {
    const w = workerOf(pcPrev, pcCur);
    if (w !== undefined) {
      const a = pcOf(pcPrev, w);
      const b = pcOf(pcCur, w);
      if (a === "idle" && b === "picked") return `Pick(${w})`;
      if (a === "picked" && b === "checked") return `Check(${w})`;
      if (a === "checked" && b === "done") return `Charge(${w})`;
      if (a === "done" && b === "idle") return `Ack(${w})`;
      if (b === "idle") return `Crash(${w})`;
    }
  }
  if (qPrev !== undefined && qCur !== undefined && fmt(qPrev) !== fmt(qCur)) return "Ack";
  if (bal !== nbal) return "Charge";
  if (mPrev !== undefined && fmt(mPrev) !== fmt(mCur)) return "Pick";
  return "Step";
}

const lines = ["sequenceDiagram", "  participant M as Model", "  participant S as State"];
lines.push(`  Note over M,S: ${title}`);
trace.states.forEach((s, i) => {
  const note = `balance=${pick(s, "balance")}, debits=${pick(s, "debits")}`;
  if (i === 0) {
    lines.push("  M->>S: Init");
  } else {
    lines.push(`  M->>S: ${actionBetween(trace.states[i - 1], s)}`);
  }
  lines.push(`  Note right of S: ${note}`);
});

mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, lines.join("\n") + "\n");
console.log(`${src}: ${trace.states.length} states -> ${out}`);
