#!/usr/bin/env node
// Checks the Copilot-generated Quint spec in $SPEC_WORK (default .spec-out), renders Mermaid
// diagrams from the traces Quint writes, and builds the PR comment.
//
// Exit codes: 0 all good, 1 Pass violated an invariant (a real bug), 2 spec invalid or too weak.
//
// Node 22 built-ins only, ESM. Override the Quint CLI with QUINT="<command>".
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORK = path.resolve(repoRoot, process.env.SPEC_WORK || '.spec-out');
const SPEC = path.join(WORK, 'Spec.qnt');
const MANIFEST = path.join(WORK, 'manifest.json');
const TRACES = path.join(WORK, 'traces');
const FEEDBACK = path.join(WORK, 'feedback.txt');
const RESULTS = path.join(WORK, 'results.json');
const COMMENT = path.join(WORK, 'comment.md');

const QUINT = (process.env.QUINT || 'npx --yes @informalsystems/quint@0.35.0')
  .split(/\s+/)
  .filter(Boolean);

const SEED = '0x1';
const PASS_SAMPLES = 2000;
const PASS_TRACES = 200;
const MAX_STEPS = 15;
const DEFECT_SAMPLES = 3000;
const VERIFY_STEPS = 6;
const NOTE_LIMIT = 80;

const NAME_RE = /^[A-Za-z][A-Za-z0-9_]*$/;

// ---------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------

function relative(target) {
  return path.relative(repoRoot, target) || target;
}

function runQuint(args) {
  const result = spawnSync(QUINT[0], [...QUINT.slice(1), ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: process.env,
  });
  if (result.error) {
    return { status: 1, output: `could not run ${QUINT[0]}: ${result.error.message}` };
  }
  return { status: result.status === null ? 1 : result.status, output: `${result.stdout || ''}${result.stderr || ''}` };
}

function firstLine(text) {
  const line = String(text || '')
    .split('\n')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  return line.length > 0 ? line[0] : '';
}

function violatedNames(output) {
  const names = new Set();
  for (const match of String(output).matchAll(/❌\s*([A-Za-z][A-Za-z0-9_]*)/g)) {
    names.add(match[1]);
  }
  return [...names];
}

function reportsViolation(output) {
  return /\[violation\]/.test(output) || /found a counterexample/.test(output) || violatedNames(output).length > 0;
}

function looksLikeInfrastructureFailure(output) {
  return /(could not (find|download|start)|failed to (fetch|download)|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNREFUSED|self.signed|certificate|proxy|network)/i.test(
    String(output),
  );
}

// ---------------------------------------------------------------------------
// manifest
// ---------------------------------------------------------------------------

function validateManifest(manifest) {
  const problems = [];
  const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
  const wantString = (value, where) => {
    if (typeof value !== 'string' || value.trim().length === 0) {
      problems.push(`${where} must be a non-empty string`);
      return false;
    }
    return true;
  };
  const wantName = (value, where) => {
    if (typeof value !== 'string' || !NAME_RE.test(value)) {
      problems.push(`${where} must match ${NAME_RE} (got ${JSON.stringify(value)})`);
      return false;
    }
    return true;
  };
  const wantStrings = (value, where, { allowEmpty = true } = {}) => {
    if (!Array.isArray(value)) {
      problems.push(`${where} must be an array of strings`);
      return false;
    }
    if (!allowEmpty && value.length === 0) {
      problems.push(`${where} must not be empty`);
      return false;
    }
    value.forEach((item, index) => {
      if (typeof item !== 'string' || item.trim().length === 0) {
        problems.push(`${where}[${index}] must be a non-empty string`);
      }
    });
    return true;
  };

  if (!isObject(manifest)) {
    return ['manifest.json must contain a JSON object'];
  }

  wantString(manifest.title, 'title');
  wantString(manifest.summary, 'summary');
  wantStrings(manifest.abstractions, 'abstractions');
  wantName(manifest.passModule, 'passModule');

  const invariantNames = [];
  if (!Array.isArray(manifest.invariants)) {
    problems.push('invariants must be an array');
  } else {
    if (manifest.invariants.length < 2) {
      problems.push(`invariants must list at least 2 entries (got ${manifest.invariants.length})`);
    }
    manifest.invariants.forEach((entry, index) => {
      if (!isObject(entry)) {
        problems.push(`invariants[${index}] must be an object`);
        return;
      }
      if (wantName(entry.name, `invariants[${index}].name`)) {
        if (invariantNames.includes(entry.name)) {
          problems.push(`invariants[${index}].name ${entry.name} is listed twice`);
        }
        invariantNames.push(entry.name);
      }
      wantString(entry.description, `invariants[${index}].description`);
    });
  }

  if (!Array.isArray(manifest.mustFail)) {
    problems.push('mustFail must be an array');
  } else {
    if (manifest.mustFail.length < 1) {
      problems.push('mustFail must list at least 1 entry');
    }
    manifest.mustFail.forEach((entry, index) => {
      if (!isObject(entry)) {
        problems.push(`mustFail[${index}] must be an object`);
        return;
      }
      wantName(entry.module, `mustFail[${index}].module`);
      if (wantName(entry.invariant, `mustFail[${index}].invariant`) && !invariantNames.includes(entry.invariant)) {
        problems.push(`mustFail[${index}].invariant ${entry.invariant} is not listed in invariants`);
      }
      wantString(entry.description, `mustFail[${index}].description`);
    });
  }

  if (manifest.findings !== undefined) {
    wantStrings(manifest.findings, 'findings');
  }

  const diagram = manifest.diagram;
  if (!isObject(diagram)) {
    problems.push('diagram must be an object');
    return problems;
  }
  const participantIds = [];
  if (!Array.isArray(diagram.participants) || diagram.participants.length === 0) {
    problems.push('diagram.participants must be a non-empty array');
  } else {
    diagram.participants.forEach((entry, index) => {
      if (!isObject(entry)) {
        problems.push(`diagram.participants[${index}] must be an object`);
        return;
      }
      if (wantName(entry.id, `diagram.participants[${index}].id`)) {
        if (participantIds.includes(entry.id)) {
          problems.push(`diagram.participants[${index}].id ${entry.id} is listed twice`);
        }
        participantIds.push(entry.id);
      }
      wantString(entry.label, `diagram.participants[${index}].label`);
    });
  }
  if (!isObject(diagram.actions) || Object.keys(diagram.actions).length === 0) {
    problems.push('diagram.actions must be a non-empty object');
  } else {
    for (const [key, action] of Object.entries(diagram.actions)) {
      const where = `diagram.actions.${key}`;
      if (!NAME_RE.test(key)) {
        problems.push(`${where} key must match ${NAME_RE}`);
      }
      if (!isObject(action)) {
        problems.push(`${where} must be an object`);
        continue;
      }
      for (const side of ['from', 'to']) {
        if (!participantIds.includes(action[side])) {
          problems.push(`${where}.${side} ${JSON.stringify(action[side])} is not a participant id`);
        }
      }
      wantString(action.label, `${where}.label`);
    }
  }
  if (diagram.actorPick !== undefined && diagram.actorPick !== null) {
    if (typeof diagram.actorPick !== 'string' || !NAME_RE.test(diagram.actorPick)) {
      problems.push(`diagram.actorPick must match ${NAME_RE}`);
    }
  }
  if (diagram.showVars !== undefined) {
    wantStrings(diagram.showVars, 'diagram.showVars', { allowEmpty: false });
  }
  return problems;
}

// ---------------------------------------------------------------------------
// ITF traces
// ---------------------------------------------------------------------------

function decodeState(raw) {
  const state = {};
  for (const [key, value] of Object.entries(raw)) {
    state[key.slice(key.lastIndexOf('::') + 2)] = decode(value);
  }
  return state;
}

function decode(value) {
  if (Array.isArray(value)) {
    return value.map(decode);
  }
  if (value && typeof value === 'object') {
    if ('#bigint' in value) {
      return Number(value['#bigint']);
    }
    if ('#map' in value) {
      return new Map(value['#map'].map(([key, item]) => [decode(key), decode(item)]));
    }
    if ('#set' in value) {
      return value['#set'].map(decode);
    }
    if ('#tup' in value) {
      return value['#tup'].map(decode);
    }
    const record = {};
    for (const [key, item] of Object.entries(value)) {
      record[key] = decode(item);
    }
    return record;
  }
  return value;
}

function traceIndex(file) {
  const match = /_(\d+)\.itf\.json$/.exec(file);
  return match ? Number(match[1]) : 0;
}

function readTraces(prefix) {
  if (!fs.existsSync(TRACES)) {
    return [];
  }
  const files = fs
    .readdirSync(TRACES)
    .filter((file) => file.startsWith(`${prefix}_`) && file.endsWith('.itf.json'))
    .sort((a, b) => traceIndex(a) - traceIndex(b));
  return files.map((file) => {
    const doc = JSON.parse(fs.readFileSync(path.join(TRACES, file), 'utf8'));
    return (doc.states || []).map(decodeState);
  });
}

function pick(picks, key) {
  const choice = picks ? picks[key] : undefined;
  if (!choice || choice.tag !== 'Some') {
    return undefined;
  }
  return choice.value;
}

function stateVars(state) {
  return Object.keys(state).filter((key) => key !== 'actionTaken' && key !== 'nondetPicks');
}

function stepsOf(trace) {
  const steps = [];
  for (let index = 1; index < trace.length; index += 1) {
    const current = trace[index];
    const raw = current.actionTaken;
    steps.push({
      action: typeof raw === 'string' ? raw : 'unknown',
      previous: trace[index - 1],
      current,
      picks: current.nondetPicks && typeof current.nondetPicks === 'object' ? current.nondetPicks : {},
    });
  }
  return steps;
}

// ---------------------------------------------------------------------------
// Mermaid text
// ---------------------------------------------------------------------------

function ascii(text) {
  return String(text).replace(/[^\x20-\x7e]/g, ' ');
}

function sequenceText(text) {
  return ascii(text)
    .replace(/[;#{}"]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function flowText(text) {
  return ascii(text)
    .replace(/["]/g, "'")
    .replace(/[[\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function truncate(text, limit = NOTE_LIMIT) {
  return text.length <= limit ? text : `${text.slice(0, limit - 3)}...`;
}

function formatValue(value) {
  if (value === undefined) {
    return 'undefined';
  }
  if (value === null) {
    return 'null';
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  if (typeof value === 'string') {
    return sequenceText(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(formatValue).join(', ')}]`;
  }
  if (value instanceof Map) {
    const parts = [...value.entries()].map(([key, item]) => `${formatValue(key)}:${formatValue(item)}`);
    return `(${parts.join(', ')})`;
  }
  if (typeof value === 'object') {
    const parts = Object.keys(value)
      .sort()
      .map((key) => `${key}=${formatValue(value[key])}`);
    return `(${parts.join(' ')})`;
  }
  return sequenceText(String(value));
}

function normalise(value) {
  if (value instanceof Map) {
    return {
      '#map': [...value.entries()]
        .map(([key, item]) => [normalise(key), normalise(item)])
        .sort((a, b) => JSON.stringify(a[0]).localeCompare(JSON.stringify(b[0]))),
    };
  }
  if (Array.isArray(value)) {
    return value.map(normalise);
  }
  if (value && typeof value === 'object') {
    const record = {};
    for (const key of Object.keys(value).sort()) {
      record[key] = normalise(value[key]);
    }
    return record;
  }
  return value;
}

function sameValue(left, right) {
  return JSON.stringify(normalise(left)) === JSON.stringify(normalise(right));
}

function sanitiseId(name) {
  const cleaned = String(name).replace(/[^A-Za-z0-9_]/g, '_');
  return /^[A-Za-z_]/.test(cleaned) ? cleaned : `n_${cleaned}`;
}

function renderFlowchart(traces) {
  const nodes = new Set(['Start']);
  const edges = new Map();
  for (const trace of traces) {
    const path = ['Start'];
    for (const step of stepsOf(trace)) {
      path.push(step.action === '' ? 'Done' : step.action);
    }
    for (const label of path) {
      nodes.add(label);
    }
    for (let index = 1; index < path.length; index += 1) {
      const key = `${path[index - 1]}\u0000${path[index]}`;
      edges.set(key, (edges.get(key) || 0) + 1);
    }
  }
  const ordered = ['Start', ...[...nodes].filter((name) => name !== 'Start' && name !== 'Done').sort()];
  if (nodes.has('Done')) {
    ordered.push('Done');
  }
  const lines = ['  flowchart LR'];
  lines.push(...ordered.map((name) => `    ${sanitiseId(name)}["${flowText(name)}"]`));
  const sortedEdges = [...edges.entries()].sort((a, b) => {
    const [fromA, toA] = a[0].split('\u0000');
    const [fromB, toB] = b[0].split('\u0000');
    return fromA === fromB ? toA.localeCompare(toB) : fromA.localeCompare(fromB);
  });
  for (const [key, count] of sortedEdges) {
    const [from, to] = key.split('\u0000');
    lines.push(`    ${sanitiseId(from)} -->|"n=${count}"| ${sanitiseId(to)}`);
  }
  return lines.join('\n');
}

function renderSequence(trace, manifest, options = {}) {
  const diagram = manifest.diagram;
  const steps = stepsOf(trace);
  const actorPick = typeof diagram.actorPick === 'string' ? diagram.actorPick : undefined;

  // Split the actor into one Mermaid participant per pick value, e.g. `participant Client1 as
  // Client 1`. The actor is the participant that starts the first action in the trace carrying
  // the pick: the client, not the controller or the repository it calls on the way.
  const actorValues = new Map();
  if (actorPick) {
    const carrier = steps.find(
      (step) => diagram.actions[step.action] && pick(step.picks, actorPick) !== undefined,
    );
    const first = carrier ? diagram.actions[carrier.action].from : undefined;
    const actorIds = first === undefined ? [] : [first];
    for (const step of steps) {
      const mapped = diagram.actions[step.action];
      if (!mapped || !actorIds.includes(mapped.from)) {
        continue;
      }
      const value = pick(step.picks, actorPick);
      if (value === undefined) {
        continue;
      }
      const formatted = formatValue(value);
      const seen = actorValues.get(mapped.from) || [];
      if (!seen.includes(formatted)) {
        seen.push(formatted);
      }
      actorValues.set(mapped.from, seen);
    }
  }

  const declarations = [];
  for (const participant of diagram.participants) {
    const values = actorValues.get(participant.id);
    if (values && values.length > 0) {
      for (const value of values) {
        declarations.push({ id: `${participant.id}${value}`, line: `  participant ${participant.id}${value} as ${sequenceText(`${participant.label} ${value}`)}` });
      }
    } else {
      declarations.push({ id: participant.id, line: `  participant ${participant.id} as ${sequenceText(participant.label)}` });
    }
  }
  const first = declarations.length > 0 ? declarations[0].id : 'Client';
  const last = declarations.length > 0 ? declarations[declarations.length - 1].id : first;

  const showVars = Array.isArray(diagram.showVars) ? diagram.showVars : null;
  const lines = ['  sequenceDiagram', ...declarations.map((item) => item.line)];

  const actorIdFor = (participantId, step) => {
    if (!actorPick || !actorValues.has(participantId)) {
      return participantId;
    }
    const value = pick(step.picks, actorPick);
    return value === undefined ? participantId : `${participantId}${formatValue(value)}`;
  };

  steps.forEach((step, index) => {
    const mapped = diagram.actions[step.action];
    if (mapped) {
      const from = actorIdFor(mapped.from, step);
      const others = Object.keys(step.picks)
        .filter((key) => key !== actorPick && pick(step.picks, key) !== undefined)
        .sort()
        .map((key) => `${key}=${formatValue(pick(step.picks, key))}`);
      const label = sequenceText(mapped.label) + (others.length > 0 ? ` (${others.join(', ')})` : '');
      lines.push(`  ${from}->>${mapped.to}: ${truncate(label)}`);
      const changed = (showVars || stateVars(step.current))
        .filter((name) => step.current[name] !== undefined || step.previous[name] !== undefined)
        .filter((name) => !sameValue(step.previous[name], step.current[name]));
      if (changed.length > 0) {
        const text = changed.map((name) => `${name}=${formatValue(step.current[name])}`).join(', ');
        lines.push(`  Note over ${mapped.to}: ${truncate(sequenceText(text))}`);
      }
      return;
    }
    if (step.action === '') {
      if (index === steps.length - 1) {
        lines.push(`  Note over ${first},${last}: done`);
      }
      return;
    }
    lines.push(`  Note over ${first}: ${truncate(sequenceText(step.action))}`);
  });

  if (options.violation) {
    lines.push(`  Note over ${first},${last}: VIOLATION ${sequenceText(options.violation)}`);
  }
  return lines.join('\n');
}

function mermaidBlock(text) {
  return ['```mermaid', text, '```'].join('\n');
}

// ---------------------------------------------------------------------------
// report
// ---------------------------------------------------------------------------

const report = {
  manifest: null,
  stages: [],
  invariants: [],
  defects: [],
  violated: new Set(),
  verifyViolated: false,
  exampleTrace: null,
  passTraces: [],
  defectTraces: [],
  defectsSkipped: false,
  violationTrace: null,
  violationInvariant: null,
};

function stage(name, status, detail) {
  report.stages.push({ name, status, detail });
  console.error(`[spec-check] ${status.toUpperCase()} ${name}: ${detail}`);
}

function writeFeedback(text) {
  fs.mkdirSync(WORK, { recursive: true });
  fs.writeFileSync(FEEDBACK, `${text.trimEnd()}\n`, 'utf8');
}

function clearFeedback() {
  fs.rmSync(FEEDBACK, { force: true });
}

function invariantsTable() {
  const rows = ['| Invariant | Description | Result |', '| --- | --- | --- |'];
  for (const entry of report.invariants) {
    const result = report.violated.has(entry.name) ? 'VIOLATED' : 'holds';
    rows.push(`| \`${entry.name}\` | ${entry.description} | ${result} |`);
  }
  return rows.join('\n');
}

function defectsTable() {
  const rows = ['| Module | Invariant | Caught? |', '| --- | --- | --- |'];
  for (const entry of report.defects) {
    const caught = report.defectsSkipped ? 'skipped' : entry.caught ? 'yes' : 'no';
    rows.push(`| \`${entry.module}\` | \`${entry.invariant}\` | ${caught} |`);
  }
  return rows.join('\n');
}

function stageTable() {
  const rows = ['| Stage | Result | Detail |', '| --- | --- | --- |'];
  for (const entry of report.stages) {
    const detail = String(entry.detail || '').replace(/\|/g, '\\|').split('\n')[0];
    rows.push(`| ${entry.name} | ${entry.status} | ${detail} |`);
  }
  return rows.join('\n');
}

function attemptsUsed() {
  try {
    const value = Number(fs.readFileSync(path.join(WORK, 'attempts'), 'utf8').trim());
    return Number.isFinite(value) && value > 0 ? value : null;
  } catch {
    return null;
  }
}

function shortHead() {
  const result = spawnSync('git', ['rev-parse', '--short=12', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' });
  const value = `${result.stdout || ''}`.trim();
  return value.length > 0 ? value : 'unknown';
}

function statusLine(exitCode) {
  if (exitCode === 0) {
    return 'Checks passed';
  }
  const attempts = attemptsUsed();
  if (exitCode === 1) {
    const names = [...report.violated];
    const subject = names.length > 0 ? names.map((name) => `\`${name}\``).join(', ') : 'an invariant';
    return `Checks FAILED: ${subject} violated`;
  }
  if (attempts !== null) {
    return `Spec could not be validated after ${attempts} attempt${attempts === 1 ? '' : 's'}`;
  }
  return 'Spec could not be validated';
}

function writeComment(exitCode) {
  const manifest = report.manifest;
  const title = manifest && typeof manifest.title === 'string' ? manifest.title : 'generated spec';
  const lines = ['<!-- spec-from-pr -->', `## Generated spec: ${title}`, '', statusLine(exitCode), ''];

  if (manifest && typeof manifest.summary === 'string') {
    lines.push(manifest.summary, '');
  }

  lines.push('### Checks', '', stageTable(), '', '### Invariants', '', manifest ? invariantsTable() : '_no manifest_', '');

  if (report.defects.length > 0) {
    lines.push('### Defects caught', '', defectsTable(), '');
  }

  const findings = manifest && Array.isArray(manifest.findings) ? manifest.findings : [];
  if (findings.length > 0) {
    lines.push('### Findings', '', ...findings.map((item) => `- ${item}`), '');
  }

  const abstractions = manifest && Array.isArray(manifest.abstractions) ? manifest.abstractions : [];
  if (abstractions.length > 0) {
    lines.push('### Abstractions', '', ...abstractions.map((item) => `- ${item}`), '');
  }

  const sections = [];
  if (report.passTraces.length > 0) {
    sections.push(['Action flow', renderFlowchart(report.passTraces)]);
  }
  if (report.exampleTrace !== null) {
    sections.push(['Example run', renderSequence(report.exampleTrace, manifest)]);
  }
  for (const defect of report.defectTraces) {
    sections.push([
      `Counterexample: ${defect.module}`,
      renderSequence(defect.trace, manifest, { violation: defect.violation }),
    ]);
  }
  if (report.violationTrace !== null && manifest) {
    sections.push([
      `Counterexample: ${manifest.passModule}`,
      renderSequence(report.violationTrace, manifest, { violation: report.violationInvariant || 'invariant' }),
    ]);
  }
  if (sections.length > 0) {
    for (const [heading, diagram] of sections) {
      lines.push(`### ${heading}`, '', mermaidBlock(diagram), '');
    }
  }

  let spec = '';
  try {
    spec = fs.readFileSync(SPEC, 'utf8');
  } catch {
    spec = '(no Spec.qnt was written)';
  }
  lines.push(
    '<details><summary>Generated Quint spec</summary>',
    '',
    '```quint',
    spec.trimEnd(),
    '```',
    '',
    '</details>',
    '',
  );

  const model = process.env.COPILOT_MODEL || 'gpt-6-luna';
  const source = process.env.SPEC_INSTRUCTIONS_SOURCE || '.spec/instructions.md';
  const sha = process.env.HEAD_SHA || shortHead();
  lines.push(`Generated by Copilot CLI (${model}) from .spec/instructions.md (${source}) for commit ${sha}`);

  fs.mkdirSync(WORK, { recursive: true });
  fs.writeFileSync(COMMENT, `${lines.join('\n')}\n`, 'utf8');
}

function writeResults(exitCode) {
  const results = {
    exitCode,
    stages: report.stages,
    invariants: report.invariants.map((entry) => ({
      ...entry,
      result: report.violated.has(entry.name) ? 'violated' : 'holds',
    })),
    defects: report.defects,
    traces: {
      pass: report.passTraces.length,
      defects: report.defectTraces.map((item) => item.module),
      violation: report.violationTrace !== null,
    },
  };
  fs.writeFileSync(RESULTS, `${JSON.stringify(results, null, 2)}\n`, 'utf8');
}

// ---------------------------------------------------------------------------
// stages
// ---------------------------------------------------------------------------

function readManifest() {
  if (!fs.existsSync(MANIFEST)) {
    stage('Manifest', 'fail', 'manifest.json is missing');
    writeFeedback('manifest.json was not written. Write it next to Spec.qnt, following the schema in the instructions.');
    return false;
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
  } catch (error) {
    stage('Manifest', 'fail', 'manifest.json is not valid JSON');
    writeFeedback(`manifest.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
  const problems = validateManifest(parsed);
  if (problems.length > 0) {
    stage('Manifest', 'fail', `${problems.length} problem(s)`);
    writeFeedback(`manifest.json does not follow the schema:\n${problems.map((item) => `- ${item}`).join('\n')}`);
    return false;
  }
  report.manifest = parsed;
  report.invariants = parsed.invariants;
  stage('Manifest', 'pass', `${parsed.invariants.length} invariants, ${parsed.mustFail.length} defects`);
  return true;
}

function typecheck() {
  if (!fs.existsSync(SPEC)) {
    stage('Typecheck', 'fail', 'Spec.qnt is missing');
    writeFeedback('Spec.qnt was not written.');
    return false;
  }
  const result = runQuint(['typecheck', relative(SPEC)]);
  if (result.status !== 0) {
    stage('Typecheck', 'fail', firstLine(result.output) || 'typecheck failed');
    writeFeedback(`Spec.qnt does not typecheck:\n\n${result.output.trim()}`);
    return false;
  }
  stage('Typecheck', 'pass', 'quint typecheck is clean');
  return true;
}

function simulatePass(manifest) {
  const names = report.invariants.map((entry) => entry.name);
  fs.rmSync(TRACES, { recursive: true, force: true });
  fs.mkdirSync(TRACES, { recursive: true });

  const args = [
    'run',
    relative(SPEC),
    `--main=${manifest.passModule}`,
    '--invariants',
    ...names,
    `--max-samples=${PASS_SAMPLES}`,
    `--n-traces=${PASS_TRACES}`,
    `--max-steps=${MAX_STEPS}`,
    `--seed=${SEED}`,
    '--mbt',
    '--backend=typescript',
    `--out-itf=${relative(path.join(TRACES, 'pass_{seq}.itf.json'))}`,
  ];
  const result = runQuint(args);
  report.passTraces = readTraces('pass');

  const violated = violatedNames(result.output);
  if (result.status === 0) {
    stage('Simulate Pass', 'pass', `${report.passTraces.length} traces, no violation`);
  } else if (violated.length > 0 || reportsViolation(result.output)) {
    for (const name of violated) {
      report.violated.add(name);
    }
    // Capture one trace for the comment: a single-trace rerun, else the last trace written
    // before Quint stopped (it stops on the violation).
    const single = runQuint([
      'run',
      relative(SPEC),
      `--main=${manifest.passModule}`,
      '--invariants',
      ...names,
      `--max-samples=${PASS_SAMPLES}`,
      '--n-traces=1',
      `--max-steps=${MAX_STEPS}`,
      `--seed=${SEED}`,
      '--mbt',
      '--backend=typescript',
      `--out-itf=${relative(path.join(TRACES, 'violation_{seq}.itf.json'))}`,
    ]);
    const singleTraces = readTraces('violation');
    if (singleTraces.length > 0) {
      report.violationTrace = singleTraces[0];
    } else if (report.passTraces.length > 0) {
      report.violationTrace = report.passTraces[report.passTraces.length - 1];
    }
    const subject = violated.length > 0 ? violated.join(', ') : 'an invariant (Quint named none)';
    report.violationInvariant = violated.length > 0 ? violated[0] : null;
    stage('Simulate Pass', 'fail', `${subject} violated`);
    if (violated.length === 0) {
      for (const name of names) {
        report.violated.add(name);
      }
    }
    if (singleTraces.length === 0) {
      console.error('[spec-check] the single-trace rerun found no violation; using the last trace of the full run');
    }
  } else {
    stage('Simulate Pass', 'fail', firstLine(result.output) || 'quint run failed');
    writeFeedback(`quint run could not simulate module ${manifest.passModule}:\n\n${result.output.trim()}`);
    return false;
  }

  if (report.violated.size > 0) {
    const passing = report.passTraces.filter((trace) => trace !== report.violationTrace);
    report.exampleTrace = passing.length > 0 ? passing[0] : null;
    return false;
  }

  // One more single-trace run for a small, readable example run.
  const example = runQuint([
    'run',
    relative(SPEC),
    `--main=${manifest.passModule}`,
    '--invariants',
    ...names,
    `--max-samples=${PASS_SAMPLES}`,
    '--n-traces=1',
    `--max-steps=${MAX_STEPS}`,
    '--seed=0x2',
    '--mbt',
    '--backend=typescript',
    `--out-itf=${relative(path.join(TRACES, 'example_{seq}.itf.json'))}`,
  ]);
  const exampleTraces = readTraces('example');
  report.exampleTrace = exampleTraces.length > 0 ? exampleTraces[0] : report.passTraces[0] || null;
  if (example.status !== 0) {
    console.error('[spec-check] the single-trace example run reported a violation; using the first full trace');
  }
  return true;
}

function verifyPass(manifest) {
  if (report.violated.size > 0) {
    stage('Verify Pass', 'skip', 'skipped: the simulation already violated an invariant');
    return true;
  }
  const names = report.invariants.map((entry) => entry.name);
  const result = runQuint([
    'verify',
    relative(SPEC),
    `--main=${manifest.passModule}`,
    '--invariants',
    ...names,
    `--max-steps=${VERIFY_STEPS}`,
  ]);
  if (result.status === 0) {
    stage('Verify Pass', 'pass', `Apalache found no counterexample within ${VERIFY_STEPS} steps`);
    return true;
  }
  if (reportsViolation(result.output)) {
    for (const name of violatedNames(result.output)) {
      report.violated.add(name);
    }
    report.verifyViolated = true;
    if (violatedNames(result.output).length === 0) {
      for (const name of names) {
        report.violated.add(name);
      }
    }
    stage('Verify Pass', 'fail', `Apalache found a counterexample (${firstLine(result.output)})`);
    return true;
  }
  if (looksLikeInfrastructureFailure(result.output)) {
    stage('Verify Pass', 'skip', `Apalache unavailable: ${firstLine(result.output)}`);
    return true;
  }
  stage('Verify Pass', 'fail', firstLine(result.output) || 'quint verify failed');
  writeFeedback(`quint verify could not check module ${manifest.passModule}:\n\n${result.output.trim()}`);
  return false;
}

function runDefects(manifest) {
  if (report.violated.size > 0) {
    for (const entry of manifest.mustFail) {
      report.defects.push({ ...entry, caught: false });
    }
    report.defectsSkipped = true;
    stage('Defects', 'skip', 'skipped: Pass already violated an invariant');
    return true;
  }
  const problems = [];
  for (const entry of manifest.mustFail) {
    const prefix = `defect_${entry.module}`;
    const result = runQuint([
      'run',
      relative(SPEC),
      `--main=${entry.module}`,
      '--invariants',
      entry.invariant,
      `--max-samples=${DEFECT_SAMPLES}`,
      '--n-traces=1',
      `--max-steps=${MAX_STEPS}`,
      `--seed=${SEED}`,
      '--mbt',
      '--backend=typescript',
      `--out-itf=${relative(path.join(TRACES, `${prefix}_{seq}.itf.json`))}`,
    ]);
    const caught = result.status !== 0 && violatedNames(result.output).includes(entry.invariant);
    report.defects.push({ module: entry.module, invariant: entry.invariant, description: entry.description, caught });
    const traces = readTraces(prefix);
    if (caught) {
      if (traces.length > 0) {
        report.defectTraces.push({ module: entry.module, violation: entry.invariant, trace: traces[0] });
      } else {
        console.error(`[spec-check] ${entry.module} wrote no ITF trace`);
      }
    }
    if (!caught) {
      problems.push(
        `Defect ${entry.module} did not violate ${entry.invariant}; strengthen the invariant or the defect`,
      );
    }
  }
  if (problems.length > 0) {
    stage('Defects', 'fail', `${problems.length} defect(s) were not caught`);
    writeFeedback(`${problems.join('\n')}\n\nEach Defect module must make its invariant fail.`);
    return false;
  }
  stage('Defects', 'pass', `${report.defects.length} defect(s) caught`);
  return true;
}

function buildDiagrams(manifest) {
  try {
    if (report.passTraces.length === 0) {
      throw new Error('no Pass trace to draw');
    }
    renderFlowchart(report.passTraces);
    if (manifest && report.exampleTrace !== null) {
      renderSequence(report.exampleTrace, manifest);
    }
    stage('Diagrams', 'pass', `${report.passTraces.length} pass traces, ${report.defectTraces.length} counterexample(s)`);
    return true;
  } catch (error) {
    stage('Diagrams', 'fail', error instanceof Error ? error.message : String(error));
    return false;
  }
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

function main() {
  for (const directory of [WORK, TRACES]) {
    fs.mkdirSync(directory, { recursive: true });
  }

  if (!readManifest()) {
    return 2;
  }
  const manifest = report.manifest;

  if (!typecheck()) {
    return 2;
  }
  clearFeedback();

  const simulated = simulatePass(manifest);
  const verified = verifyPass(manifest);
  const defectsOk = runDefects(manifest);
  buildDiagrams(manifest);

  if (report.violated.size > 0 || report.verifyViolated) {
    return 1;
  }
  if (!simulated || !verified || !defectsOk) {
    return 2;
  }
  return 0;
}

let exitCode;
try {
  exitCode = main();
} catch (error) {
  stage('Internal', 'fail', error instanceof Error ? error.message : String(error));
  writeFeedback(`the checker crashed: ${error instanceof Error ? error.stack : String(error)}`);
  exitCode = 2;
}

try {
  writeComment(exitCode);
  writeResults(exitCode);
} catch (error) {
  console.error(error instanceof Error ? error.stack : String(error));
  if (exitCode === 0) {
    exitCode = 2;
  }
}

process.exit(exitCode);
