// Generates Mermaid diagrams for specs/quint/TodoList.qnt from real Quint traces.
// Run from the repo root with: node scripts/quint-diagrams.mjs
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const specPath = 'specs/quint/TodoList.qnt';
const outputPath = path.join(repoRoot, 'docs', 'diagrams', 'todo-list.md');

const INVARIANTS = ['StoredNamesValid', 'NoListLost', 'ValidationMatchesContract', 'ResponseNameIsTrimmed'];
const UNIQUE_SEED = '0x1';
const SINGLE_SEED = '0x2';
const COLLISION_SEED = '0x1';

function runQuint(tempDir, name, args) {
  const command = (process.env.QUINT || 'npx --yes @informalsystems/quint@0.35.0').split(/\s+/).filter(Boolean);
  const outItf = path.join(tempDir, `${name}_{seq}.itf.json`);
  const full = [...command.slice(1), 'run', specPath, ...args, `--out-itf=${outItf}`];
  const result = spawnSync(command[0], full, { cwd: repoRoot, encoding: 'utf8' });
  if (result.error) {
    throw new Error(`could not run ${command[0]}: ${result.error.message}`);
  }
  return { status: result.status, output: `${result.stdout || ''}${result.stderr || ''}` };
}

function readTraces(tempDir, prefix) {
  const files = fs
    .readdirSync(tempDir)
    .filter((file) => file.startsWith(`${prefix}_`) && file.endsWith('.itf.json'))
    .sort((a, b) => traceIndex(a) - traceIndex(b));
  return files.map((file) => {
    const doc = JSON.parse(fs.readFileSync(path.join(tempDir, file), 'utf8'));
    return doc.states.map(decodeState);
  });
}

function traceIndex(file) {
  const match = /(\d+)\.itf\.json$/.exec(file);
  return match ? Number(match[1]) : 0;
}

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

function pick(nondetPicks, key) {
  const choice = nondetPicks ? nondetPicks[key] : undefined;
  if (!choice || choice.tag !== 'Some') {
    return undefined;
  }
  return choice.value;
}

function isValidName(name) {
  return name.present && name.trimmedLen > 0 && name.rawLen <= 100;
}

function rejectionReason(name) {
  if (name.present === false) {
    return 'name missing';
  }
  if (name.trimmedLen === 0) {
    return 'blank name';
  }
  return 'raw length over 100';
}

function steps(trace) {
  const result = [];
  for (let index = 1; index < trace.length; index += 1) {
    const previous = trace[index - 1];
    const current = trace[index];
    const action = current.actionTaken;
    if (action === 'receive') {
      const client = pick(current.nondetPicks, 'c');
      const name = pick(current.nondetPicks, 'name');
      if (typeof client !== 'number' || !name) {
        throw new Error(`trace step ${index}: receive is missing its non-deterministic picks`);
      }
      const kind = isValidName(name) ? 'receive-valid' : 'receive-invalid';
      result.push({ kind, client, name, reason: rejectionReason(name) });
    } else if (action === 'save') {
      const client = pick(current.nondetPicks, 'c');
      const id = pick(current.nondetPicks, 'id');
      const pending = previous.pending instanceof Map ? previous.pending.get(client) : undefined;
      if (typeof client !== 'number' || typeof id !== 'number' || !pending) {
        throw new Error(`trace step ${index}: save is missing its non-deterministic picks`);
      }
      result.push({
        kind: 'save',
        client,
        id,
        nameLength: pending.trimmedLen,
        overwrite: previous.lists instanceof Map && previous.lists.has(id),
      });
    } else if (action === '') {
      result.push({ kind: 'stutter' });
    } else {
      throw new Error(`trace step ${index}: unexpected mbt::actionTaken ${JSON.stringify(action)}`);
    }
  }
  return result;
}

function nameLabel(name) {
  if (!name.present) {
    return 'name missing';
  }
  return `raw length ${name.rawLen}, trimmed length ${name.trimmedLen}`;
}

function clientsOf(trace, parsed) {
  const ids = new Set();
  for (const state of trace) {
    if (state.pc instanceof Map) {
      for (const id of state.pc.keys()) {
        ids.add(id);
      }
    }
  }
  for (const step of parsed) {
    if (typeof step.client === 'number') {
      ids.add(step.client);
    }
  }
  return [...ids].sort((a, b) => a - b);
}

function flowchart(traces) {
  const counts = { valid: 0, missing: 0, blank: 0, overlong: 0, saveNew: 0, budget: 0 };
  for (const trace of traces) {
    for (const step of steps(trace)) {
      if (step.kind === 'receive-valid') {
        counts.valid += 1;
      } else if (step.kind === 'receive-invalid') {
        if (step.reason === 'name missing') {
          counts.missing += 1;
        } else if (step.reason === 'blank name') {
          counts.blank += 1;
        } else {
          counts.overlong += 1;
        }
      } else if (step.kind === 'save') {
        if (step.overwrite) {
          throw new Error('the Unique run overwrote a stored id, so the fresh-id assumption is broken');
        }
        counts.saveNew += 1;
      } else {
        counts.budget += 1;
      }
    }
  }

  const lines = [
    '  flowchart LR',
    '    Idle["Client idle"]',
    '    Validated["Request validated"]',
    '    Created["201 Created"]',
    '    Rejected["400 Bad Request"]',
    '    Done["All requests handled"]',
  ];
  if (counts.valid > 0) {
    lines.push(`    Idle -->|"receive: valid name (n=${counts.valid})"| Validated`);
  }
  if (counts.missing > 0) {
    lines.push(`    Idle -->|"receive: name missing (n=${counts.missing})"| Rejected`);
  }
  if (counts.blank > 0) {
    lines.push(`    Idle -->|"receive: blank name (n=${counts.blank})"| Rejected`);
  }
  if (counts.overlong > 0) {
    lines.push(`    Idle -->|"receive: raw length over 100 (n=${counts.overlong})"| Rejected`);
  }
  if (counts.saveNew > 0) {
    lines.push(`    Validated -->|"save: new id (n=${counts.saveNew})"| Created`);
    lines.push('    Created --> Idle');
  }
  if (counts.missing + counts.blank + counts.overlong > 0) {
    lines.push('    Rejected --> Idle');
  }
  if (counts.budget > 0) {
    lines.push(`    Idle -->|"request budget spent (n=${counts.budget})"| Done`);
  }
  return lines.join('\n');
}

function sequence(trace, options) {
  const parsed = steps(trace);
  const clients = clientsOf(trace, parsed);
  const last = trace[trace.length - 1];
  const lines = [];
  for (const id of clients) {
    lines.push(`  participant C${id} as Client ${id}`);
  }
  lines.push('  participant API as TodoListController');
  lines.push('  participant Store as TodoListRepository');
  for (const step of parsed) {
    if (step.kind === 'receive-invalid') {
      lines.push(`  C${step.client}->>API: POST /api/lists (${nameLabel(step.name)})`);
      lines.push(`  API-->>C${step.client}: 400 Bad Request (${step.reason})`);
    } else if (step.kind === 'receive-valid') {
      lines.push(`  C${step.client}->>API: POST /api/lists (${nameLabel(step.name)})`);
      lines.push('  Note over API: validated');
    } else if (step.kind === 'save') {
      lines.push(`  API->>Store: put(id=${step.id}, nameLength=${step.nameLength})`);
      if (options.markOverwrites && step.overwrite) {
        lines.push(`  Note over Store: id ${step.id} already stored, previous list overwritten`);
      }
      lines.push(`  API-->>C${step.client}: 201 Created`);
    }
  }
  if (parsed.length > 0 && parsed[parsed.length - 1].kind === 'stutter') {
    lines.push(`  Note over C${clients[0]},Store: all requests handled`);
  }
  if (options.violation) {
    lines.push(`  Note over Store: VIOLATION NoListLost: created=${last.created}, stored=${last.lists.size}`);
  }
  return lines.join('\n');
}

function main() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quint-diagrams-'));
  try {
    const invariants = ['--invariants', ...INVARIANTS];
    const common = ['--max-steps=12', '--backend=typescript', '--mbt'];

    const uniqueAll = runQuint(tempDir, 'unique', [
      '--main=Unique',
      ...invariants,
      '--max-samples=200',
      '--n-traces=200',
      `--seed=${UNIQUE_SEED}`,
      ...common,
    ]);
    if (uniqueAll.status !== 0) {
      throw new Error(`the Unique run reported a violation, so the diagrams were not generated:\n${uniqueAll.output}`);
    }
    const uniqueTraces = readTraces(tempDir, 'unique');
    if (uniqueTraces.length === 0) {
      throw new Error('the Unique run wrote no ITF traces');
    }

    const uniqueOne = runQuint(tempDir, 'single', [
      '--main=Unique',
      ...invariants,
      '--max-samples=1',
      '--n-traces=1',
      `--seed=${SINGLE_SEED}`,
      ...common,
    ]);
    if (uniqueOne.status !== 0) {
      throw new Error(`the single-trace Unique run reported a violation:\n${uniqueOne.output}`);
    }
    const exampleTrace = readTraces(tempDir, 'single')[0];
    if (!exampleTrace) {
      throw new Error('the single-trace Unique run wrote no ITF trace');
    }

    const collision = runQuint(tempDir, 'collision', [
      '--main=Collision',
      ...invariants,
      '--max-samples=3000',
      '--n-traces=1',
      `--seed=${COLLISION_SEED}`,
      ...common,
    ]);
    if (collision.status === 0 || !/NoListLost/.test(collision.output)) {
      throw new Error(
        `expected Quint to report a NoListLost violation for Collision, but it exited ${collision.status}:\n${collision.output}`,
      );
    }
    const collisionTrace = readTraces(tempDir, 'collision')[0];
    if (!collisionTrace) {
      throw new Error('the Collision run wrote no ITF trace');
    }

    const markdown = [
      '# Todo list: diagrams generated from the Quint spec',
      '',
      'Generated by `node scripts/quint-diagrams.mjs` from `specs/quint/TodoList.qnt`. Do not edit by hand.',
      '',
      '## Request flow',
      '',
      `Every transition the model took across ${uniqueTraces.length} traces of module \`Unique\` (seed ${UNIQUE_SEED}, at most 12 steps per trace), with how often each was taken.`,
      '',
      '```mermaid',
      flowchart(uniqueTraces),
      '```',
      '',
      '## Example run',
      '',
      `One trace of module \`Unique\` (seed ${SINGLE_SEED}, 1 trace, at most 12 steps) as a request sequence between two clients, the controller and the repository.`,
      '',
      '```mermaid',
      'sequenceDiagram',
      sequence(exampleTrace, { markOverwrites: false, violation: false }),
      '```',
      '',
      '## Counterexample: lost list (Collision)',
      '',
      `The \`NoListLost\` counterexample found by module \`Collision\` (seed ${COLLISION_SEED}, 1 trace out of 3000 samples, at most 12 steps): a save reuses an id that is already stored, so \`created\` outgrows the stored lists.`,
      '',
      '```mermaid',
      'sequenceDiagram',
      sequence(collisionTrace, { markOverwrites: true, violation: true }),
      '```',
      '',
    ].join('\n');

    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    fs.writeFileSync(outputPath, markdown, 'utf8');
    console.log(path.relative(repoRoot, outputPath));
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
