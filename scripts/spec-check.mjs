#!/usr/bin/env node
// Checks the Copilot-generated Quint spec in $SPEC_WORK (default .spec-out), matches its
// scenarios against the real JUnit tests, renders one Mermaid sequence diagram per scenario
// from the `quint test` traces, and builds the PR comment.
//
// Exit codes: 0 all good, 1 the real code fails (a violated rule or a failing JUnit test),
// 2 the spec or an expectation is invalid (Copilot is asked to try again).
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
const LOCK = path.join(WORK, 'scenarios.lock.json');
const QUINT_TEST_REPORT = path.join(WORK, 'quint-test.json');
const DIFF = path.join(WORK, 'diff.patch');
const JUNIT_DIR = path.resolve(repoRoot, process.env.JUNIT_DIR || 'build/test-results/test');

const QUINT = (process.env.QUINT || 'npx --yes @informalsystems/quint@0.35.0')
  .split(/\s+/)
  .filter(Boolean);

const SEED = '0x1';
const PASS_SAMPLES = 2000;
const PASS_TRACES = 200;
const MAX_STEPS = 15;
const BUG_SAMPLES = 3000;
// Apalache's cost grows sharply with depth: a two-endpoint model took 18 s at 4 steps and did not
// finish in 20 minutes at 5. Keep the bounded check shallow and capped; simulation covers depth.
const VERIFY_STEPS = Number(process.env.SPEC_VERIFY_STEPS || 4);
const VERIFY_TIMEOUT_MS = Number(process.env.SPEC_VERIFY_TIMEOUT_MS || 5 * 60 * 1000);
const NOTE_LIMIT = 80;
const MIN_SCENARIOS = 4;
const MAX_SCENARIOS = 6;
const MAX_MODEL_SCENARIOS = 2;
const MIN_CODE_SCENARIOS = 3;
const UNCOVERED_TEST_LIMIT = 10;

const NAME_RE = /^[A-Za-z][A-Za-z0-9_]*$/;

// Scenario traces carry no `mbt::actionTaken`; these variables only drive the model or the
// trace inference, so they are never shown in a diagram note.
const HIDDEN_VARS = ['pc', 'lastAction', 'outcome'];
// Client-indexed variables, in the order used to work out which client acted.
const ACTOR_VARS = ['lastAction', 'pc', 'status'];

const HTTP_STATUS_ASSERTIONS = {
  isOk: 200,
  isCreated: 201,
  isNoContent: 204,
  isBadRequest: 400,
  isNotFound: 404,
  isConflict: 409,
  isUnprocessableEntity: 422,
};

// ---------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------

function relative(target) {
  return path.relative(repoRoot, target) || target;
}

function runQuint(args, options = {}) {
  const result = spawnSync(QUINT[0], [...QUINT.slice(1), ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: process.env,
    timeout: options.timeoutMs,
    killSignal: 'SIGKILL',
  });
  if (result.error && result.error.code === 'ETIMEDOUT') {
    return { status: 1, timedOut: true, output: `timed out after ${Math.round(options.timeoutMs / 1000)} s` };
  }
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

function unescapeXml(text) {
  return String(text)
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function listFiles(directory, predicate) {
  const found = [];
  if (!fs.existsSync(directory)) {
    return found;
  }
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      found.push(...listFiles(full, predicate));
    } else if (predicate(full)) {
      found.push(full);
    }
  }
  return found;
}

// ---------------------------------------------------------------------------
// manifest
// ---------------------------------------------------------------------------

function validateManifest(manifest, problems) {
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

  wantString(manifest.title, 'title');
  wantString(manifest.summary, 'summary');
  wantStrings(manifest.abstractions, 'abstractions');
  if (manifest.passModule !== undefined) {
    wantName(manifest.passModule, 'passModule');
  }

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

  if (manifest.mustFail !== undefined) {
    problems.push('mustFail is gone: list the planted bugs under "bugs" instead, each with module, invariant, title and description');
  }
  if (!Array.isArray(manifest.bugs)) {
    problems.push('bugs must be an array of at least 1 entry ({ module, invariant, title, description })');
  } else {
    if (manifest.bugs.length < 1) {
      problems.push('bugs must list at least 1 entry');
    }
    manifest.bugs.forEach((entry, index) => {
      if (!isObject(entry)) {
        problems.push(`bugs[${index}] must be an object`);
        return;
      }
      wantName(entry.module, `bugs[${index}].module`);
      if (wantName(entry.invariant, `bugs[${index}].invariant`) && !invariantNames.includes(entry.invariant)) {
        problems.push(`bugs[${index}].invariant ${entry.invariant} is not listed in invariants`);
      }
      wantString(entry.title, `bugs[${index}].title`);
      wantString(entry.description, `bugs[${index}].description`);
    });
  }

  validateScenarios(manifest, problems);

  if (manifest.findings !== undefined) {
    wantStrings(manifest.findings, 'findings');
  }

  const diagram = manifest.diagram;
  if (!isObject(diagram)) {
    problems.push('diagram must be an object');
    return;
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
      if (action.request !== undefined) {
        wantString(action.request, `${where}.request`);
      }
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
  const hiddenVars = diagram.hiddenVars !== undefined ? diagram.hiddenVars : manifest.hiddenVars;
  if (hiddenVars !== undefined) {
    wantStrings(hiddenVars, 'diagram.hiddenVars');
  }
}

function validateScenarios(manifest, problems) {
  const scenarios = manifest.scenarios;
  if (!Array.isArray(scenarios)) {
    problems.push(`scenarios must be an array of ${MIN_SCENARIOS}-${MAX_SCENARIOS} entries`);
    return;
  }
  if (scenarios.length < MIN_SCENARIOS || scenarios.length > MAX_SCENARIOS) {
    problems.push(
      `scenarios must list ${MIN_SCENARIOS}-${MAX_SCENARIOS} entries (got ${scenarios.length})`,
    );
  }
  const ids = [];
  const whens = new Map();
  let code = 0;
  let model = 0;

  scenarios.forEach((entry, index) => {
    const where = `scenarios[${index}]`;
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      problems.push(`${where} must be an object`);
      return;
    }
    if (typeof entry.id === 'string' && NAME_RE.test(entry.id)) {
      if (ids.includes(entry.id)) {
        problems.push(`${where}.id ${entry.id} is listed twice`);
      }
      ids.push(entry.id);
    } else {
      problems.push(`${where}.id must match ${NAME_RE} (got ${JSON.stringify(entry.id)})`);
    }
    if (typeof entry.test !== 'string' || !NAME_RE.test(entry.test)) {
      problems.push(`${where}.test must be the name of a Quint run matching ${NAME_RE}`);
    } else if (!/^Test/.test(entry.test)) {
      problems.push(`${where}.test ${entry.test} must start with "Test" so quint test --match='^Test' finds it`);
    }
    if (typeof entry.title !== 'string' || entry.title.trim().length === 0) {
      problems.push(`${where}.title must be a short non-empty phrase`);
    }
    for (const field of ['given', 'when', 'then']) {
      const value = entry[field];
      if (!Array.isArray(value) || value.length === 0) {
        problems.push(`${where}.${field} must be a non-empty array of strings`);
        continue;
      }
      value.forEach((item, position) => {
        if (typeof item !== 'string' || item.trim().length === 0) {
          problems.push(`${where}.${field}[${position}] must be a non-empty string`);
        }
      });
    }
    if (Array.isArray(entry.when) && entry.when.every((item) => typeof item === 'string')) {
      const key = entry.when.join('\n');
      if (whens.has(key)) {
        problems.push(
          `${where}.when is identical to scenarios[${whens.get(key)}].when; every scenario must exercise a different request`,
        );
      } else {
        whens.set(key, index);
      }
    }
    if (entry.kind === 'code') {
      code += 1;
      if (typeof entry.junit !== 'string' || entry.junit.trim().length === 0) {
        problems.push(`${where}.junit must name the JUnit test this scenario is anchored to`);
      }
      if (!Number.isInteger(entry.expectedStatus)) {
        problems.push(`${where}.expectedStatus must be an HTTP status number, e.g. 200`);
      }
    } else if (entry.kind === 'model') {
      model += 1;
      if (entry.junit !== undefined) {
        problems.push(`${where}.junit must be absent when kind is "model"`);
      }
      if (entry.expectedStatus !== undefined) {
        problems.push(`${where}.expectedStatus must be absent when kind is "model"`);
      }
    } else {
      problems.push(`${where}.kind must be "code" or "model" (got ${JSON.stringify(entry.kind)})`);
    }
  });

  if (code < MIN_CODE_SCENARIOS && scenarios.length > 0) {
    problems.push(
      `at least ${MIN_CODE_SCENARIOS} scenarios must have kind "code" and a junit test (got ${code})`,
    );
  }
  if (model > MAX_MODEL_SCENARIOS) {
    problems.push(`at most ${MAX_MODEL_SCENARIOS} scenarios may be model only (got ${model})`);
  }
}

function manifestShape(manifest) {
  return {
    title: manifest.title,
    summary: manifest.summary,
    abstractions: manifest.abstractions,
    passModule: typeof manifest.passModule === 'string' ? manifest.passModule : 'RealCode',
    invariants: manifest.invariants,
    bugs: manifest.bugs,
    findings: manifest.findings,
    scenarios: manifest.scenarios,
    diagram: manifest.diagram,
  };
}

function hiddenVarsOf(manifest) {
  const extra = manifest && manifest.diagram && Array.isArray(manifest.diagram.hiddenVars)
    ? manifest.diagram.hiddenVars
    : manifest && Array.isArray(manifest.hiddenVars)
      ? manifest.hiddenVars
      : [];
  return new Set([...HIDDEN_VARS, ...extra]);
}

// Remembers each code scenario's junit name and expectedStatus so a retry cannot quietly
// rewrite an expectation to make its own model pass.
function checkScenarioLock(manifest) {
  // Keyed by the JUnit test name, not the scenario id, so renaming a scenario cannot slip a
  // changed expectation past the lock.
  const current = {};
  for (const scenario of manifest.scenarios) {
    if (scenario.kind === 'code') {
      current[scenario.junit] = { id: scenario.id, expectedStatus: scenario.expectedStatus };
    }
  }
  if (!fs.existsSync(LOCK)) {
    fs.writeFileSync(LOCK, `${JSON.stringify({ byJunit: current }, null, 2)}\n`, 'utf8');
    return [];
  }
  let locked;
  try {
    locked = JSON.parse(fs.readFileSync(LOCK, 'utf8'));
  } catch {
    fs.writeFileSync(LOCK, `${JSON.stringify({ byJunit: current }, null, 2)}\n`, 'utf8');
    return [];
  }
  const previous = locked && typeof locked.byJunit === 'object' && locked.byJunit !== null ? locked.byJunit : {};
  const problems = [];
  for (const [junit, entry] of Object.entries(previous)) {
    if (!current[junit] || !entry || typeof entry !== 'object') {
      continue;
    }
    if (current[junit].expectedStatus !== entry.expectedStatus) {
      problems.push(
        `the scenario for JUnit test "${junit}" changed its expectedStatus from ${entry.expectedStatus} to ${current[junit].expectedStatus}`,
      );
    }
  }
  return problems;
}

// ---------------------------------------------------------------------------
// JUnit report and the Kotlin tests behind it
// ---------------------------------------------------------------------------

function readJUnitReport() {
  const files = fs.existsSync(JUNIT_DIR)
    ? fs.readdirSync(JUNIT_DIR).filter((file) => file.endsWith('.xml')).map((file) => path.join(JUNIT_DIR, file))
    : [];
  const tests = new Map();
  for (const file of files) {
    let xml = '';
    try {
      xml = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const pattern = /<testcase\b([^>]*?)(\/?)>/g;
    let match;
    while ((match = pattern.exec(xml)) !== null) {
      const attributes = match[1];
      const nameMatch = /name="([^"]*)"/.exec(attributes);
      if (!nameMatch) {
        continue;
      }
      const name = unescapeXml(nameMatch[1]).replace(/\(\)$/, '').trim();
      if (name.length === 0) {
        continue;
      }
      let status = 'passed';
      if (match[2] !== '/') {
        const rest = xml.slice(pattern.lastIndex);
        const end = rest.search(/<\/testcase>/);
        const body = end === -1 ? rest : rest.slice(0, end);
        if (/<failure\b/.test(body) || /<error\b/.test(body)) {
          status = 'failed';
        } else if (/<skipped\b/.test(body)) {
          status = 'skipped';
        }
      }
      const previous = tests.get(name);
      tests.set(name, previous === 'failed' || status === 'failed' ? 'failed' : status);
    }
  }
  return { present: files.length > 0, files, tests };
}

function testSources() {
  if (testSources.cache) {
    return testSources.cache;
  }
  const files = listFiles(path.join(repoRoot, 'src', 'test'), (file) => file.endsWith('.kt'));
  const tests = new Map();
  const helpers = new Map();
  for (const file of files) {
    let text = '';
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const pattern = /fun\s+`([^`]+)`\s*\(/g;
    let match;
    while ((match = pattern.exec(text)) !== null) {
      const name = match[1].trim();
      if (!tests.has(name)) {
        tests.set(name, { file, body: functionBody(text, match.index + match[0].length) });
      }
    }
    // Plain functions are the helpers a test calls, e.g. `patchListAndRead`, which is where a
    // test often asserts its HTTP status.
    const helperPattern = /fun\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
    while ((match = helperPattern.exec(text)) !== null) {
      const name = match[1];
      if (!helpers.has(name)) {
        helpers.set(name, { file, body: functionBody(text, match.index + match[0].length) });
      }
    }
  }
  testSources.cache = { tests, helpers };
  return testSources.cache;
}

// Returns the text between the opening brace of a Kotlin function and its matching brace,
// skipping over string literals so the braces inside JSON bodies do not confuse the count.
function functionBody(text, from) {
  let index = text.indexOf('{', from);
  if (index === -1) {
    return '';
  }
  let depth = 0;
  const start = index;
  while (index < text.length) {
    const character = text[index];
    if (character === '"') {
      if (text.startsWith('"""', index)) {
        const end = text.indexOf('"""', index + 3);
        index = end === -1 ? text.length : end + 3;
        continue;
      }
      index += 1;
      while (index < text.length) {
        if (text[index] === '\\') {
          index += 2;
          continue;
        }
        if (text[index] === '"') {
          index += 1;
          break;
        }
        index += 1;
      }
      continue;
    }
    if (character === '/' && text[index + 1] === '/') {
      const end = text.indexOf('\n', index);
      index = end === -1 ? text.length : end;
      continue;
    }
    if (character === '{') {
      depth += 1;
    } else if (character === '}') {
      depth -= 1;
      if (depth === 0) {
        return text.slice(start, index + 1);
      }
    }
    index += 1;
  }
  return text.slice(start);
}

function expectedStatuses(body) {
  const statuses = new Set();
  for (const [name, code] of Object.entries(HTTP_STATUS_ASSERTIONS)) {
    if (new RegExp(`\\b${name}\\s*\\(\\s*\\)`).test(body)) {
      statuses.add(code);
    }
  }
  for (const match of body.matchAll(/\bisEqualTo\s*\(\s*(\d{3})\s*\)/g)) {
    statuses.add(Number(match[1]));
  }
  for (const match of body.matchAll(/\bstatus\s*\(\s*\)\s*\.\s*is\s*\(\s*(\d{3})\s*\)/g)) {
    statuses.add(Number(match[1]));
  }
  return [...statuses].sort((a, b) => a - b);
}

// A test often asserts its HTTP status inside a helper it calls (e.g. `patchListAndRead` ->
// `isOk()`), so the statuses of a test are those of its body plus the bodies of the helpers it
// reaches.
function statusesFor(body, helpers) {
  const statuses = new Set(expectedStatuses(body));
  const seen = new Set();
  const queue = [body];
  while (queue.length > 0) {
    const text = String(queue.shift());
    for (const call of text.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/g)) {
      const name = call[1];
      if (seen.has(name)) {
        continue;
      }
      seen.add(name);
      const helper = helpers.get(name);
      if (!helper) {
        continue;
      }
      for (const code of expectedStatuses(helper.body)) {
        statuses.add(code);
      }
      queue.push(helper.body);
    }
  }
  return [...statuses].sort((a, b) => a - b);
}

function relevantTestNames(wanted, available) {
  const lower = wanted.toLowerCase();
  const words = lower.split(/[^a-z0-9]+/).filter((word) => word.length > 2);
  return available
    .filter((name) => {
      const candidate = name.toLowerCase();
      if (candidate.includes(lower) || lower.includes(candidate)) {
        return true;
      }
      return words.some((word) => candidate.includes(word));
    })
    .slice(0, 12);
}

// ---------------------------------------------------------------------------
// ITF traces
// ---------------------------------------------------------------------------

function decodeState(raw) {
  const state = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key.startsWith('#meta')) {
      continue;
    }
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

function clearTraces(prefixes) {
  if (!fs.existsSync(TRACES)) {
    return;
  }
  for (const file of fs.readdirSync(TRACES)) {
    if (prefixes.some((prefix) => file.startsWith(prefix)) && file.endsWith('.itf.json')) {
      fs.rmSync(path.join(TRACES, file), { force: true });
    }
  }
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

// `quint test --out-itf=...test_{test}_{seq}.itf.json` names each trace after the fully
// qualified run, e.g. `test_RealCode::Spec::TestRenameList_0.itf.json`.
function readScenarioTraces() {
  const traces = new Map();
  if (!fs.existsSync(TRACES)) {
    return traces;
  }
  for (const file of fs.readdirSync(TRACES)) {
    if (!file.startsWith('test_') || !file.endsWith('.itf.json')) {
      continue;
    }
    const stripped = file.slice('test_'.length).replace(/_\d+\.itf\.json$/, '');
    const name = stripped.slice(stripped.lastIndexOf('::') + 2);
    if (traces.has(name)) {
      continue;
    }
    try {
      const doc = JSON.parse(fs.readFileSync(path.join(TRACES, file), 'utf8'));
      traces.set(name, (doc.states || []).map(decodeState));
    } catch {
      // An unreadable trace just means no diagram for that scenario.
    }
  }
  return traces;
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
  // A `quint run --mbt` trace records `mbt::actionTaken`; a `quint test` trace records none, so
  // its action names have to be inferred from the state.
  const mbt = trace.some((state) => typeof state.actionTaken === 'string');
  const steps = [];
  for (let index = 1; index < trace.length; index += 1) {
    const current = trace[index];
    const raw = current.actionTaken;
    steps.push({
      mbt,
      action: typeof raw === 'string' && raw.length > 0 ? raw : '',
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

// Mermaid sequence text cannot carry `;`, `#`, `{` or `}`. JSON bodies in a request label do,
// so they are stripped here even though they are fine in the markdown Given/When/Then block.
function sequenceText(text) {
  return ascii(text)
    .replace(/[;#"]/g, ' ')
    .replace(/[{}]/g, '')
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

// Keys of a client-indexed map whose value changed between two states, formatted the way the
// diagram names its actors (`1`, `2`, ...).
function changedKeys(previous, current) {
  const changed = [];
  if (!(current instanceof Map)) {
    return changed;
  }
  const before = previous instanceof Map ? previous : new Map();
  for (const [key, value] of current.entries()) {
    if (!before.has(key) || !sameValue(before.get(key), value)) {
      changed.push(key);
    }
  }
  return changed;
}

// Scenario traces carry no `mbt::actionTaken`, so the action name comes from `lastAction` and
// the acting client from the client-indexed variables that changed in that step.
function inferredAction(step) {
  const value = step.current.lastAction;
  if (typeof value === 'string' && value.length > 0) {
    return value;
  }
  if (value instanceof Map) {
    const changed = changedKeys(step.previous.lastAction, value);
    if (changed.length === 1) {
      const name = value.get(changed[0]);
      return typeof name === 'string' ? name : '';
    }
  }
  return '';
}

function inferredActor(step) {
  for (const name of ACTOR_VARS) {
    const value = step.current[name];
    if (!(value instanceof Map)) {
      continue;
    }
    const changed = changedKeys(step.previous[name], value);
    if (changed.length === 1) {
      return formatValue(changed[0]);
    }
  }
  return undefined;
}

function renderSequence(trace, manifest, options = {}) {
  const diagram = manifest.diagram;
  const steps = stepsOf(trace);
  const actorPick = typeof diagram.actorPick === 'string' ? diagram.actorPick : undefined;
  const hidden = hiddenVarsOf(manifest);

  const actionNameOf = (step) => step.action || inferredAction(step);

  // The client is the participant that opens the first request in the trace. Only it is split
  // into one Mermaid participant per client; the controller and the store stay single actors.
  const opener = steps
    .map((step) => diagram.actions[actionNameOf(step)])
    .find((mapped) => mapped && mapped.from !== mapped.to);
  const clientParticipant = opener
    ? opener.from
    : diagram.participants.length > 0
      ? diagram.participants[0].id
      : undefined;

  const actorValues = new Map();
  const stepActors = steps.map((step) => {
    const fromPick = actorPick ? pick(step.picks, actorPick) : undefined;
    const value = fromPick !== undefined ? formatValue(fromPick) : step.mbt ? undefined : inferredActor(step);
    const mapped = diagram.actions[actionNameOf(step)];
    if (value === undefined || !mapped || mapped.from !== clientParticipant) {
      return undefined;
    }
    const seen = actorValues.get(clientParticipant) || [];
    if (!seen.includes(value)) {
      seen.push(value);
    }
    actorValues.set(clientParticipant, seen);
    return value;
  });

  const actorIdFor = (participantId, value) => {
    if (!value || !actorValues.has(participantId) || !actorValues.get(participantId).includes(value)) {
      return participantId;
    }
    return `${participantId}${value}`;
  };

  const declarations = [];
  for (const participant of diagram.participants) {
    const values = actorValues.get(participant.id);
    if (values && values.length > 0) {
      for (const value of values) {
        declarations.push({
          id: `${participant.id}${value}`,
          line: `  participant ${participant.id}${value} as ${sequenceText(`${participant.label} ${value}`)}`,
        });
      }
    } else {
      declarations.push({ id: participant.id, line: `  participant ${participant.id} as ${sequenceText(participant.label)}` });
    }
  }
  const first = declarations.length > 0 ? declarations[0].id : 'Client';
  const last = declarations.length > 0 ? declarations[declarations.length - 1].id : first;

  const showVars = Array.isArray(diagram.showVars)
    ? diagram.showVars.filter((name) => !hidden.has(name))
    : stateVars(steps.length > 0 ? steps[0].current : {}).filter((name) => !hidden.has(name));
  const lines = ['  sequenceDiagram', ...declarations.map((item) => item.line)];

  steps.forEach((step, index) => {
    const name = actionNameOf(step);
    if (step.mbt && step.action === '') {
      // A run trace has intermediate states inside one action; only the last one is a step.
      if (index === steps.length - 1) {
        lines.push(`  Note over ${first},${last}: done`);
      }
      return;
    }
    const mapped = name ? diagram.actions[name] : undefined;
    if (!mapped) {
      if (!name) {
        lines.push(`  Note over ${first}: step ${index + 1}`);
      } else {
        lines.push(`  Note over ${first}: ${truncate(sequenceText(name))}`);
      }
      return;
    }
    const from = actorIdFor(mapped.from, stepActors[index]);
    const others = Object.keys(step.picks)
      .filter((key) => key !== actorPick && pick(step.picks, key) !== undefined)
      .sort()
      .map((key) => `${key}=${formatValue(pick(step.picks, key))}`);
    const base = typeof mapped.request === 'string' && mapped.request.length > 0 ? mapped.request : mapped.label;
    const label = sequenceText(base) + (others.length > 0 ? ` (${others.join(', ')})` : '');
    lines.push(`  ${from}->>${mapped.to}: ${truncate(label)}`);

    // A status that turns into a number is the reply the API sends back to that client.
    const statusNow = step.current.status;
    if (statusNow instanceof Map) {
      const before = step.previous.status instanceof Map ? step.previous.status : new Map();
      for (const key of changedKeys(step.previous.status, statusNow)) {
        const value = statusNow.get(key);
        if (typeof value !== 'number' || value === before.get(key)) {
          continue;
        }
        const client = actorIdFor(clientParticipant, formatValue(key));
        if (client === mapped.to) {
          continue;
        }
        lines.push(`  ${mapped.to}-->>${client}: ${value}`);
      }
    }

    const changed = showVars
      .filter((variable) => step.current[variable] !== undefined || step.previous[variable] !== undefined)
      .filter((variable) => !sameValue(step.previous[variable], step.current[variable]));
    if (changed.length > 0) {
      const text = changed.map((variable) => `${variable}=${formatValue(step.current[variable])}`).join(', ');
      lines.push(`  Note over ${mapped.to}: ${truncate(sequenceText(text))}`);
    }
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
  bugs: [],
  violated: new Set(),
  verifyViolated: false,
  exampleTrace: null,
  passTraces: [],
  bugTraces: [],
  bugsSkipped: false,
  violationTrace: null,
  violationInvariant: null,
  junit: null,
  junitFailure: null,
  scenarioResults: [],
  modelMismatch: [],
  uncoveredTests: [],
  scenarioTraces: new Map(),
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

function rulesTable() {
  const rows = ['| Rule | Means | Result |', '| --- | --- | --- |'];
  for (const entry of report.invariants) {
    const result = report.violated.has(entry.name) ? 'VIOLATED' : 'holds';
    rows.push(`| \`${entry.name}\` | ${String(entry.description).replace(/\|/g, '\\|')} | ${result} |`);
  }
  return rows.join('\n');
}

function bugsTable() {
  const rows = ['| Bug | Rule broken | Caught? |', '| --- | --- | --- |'];
  for (const entry of report.bugs) {
    const caught = report.bugsSkipped ? 'skipped' : entry.caught ? 'yes' : 'no';
    rows.push(`| ${String(entry.title).replace(/\|/g, '\\|')} | \`${entry.invariant}\` | ${caught} |`);
  }
  return rows.join('\n');
}

function scenariosTable() {
  const rows = ['| # | Scenario | Real code | Model |', '| --- | --- | --- | --- |'];
  report.scenarioResults.forEach((entry, index) => {
    const code = entry.kind === 'model' ? 'model only' : entry.junitFailed ? '❌ JUnit failed' : '✅ JUnit';
    const model = entry.testPassed === false ? '❌' : '✅';
    rows.push(`| ${index + 1} | ${String(entry.title).replace(/\|/g, '\\|')} | ${code} | ${model} |`);
  });
  return rows.join('\n');
}

function stageTable() {
  const rows = ['| Step | Result | Detail |', '| --- | --- | --- |'];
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
  if (report.junitFailure) {
    return `❌ A JUnit test failed: ${report.junitFailure.junit}`;
  }
  if (report.violated.size > 0) {
    return `❌ Your code breaks a rule: ${[...report.violated].join(', ')}`;
  }
  if (exitCode === 0) {
    const scenarios = report.scenarioResults.length;
    const held = report.invariants.filter((entry) => !report.violated.has(entry.name)).length;
    const caught = report.bugs.filter((entry) => entry.caught).length;
    return `✅ ${scenarios} scenarios agree with your tests · ${held} rules hold · ${caught} planted bugs caught`;
  }
  if (report.modelMismatch.length > 0) {
    return `⚠️ The model disagrees with your tests: ${report.modelMismatch[0].title}`;
  }
  const attempts = attemptsUsed();
  if (attempts !== null) {
    return `⚠️ Could not build a valid model after ${attempts} attempt${attempts === 1 ? '' : 's'}`;
  }
  return '⚠️ Could not build a valid model';
}

function bddBlock(entry) {
  const lines = [];
  const emit = (items, first, rest) => {
    items.forEach((item, index) => {
      lines.push(`**${index === 0 ? first : rest}** ${item}<br>`);
    });
  };
  emit(entry.given, 'Given', 'And');
  emit(entry.when, 'When', 'And');
  emit(entry.then, 'Then', 'And');
  return lines.join('\n');
}

function scenarioCaption(entry) {
  if (entry.kind === 'model') {
    return `<sub>Model only · model test \`${entry.test}\`</sub>`;
  }
  const status = entry.statusChecked ? `expects ${entry.expectedStatus}` : 'status not checked';
  return `<sub>From JUnit test \`${entry.junit}\` · ${status} · model test \`${entry.test}\`</sub>`;
}

function worthALook(manifest) {
  const items = [];
  const findings = manifest && Array.isArray(manifest.findings) ? manifest.findings : [];
  items.push(...findings);
  for (const entry of report.scenarioResults) {
    if (entry.kind === 'code' && entry.statusChecked === false) {
      items.push(
        `${entry.title}: \`${entry.junit}\` asserts no HTTP status, so the model's status for this scenario was not checked`,
      );
    }
  }
  if (report.uncoveredTests.length > 0) {
    const shown = report.uncoveredTests.slice(0, UNCOVERED_TEST_LIMIT);
    for (const name of shown) {
      items.push(`JUnit test \`${name}\` touches changed code but no scenario describes it`);
    }
    if (report.uncoveredTests.length > shown.length) {
      items.push(`... and ${report.uncoveredTests.length - shown.length} more JUnit tests with no scenario`);
    }
  }
  return items;
}

function writeComment(exitCode) {
  const manifest = report.manifest;
  const title = manifest && typeof manifest.title === 'string' ? manifest.title : 'generated spec';
  const lines = ['<!-- spec-from-pr -->', `## Behaviour check: ${title}`, '', statusLine(exitCode), ''];

  if (manifest && typeof manifest.summary === 'string') {
    lines.push(manifest.summary, '');
  }

  if (report.scenarioResults.length > 0) {
    lines.push('### Scenarios', '', scenariosTable(), '');
  }

  report.scenarioResults.forEach((entry, index) => {
    lines.push(`### ${index + 1}. ${entry.title}`, '', bddBlock(entry), '', scenarioCaption(entry), '');
    const trace = report.scenarioTraces.get(entry.test);
    if (trace && manifest) {
      lines.push(mermaidBlock(renderSequence(trace, manifest, { scenario: true })), '');
    }
  });

  if (report.bugs.length > 0) {
    lines.push('### Bugs the rules catch', '', bugsTable(), '');
    for (const bug of report.bugTraces) {
      lines.push(
        `### Caught: ${bug.title}`,
        '',
        `If ${String(bug.description).replace(/\.$/, '')}, this sequence breaks the rule \`${bug.invariant}\`.`,
        '',
        mermaidBlock(renderSequence(bug.trace, manifest, { violation: bug.invariant })),
        '',
      );
    }
  }

  if (report.invariants.length > 0) {
    lines.push('### Rules the code must follow', '', rulesTable(), '');
  }

  const worth = worthALook(manifest);
  lines.push('### Worth a look', '', ...(worth.length > 0 ? worth.map((item) => `- ${item}`) : ['- Nothing flagged for this change.']), '');

  const abstractions = manifest && Array.isArray(manifest.abstractions) ? manifest.abstractions : [];
  lines.push(
    '### How the model simplifies the code',
    '',
    ...(abstractions.length > 0 ? abstractions.map((item) => `- ${item}`) : ['- No abstractions were recorded.']),
    '',
  );

  lines.push('### Verification steps', '', stageTable(), '');

  if (report.violationTrace !== null && manifest && report.bugTraces.length === 0) {
    lines.push(
      `### Counterexample: ${typeof manifest.passModule === 'string' ? manifest.passModule : 'RealCode'}`,
      '',
      mermaidBlock(renderSequence(report.violationTrace, manifest, { violation: report.violationInvariant || 'invariant' })),
      '',
    );
  }

  let spec = '';
  try {
    spec = fs.readFileSync(SPEC, 'utf8');
  } catch {
    spec = '(no Spec.qnt was written)';
  }
  lines.push(
    '<details><summary>Full Quint spec</summary>',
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
  lines.push(
    `<sub>Generated by Copilot CLI (${model}) from .spec/instructions.md (${source}) for commit ${sha}</sub>`,
  );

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
    bugs: report.bugs,
    scenarios: report.scenarioResults,
    junit: report.junit
      ? {
          directory: relative(JUNIT_DIR),
          files: report.junit.files.length,
          tests: report.junit.tests.size,
        }
      : null,
    junitFailure: report.junitFailure,
    uncoveredTests: report.uncoveredTests,
    traces: {
      pass: report.passTraces.length,
      bugs: report.bugTraces.map((item) => item.module),
      scenarios: [...report.scenarioTraces.keys()],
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
  const problems = [];
  validateManifest(parsed, problems);
  if (problems.length > 0) {
    stage('Manifest', 'fail', `${problems.length} problem(s)`);
    writeFeedback(`manifest.json does not follow the schema:\n${problems.map((item) => `- ${item}`).join('\n')}`);
    return false;
  }
  parsed.passModule = manifestShape(parsed).passModule;
  const locked = checkScenarioLock(parsed);
  if (locked.length > 0) {
    stage('Manifest', 'fail', 'scenario expectations changed since the first attempt');
    writeFeedback(
      `A scenario expectation changed, which is not allowed: do not change scenario expectations.\n${locked
        .map((item) => `- ${item}`)
        .join('\n')}\n\nKeep each scenario's junit name, expectedStatus, given, when and then exactly as they were. Fix the model instead.`,
    );
    return false;
  }
  report.manifest = parsed;
  report.invariants = parsed.invariants;
  report.bugs = parsed.bugs;
  const code = parsed.scenarios.filter((entry) => entry.kind === 'code').length;
  const model = parsed.scenarios.filter((entry) => entry.kind === 'model').length;
  stage(
    'Manifest',
    'pass',
    `${parsed.invariants.length} rules, ${parsed.bugs.length} bugs, ${parsed.scenarios.length} scenarios (${code} code, ${model} model only)`,
  );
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

function matchTests(manifest) {
  const problems = [];
  let ok = true;

  // --- the JUnit report -----------------------------------------------------
  const junit = readJUnitReport();
  report.junit = junit;
  if (!junit.present) {
    stage('Match tests', 'fail', `no JUnit report in ${relative(JUNIT_DIR)}`);
    writeFeedback(
      `No JUnit XML report was found in ${relative(JUNIT_DIR)}. Run \`./gradlew test\` first, or point JUNIT_DIR at the report directory.`,
    );
    return false;
  }
  const available = [...junit.tests.keys()];
  const sources = testSources();

  for (const scenario of manifest.scenarios) {
    const result = {
      id: scenario.id,
      test: scenario.test,
      title: scenario.title,
      kind: scenario.kind,
      given: scenario.given,
      when: scenario.when,
      then: scenario.then,
      junit: scenario.junit,
      expectedStatus: scenario.expectedStatus,
      statusChecked: scenario.kind !== 'code',
      junitFailed: false,
      testPassed: undefined,
    };
    if (scenario.kind === 'code') {
      const status = junit.tests.get(scenario.junit);
      if (status === undefined) {
        ok = false;
        const similar = relevantTestNames(scenario.junit, available);
        problems.push(
          `scenario "${scenario.title}" (${scenario.id}) points at the JUnit test "${scenario.junit}", which is not in the report${
            similar.length > 0 ? `. Tests with a similar name: ${similar.map((name) => `"${name}"`).join(', ')}` : ''
          }`,
        );
      } else if (status === 'skipped') {
        ok = false;
        problems.push(
          `scenario "${scenario.title}" (${scenario.id}) points at the JUnit test "${scenario.junit}", which was skipped; link a test that ran and passed`,
        );
      } else if (status !== 'passed') {
        report.junitFailure = { scenario: scenario.id, junit: scenario.junit };
        result.junitFailed = status === 'failed';
      } else {
        const source = sources.tests.get(scenario.junit);
        if (!source) {
          result.statusChecked = false;
        } else {
          const statuses = statusesFor(source.body, sources.helpers);
          if (statuses.length === 0) {
            result.statusChecked = false;
          } else {
            result.statusChecked = true;
            if (!statuses.includes(scenario.expectedStatus)) {
              ok = false;
              problems.push(
                `scenario "${scenario.title}" (${scenario.id}) expects status ${scenario.expectedStatus}, but "${scenario.junit}" asserts ${statuses.join(' or ')}`,
              );
            }
          }
        }
      }
    }
    report.scenarioResults.push(result);
  }

  // --- the Quint tests ------------------------------------------------------
  fs.mkdirSync(TRACES, { recursive: true });
  clearTraces(['test_']);
  const run = runQuint([
    'test',
    relative(SPEC),
    `--main=${manifest.passModule}`,
    '--backend=typescript',
    '--match=^Test',
    `--out=${relative(QUINT_TEST_REPORT)}`,
    `--out-itf=${relative(path.join(TRACES, 'test_{test}_{seq}.itf.json'))}`,
  ]);
  let passed = [];
  let failed = [];
  try {
    const summary = JSON.parse(fs.readFileSync(QUINT_TEST_REPORT, 'utf8'));
    passed = Array.isArray(summary.passed) ? summary.passed : [];
    failed = Array.isArray(summary.failed) ? summary.failed : [];
  } catch {
    stage('Match tests', 'fail', 'quint test wrote no report');
    writeFeedback(
      `\`quint test\` could not run module ${manifest.passModule}:\n\n${run.output.trim() || '(no output)'}\n\nEvery scenario needs a \`run Test<Name>\` that quint test can find.`,
    );
    return false;
  }

  const ran = (name) => [...passed, ...failed].find((entry) => entry === name || entry.endsWith(`::${name}`));

  for (const result of report.scenarioResults) {
    const name = ran(result.test);
    result.testPassed = name !== undefined && passed.includes(name);
    if (result.testPassed) {
      continue;
    }
    ok = false;
    report.modelMismatch.push({ id: result.id, title: result.title });
    problems.push(
      name === undefined
        ? `scenario "${result.title}" (${result.id}) has no passing Quint test: no run named ${result.test} was found by quint test --main=${manifest.passModule}`
        : `scenario "${result.title}" (${result.id}) has a failing Quint test ${result.test}${run.output && failed.includes(name) ? '' : ''}`,
    );
  }

  report.scenarioTraces = readScenarioTraces();

  if (report.junitFailure) {
    stage('Match tests', 'fail', `JUnit test "${report.junitFailure.junit}" failed`);
  } else if (problems.length > 0) {
    stage('Match tests', 'fail', `${problems.length} problem(s)`);
    writeFeedback(
      `${problems.join('\n')}\n\nA mismatch means the MODEL disagrees with the real code. Fix the model: never change a scenario's expectedStatus, junit name, or Given/When/Then text to make a test pass.`,
    );
  } else {
    const code = report.scenarioResults.filter((entry) => entry.kind === 'code').length;
    stage(
      'Match tests',
      'pass',
      `${code} code scenarios matched to JUnit, ${report.scenarioResults.length - code} model only, ${passed.length} Quint tests passed`,
    );
  }

  // JUnit tests in the touched test files that no scenario covers.
  const referenced = new Set(report.scenarioResults.map((entry) => entry.junit).filter(Boolean));
  const touched = touchedTestFiles();
  for (const name of touched) {
    if (!referenced.has(name)) {
      report.uncoveredTests.push(name);
    }
  }

  return ok || report.junitFailure !== null;
}

function touchedTestFiles() {
  const names = [];
  if (!fs.existsSync(DIFF)) {
    return names;
  }
  const text = fs.readFileSync(DIFF, 'utf8');
  const files = new Set();
  for (const match of text.matchAll(/^diff --git a\/(\S+) b\/(\S+)$/gm)) {
    if (match[2].startsWith('src/test/') && match[2].endsWith('.kt')) {
      files.add(path.resolve(repoRoot, match[2]));
    }
  }
  for (const file of files) {
    let content = '';
    try {
      content = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    for (const match of content.matchAll(/fun\s+`([^`]+)`\s*\(/g)) {
      const name = match[1].trim();
      if (!names.includes(name)) {
        names.push(name);
      }
    }
  }
  return names;
}

function simulateRealCode(manifest) {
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
    stage('Simulate RealCode', 'pass', `${report.passTraces.length} traces, no violation`);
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
      `--n-traces=1`,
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
    stage('Simulate RealCode', 'fail', `${subject} violated`);
    if (violated.length === 0) {
      for (const name of names) {
        report.violated.add(name);
      }
    }
    if (singleTraces.length === 0) {
      console.error('[spec-check] the single-trace rerun found no violation; using the last trace of the full run');
    }
  } else {
    stage('Simulate RealCode', 'fail', firstLine(result.output) || 'quint run failed');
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
    `--n-traces=1`,
    `--max-steps=${MAX_STEPS}`,
    `--seed=0x2`,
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

function verifyRealCode(manifest) {
  if (report.violated.size > 0) {
    stage('Verify RealCode', 'skip', 'skipped: the simulation already violated a rule');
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
  ], { timeoutMs: VERIFY_TIMEOUT_MS });
  if (result.timedOut) {
    stage('Verify RealCode', 'skip', `Apalache did not finish ${VERIFY_STEPS} steps within ${Math.round(VERIFY_TIMEOUT_MS / 60000)} min; simulation still checked every rule`);
    return true;
  }
  if (result.status === 0) {
    stage('Verify RealCode', 'pass', `Apalache found no counterexample within ${VERIFY_STEPS} steps`);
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
    stage('Verify RealCode', 'fail', `Apalache found a counterexample (${firstLine(result.output)})`);
    return true;
  }
  if (looksLikeInfrastructureFailure(result.output)) {
    stage('Verify RealCode', 'skip', `Apalache unavailable: ${firstLine(result.output)}`);
    return true;
  }
  stage('Verify RealCode', 'fail', firstLine(result.output) || 'quint verify failed');
  writeFeedback(`quint verify could not check module ${manifest.passModule}:\n\n${result.output.trim()}`);
  return false;
}

function runBugs(manifest) {
  if (report.violated.size > 0) {
    for (const entry of manifest.bugs) {
      report.bugs = report.bugs.map((bug) => (bug.module === entry.module ? { ...bug, caught: false } : bug));
    }
    report.bugsSkipped = true;
    stage('Bugs', 'skip', 'skipped: RealCode already violated a rule');
    return true;
  }
  const problems = [];
  report.bugs = manifest.bugs.map((entry) => ({ ...entry, caught: false }));
  for (const entry of manifest.bugs) {
    const prefix = `bug_${entry.module}`;
    const result = runQuint([
      'run',
      relative(SPEC),
      `--main=${entry.module}`,
      '--invariants',
      entry.invariant,
      `--max-samples=${BUG_SAMPLES}`,
      `--n-traces=1`,
      `--max-steps=${MAX_STEPS}`,
      `--seed=${SEED}`,
      '--mbt',
      '--backend=typescript',
      `--out-itf=${relative(path.join(TRACES, `${prefix}_{seq}.itf.json`))}`,
    ]);
    const caught = result.status !== 0 && violatedNames(result.output).includes(entry.invariant);
    report.bugs = report.bugs.map((bug) => (bug.module === entry.module ? { ...bug, caught } : bug));
    const traces = readTraces(prefix);
    if (caught) {
      if (traces.length > 0) {
        report.bugTraces.push({
          module: entry.module,
          invariant: entry.invariant,
          title: entry.title,
          description: entry.description,
          trace: traces[0],
        });
      } else {
        console.error(`[spec-check] ${entry.module} wrote no ITF trace`);
      }
    }
    if (!caught) {
      problems.push(
        `Bug ${entry.module} did not violate ${entry.invariant}; strengthen the rule or the bug`,
      );
    }
  }
  if (problems.length > 0) {
    stage('Bugs', 'fail', `${problems.length} bug(s) were not caught`);
    writeFeedback(`${problems.join('\n')}\n\nEach Bug module must make its rule fail.`);
    return false;
  }
  stage('Bugs', 'pass', `${report.bugs.length} bug(s) caught`);
  return true;
}

function buildDiagrams(manifest) {
  try {
    if (manifest && report.exampleTrace !== null) {
      renderSequence(report.exampleTrace, manifest);
    }
    for (const trace of report.scenarioTraces.values()) {
      renderSequence(trace, manifest, { scenario: true });
    }
    stage(
      'Diagrams',
      'pass',
      `${report.scenarioTraces.size} scenario diagram(s), ${report.bugTraces.length} bug counterexample(s)`,
    );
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

  const matched = matchTests(manifest);
  // A failing JUnit test is a real failure; a model that disagrees with the tests is not worth
  // simulating, verifying or checking the bugs of, so both stop here before Apalache runs.
  if (report.junitFailure) {
    return 1;
  }
  if (!matched) {
    return 2;
  }

  const simulated = simulateRealCode(manifest);
  if (!simulated && report.violated.size === 0) {
    return 2;
  }
  const verified = verifyRealCode(manifest);
  const bugsOk = runBugs(manifest);
  buildDiagrams(manifest);

  if (report.violated.size > 0 || report.verifyViolated) {
    return 1;
  }
  if (!simulated || !verified || !bugsOk) {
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
