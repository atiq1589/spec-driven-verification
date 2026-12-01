# Generate a Quint spec for the code in this change

You are given a code change. Model its behaviour as a Quint state machine, then prove
properties on it and show that realistic bugs break those properties.

## Task

1. Read `$SPEC_WORK/diff.patch` — the prompt gives you its real path; `$SPEC_WORK` is the work
   directory, `.spec-out` at the repo root by default. It is a unified diff of the files this
   change touches.
2. Read every file the diff touches, plus the files they call (service, repository, DTOs,
   validation annotations, tests). Read them from the working tree, not from the diff.
3. Write exactly two files:
   - `$SPEC_WORK/Spec.qnt`
   - `$SPEC_WORK/manifest.json`
4. Do not edit any other file. Do not run `git` commands that change state.

Model **only** behaviour reachable through the changed code. Ignore everything else in the
repository.

## File layout

`Spec.qnt` holds every module; each module is a separate Quint module in one file.

- **`Spec`** — the model itself: `const`s for bounds and defect switches, `var`s, `init`,
  `step`, one `val` per invariant.
- **`Pass`** — `module Pass { import Spec(<the real values>).* }`: every defect switch off.
  It must satisfy **every** invariant.
- **`Defect<Name>`** — one module per entry in `mustFail`, e.g. `DefectIdReuse`. Each turns on
  exactly ONE defect switch and must violate the invariant named for it in the manifest.

## Modelling rules

- Web requests arrive concurrently: model at least 2 clients, each with its own position in
  the request (`pc: int -> str`), so two requests can interleave.
- Split one request into several actions at every I/O or shared-state boundary: validation is
  one action, each repository/database call is another. Never fold a check and an act into one
  action unless the code really does them atomically (a single SQL statement, one
  `ConcurrentHashMap.put`, ...).
- Model validation faithfully, including its ORDER. If the code checks the length of the raw
  value and trims afterwards, a raw value of 101 rejected even when it trims to 99 — the model
  must show that.
- Abstract strings by the properties that matter: present or not, raw length, trimmed length.
  Use small boundary sets around the real limits, e.g. `Set(0, 1, 2, 99, 100, 101, 102)` around
  a limit of 100. Never model real strings.
- Keep bounds small: at most 4 requests in total, at most 8 ids in the id pool, at most 2-3
  clients.
- Give `step` a stutter branch, so a finished run stops quietly instead of deadlocking.

## Properties to derive

Look for each of these where it applies, and write each as a `val` in `Spec`:

1. the response matches the validation rules (status 201 exactly when the input is acceptable);
2. every success response corresponds to persisted state — no lost writes;
3. stored data satisfies its constraints (not blank, length within the limit, ...);
4. returned data equals the stored, normalised data (a trimmed name is stored and returned
   trimmed);
5. counters and sizes stay consistent with each other and with the stored data.

Every invariant must hold in **every** state of every trace, including the states in the middle
of a request. A counter like `accepted + rejected == requests` is false while a request is
validated but not yet saved; write `accepted + rejected <= requests` instead, or count finished
requests only. Do not write invariants that are trivially true or that only restate the
initial state.

## Must-fail defects

At least one, preferably one per invariant. Each is a constant switch (`const ReuseIds: bool`)
that turns one realistic mistake on:

- skipping a validation step;
- checking a value after it was used instead of before;
- reusing an id, so a save overwrites an existing row;
- a read-modify-write that is not atomic, so two clients lose one of the writes.

Each defect module must make its invariant fail within a few steps. This proves the invariants
can actually catch a bug. If a defect does not fail, the invariant is too weak — strengthen the
invariant, not the defect.

## Findings

Behaviour that is legal but likely unintended (e.g. "the length limit is checked on the raw name,
so `"  " + 101 chars` is rejected even though it trims to 99"). One line each, in the manifest.

## manifest.json

```json
{
  "title": "Create todo list (POST /api/lists)",
  "summary": "2-4 sentences: what behaviour is modelled and how",
  "abstractions": ["one line per simplification, e.g. names are modelled by raw and trimmed length"],
  "passModule": "Pass",
  "invariants": [{ "name": "NoListLost", "description": "every 201 has its own stored list" }],
  "mustFail": [{ "module": "DefectIdReuse", "invariant": "NoListLost", "description": "ids can repeat, so a save overwrites" }],
  "findings": ["optional: behaviour that looks surprising"],
  "diagram": {
    "participants": [
      { "id": "Client", "label": "Client" },
      { "id": "API", "label": "TodoListController" },
      { "id": "Store", "label": "TodoListRepository" }
    ],
    "actorPick": "c",
    "actions": {
      "receive": { "from": "Client", "to": "API", "label": "POST /api/lists" },
      "save": { "from": "API", "to": "Store", "label": "put" }
    },
    "showVars": ["lists", "created"]
  }
}
```

The checker validates this strictly:

- at least 2 invariants and at least 1 `mustFail` entry;
- every `mustFail.invariant` is the name of an invariant in `invariants`;
- every name (`passModule`, invariant names, defect modules, participant and action keys)
  matches `^[A-Za-z][A-Za-z0-9_]*$`;
- `diagram.actions[*].from` and `.to` are participant ids.

The `diagram` block names real code: participants are the classes/actors involved, `actions`
maps each action name in the spec to one arrow, `label` is what the code does (`POST
/api/lists`, `put`, `get`). `actorPick` names the non-deterministic pick that identifies the
client (usually `c`), so the diagram expands it into one actor per client. `showVars` lists the
variables worth showing after each action; omit it to show all of them.

## Example shape

This model is deliberately generic. Adapt the names, the state and the actions to the code in
the diff; do not copy it blindly.

```quint
module Spec {

  const Clients: Set[int]
  const IdPool: Set[int]
  const MaxRequests: int
  const SkipValidation: bool
  const ReuseIds: bool

  type Name = { present: bool, rawLen: int, trimmedLen: int }

  var lists: int -> int
  var created: int
  var rejected: int
  var pc: int -> str
  var pending: int -> Name
  var requests: int

  pure val Lens = Set(0, 1, 2, 99, 100, 101, 102)

  pure val Names: Set[Name] =
    Lens.fold(Set({ present: false, rawLen: 0, trimmedLen: 0 }), (acc, raw) =>
      acc.union(
        Lens
          .filter(t => t <= raw)
          .map(t => { present: true, rawLen: raw, trimmedLen: t })
      )
    )

  pure def isValid(n: Name): bool =
    n.present and n.trimmedLen > 0 and n.rawLen <= 100

  pure def accepts(n: Name): bool =
    SkipValidation or isValid(n)

  action init = all {
    lists' = Map(),
    created' = 0,
    rejected' = 0,
    pc' = Clients.mapBy(c => "idle"),
    pending' = Clients.mapBy(c => { present: false, rawLen: 0, trimmedLen: 0 }),
    requests' = 0,
  }

  action receive(c) =
    nondet name = Names.oneOf()
    all {
      pc.get(c) == "idle",
      requests < MaxRequests,
      requests' = requests + 1,
      if (accepts(name)) all {
        pc' = pc.set(c, "validated"),
        pending' = pending.set(c, name),
        lists' = lists,
        created' = created,
        rejected' = rejected,
      } else all {
        pc' = pc,
        pending' = pending,
        lists' = lists,
        created' = created,
        rejected' = rejected + 1,
      },
    }

  action save(c) =
    nondet id = IdPool.filter(i => ReuseIds or not(lists.keys().contains(i))).oneOf()
    all {
      pc.get(c) == "validated",
      lists' = lists.put(id, pending.get(c).trimmedLen),
      created' = created + 1,
      rejected' = rejected,
      pc' = pc.set(c, "idle"),
      pending' = pending,
      requests' = requests,
    }

  action step = any {
    nondet c = Clients.oneOf()
    any {
      receive(c),
      save(c),
    },
    all {
      requests == MaxRequests,
      Clients.forall(c => pc.get(c) == "idle"),
      lists' = lists,
      created' = created,
      rejected' = rejected,
      pc' = pc,
      pending' = pending,
      requests' = requests,
    },
  }

  val NoListLost =
    lists.keys().size() == created

  val StoredNamesValid =
    lists.keys().forall(k => lists.get(k) >= 1 and lists.get(k) <= 100)

  val CountersConsistent =
    all {
      created + rejected <= requests,
      requests - created - rejected <= Clients.size(),
    }
}

module Pass {
  import Spec(
    Clients = Set(1, 2),
    IdPool = Set(1, 2, 3, 4, 5, 6, 7, 8),
    MaxRequests = 4,
    SkipValidation = false,
    ReuseIds = false,
  ).*
}

module DefectIdReuse {
  import Spec(
    Clients = Set(1, 2),
    IdPool = Set(1, 2, 3, 4, 5, 6, 7, 8),
    MaxRequests = 4,
    SkipValidation = false,
    ReuseIds = true,
  ).*
}
```

## Quint 0.35 syntax rules

Copy these rules exactly; each one comes from a real failure.

- no `require(...)`; guards are boolean entries in `all { ... }`.
- every action assigns every variable (`x' = x`).
- `if` in actions uses expression branches: `if (c) all { a' = .., b' = .. } else all { ... }`.
  Brace blocks are a parse error.
- `nondet x = S.oneOf()` must be followed by an expression, e.g. `nondet x = S.oneOf() all { ... }`.
  `oneOf` on an empty set disables the action.
- maps: `Map()`, `m.put(k, v)`, `m.get(k)`, `m.keys()`, `m.set(k, v)` (existing key only),
  `S.mapBy(x => v)`.
- lists: `[]`, `l.append(x)`, `l.indices()`, `l[i]`; never call `filter` on a List; count with
  `l.indices().filter(i => ...).size()`.
- sets: `filter`, `map`, `forall`, `exists`, `size()`, `contains`, `union`. There is no
  `flatMap`; build products with `fold`.
- instance: `module Pass { import Spec(N = 2, Flag = false).* }`.

## Self-check before you finish

Run these and fix what they report:

```bash
npx --yes @informalsystems/quint@0.35.0 typecheck $SPEC_WORK/Spec.qnt
npx --yes @informalsystems/quint@0.35.0 run $SPEC_WORK/Spec.qnt --main=Pass \
  --invariants <every invariant name> --max-samples=2000 --n-traces=200 \
  --max-steps=15 --seed=0x1 --mbt --backend=typescript
npx --yes @informalsystems/quint@0.35.0 run $SPEC_WORK/Spec.qnt --main=Defect<Name> \
  --invariants <the invariant it must break> --max-samples=3000 --n-traces=1 \
  --max-steps=15 --seed=0x1 --mbt --backend=typescript
```

`Pass` must print `[ok] No violation found`, and every defect module must print
`[violation] Found an issue` naming its invariant. If a command needs `--backend=typescript`
because the Rust backend cannot be downloaded, pass it.

## Important

If `Pass` violates an invariant and you believe the CODE is wrong rather than your model, do NOT
weaken the invariant and do NOT hide the failure. Leave it failing and describe it in
`findings`.
