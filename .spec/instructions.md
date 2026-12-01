# Generate a Quint spec for the code in this change

You are given a code change and the tests that exercise it. Model the changed behaviour as a
Quint state machine, write 4–6 BDD scenarios, and tie each one to a real JUnit test that passes.
A checker replays your scenarios and your rules against that report, so the tests are the source
of truth and your model must agree with them.

## Task

Read these, in this order:

1. `$SPEC_WORK/diff.patch` — a unified diff of the files this change touches. `$SPEC_WORK` is the
   work directory (`.spec-out` at the repo root by default); the prompt gives you its real path.
2. Every changed source file, read from the working tree, plus what it calls: service,
   repository, DTOs, validation annotations, exception handlers.
3. The test files under `src/test` that cover those files. Read the test bodies, not just the
   names — they tell you the exact request, the exact JSON, and the status the code really
   returns.
4. The JUnit report in `$JUNIT_DIR` (`build/test-results/test` by default): one XML file per test
   class, `<testcase name="...">` per test, `<failure>`/`<error>` for a failed one. Test names
   there have any trailing `()` stripped and match the backtick name in the Kotlin source, e.g.
   `renames a list and leaves the other fields alone`.
5. `$SPEC_WORK/pr-description.md` if it exists — the author's intent. Use it as a hint about what
   to model; the code and its tests decide what is true.

Write exactly two files and nothing else:

- `$SPEC_WORK/Spec.qnt`
- `$SPEC_WORK/manifest.json`

Do not edit any other file. Do not run `git` commands that change state. Model **only** behaviour
reachable through the changed code; ignore the rest of the repository.

## `Spec.qnt` layout

One `quint` file holding every module, in this order:

- **`module Spec`** — the model: `const`s for bounds and bug switches, `var`s, one `action` per
  step, `init`, `step`, one `val` per invariant, and one `run Test<Name>` per scenario.
- **`module RealCode { import Spec(<the real values>).* }`** — every bug switch off. It must
  satisfy **every** invariant.
- **`module Bug<Name> { import Spec(...).* }`** — one module per entry in `bugs`, e.g.
  `BugIdReuse`. Each turns on exactly ONE switch and must violate the invariant named for it in
  the manifest. Carry the module name in both places.

## State the model must carry

- **`lastAction: str`**, set by EVERY action — including the stutter branch — to that action's
  name. `quint test` traces have no `mbt::actionTaken`, so this variable is how the checker knows
  which action a step was. Without it every scenario diagram degrades to "step 1, step 2".
- **`status: int -> int`** — the HTTP status per client, `0` meaning "no response yet". Set it to
  the real status (200, 201, 400, 404, 409, ...) when the request finishes. A number per client is
  what lets the checker draw the reply arrow back to the right client.
- At least 2 clients, each with its own position in the request (`pc: int -> str`), so two
  requests can interleave. `step` picks a client non-deterministically, e.g.
  `nondet c = Clients.oneOf()`.
- Split one request into several actions at every I/O or shared-state boundary: validation is one
  action, each repository/database call is another. Never fold a check and an act into one action
  unless the code really does them atomically (a single SQL statement, one
  `ConcurrentHashMap.put`, ...).
- Model validation faithfully, including its ORDER. If the code checks the raw length and trims
  afterwards, a raw 101 is rejected even when it trims to 99 — the model must show that. Use a
  sentinel such as `-1` for "field not supplied".
- Abstract strings by the properties that matter: present or not, raw length, trimmed length. Use
  small boundary sets around the real limits, e.g. `Set(0, 3, 100, 101)` around a limit of 100.
  Never model real strings.
- Keep bounds small: at most 4 requests in total, at most 8 ids in the id pool, 2–3 clients.
- Give `step` a stutter branch, so a finished run stops quietly instead of deadlocking.

Every invariant must hold in **every** state of every trace, including mid-request states. A
counter like `accepted + rejected == requests` is false while a request is validated but not yet
saved; write `accepted + rejected <= requests` instead, or count finished requests only. Do not
write invariants that are trivially true or that only restate the initial state.

Look for each of these where it applies, and write each as a `val` in `Spec`:

1. the response matches the validation rules (201 exactly when the create is acceptable);
2. a success response means the write is persisted — no lost write, no overwritten row;
3. stored data satisfies its constraints (not blank, length within the limit, ...);
4. the returned data equals the stored, normalised data (a trimmed name is stored and returned
   trimmed) — an `assertedName: int -> int` map of what each update claimed to have written makes
   a lost update detectable;
5. counters and sizes stay consistent with each other and with the stored data.

## Scenarios

Write 4–6 of them. Together they must cover the happy path, the main variations, and 1–2 edge
cases, and each must exercise something the others do not.

- **At least 3 are `kind: "code"`.** Each names, in `junit`, an EXISTING JUnit test from the
  report that **passed**, copied exactly (the backtick name from the test source, as it appears in
  the report). Each also sets `expectedStatus` to a status that test asserts — `isCreated()`,
  `isOk()`, `isBadRequest()`, `isNotFound()`, `isConflict()`, `isUnprocessableEntity()`,
  `isNoContent()`, `isEqualTo(400)`, `status().is(400)`.
- **At most 2 are `kind: "model"`**, for behaviour JUnit cannot test reliably — mainly
  concurrency, e.g. two clients updating the same list at once. A model-only scenario carries
  **no** `junit` and **no** `expectedStatus`.
- **Given/When/Then is written in API terms**: method, path, JSON body, status, response fields.
  No UI language ("the user clicks"). For example:
  - `given`: `a list named "Groceries"`
  - `when`: `PATCH /api/lists/{id} is called with {"name": "  Errands  "}`
  - `then`: `the response is 200 with name "Errands"`, `checked is still false`
- Each scenario has a `run Test<Name>` in `module Spec`, and the scenario's `test` field is that
  run's name. The run drives the same steps in the same order and ends with `.expect(...)` on the
  status and on the key state the `then` lines claim.
- Every scenario's `when` must differ from every other's: the checker rejects two scenarios with
  identical `when` text.

## Never bend an expectation to make a test pass

This is the rule that matters most.

- Never change a scenario's `junit`, `expectedStatus`, `given`, `when` or `then` to make a run
  pass. If the model disagrees with the test, **fix the model**. The checker remembers the first
  attempt's `junit` and `expectedStatus` per scenario and rejects a later attempt that changed
  them.
- Never weaken an invariant so `RealCode` stops violating it.
- If you believe the CODE is wrong rather than your model — the test passes but the behaviour is
  broken, or a rule holds only because of an accident — leave it as it is and say so in
  `findings`. Do not hide it.

## Bugs

At least one, preferably one per invariant, so every rule is shown to catch something. Each is a
`const` switch (`const ReuseIds: bool`) that turns one realistic mistake on in the model — not an
absurd one:

- skipping a validation step;
- checking a value after it was used instead of before;
- reusing an id, so a save overwrites an existing row;
- a read-modify-write that is not atomic, so two clients lose one of the writes (a separate read
  action and write action, guarded by `not(AtomicUpdate)`).

Each bug module must make its invariant fail within a few steps. If a bug is not caught, the
invariant is too weak — strengthen the invariant, not the bug. Each gets a short plain `title`
such as `non-atomic update loses a change`, and one sentence of `description`.

## `manifest.json`

```json
{
  "title": "Update a todo list (PATCH /api/lists/{id})",
  "summary": "2-4 sentences: what behaviour is modelled and how",
  "abstractions": ["one line per simplification, e.g. names are modelled by trimmed length"],
  "passModule": "RealCode",
  "invariants": [
    { "name": "StoredNamesValid", "description": "every persisted name is 1-100 chars" },
    { "name": "EveryCreatePersisted", "description": "each create adds its own list" }
  ],
  "bugs": [
    { "module": "BugIdReuse", "invariant": "EveryCreatePersisted", "title": "create overwrites a list", "description": "a create reuses a stored id" }
  ],
  "findings": ["optional: behaviour that looks surprising but is legal"],
  "scenarios": [
    {
      "id": "RenameList",
      "test": "TestRenameList",
      "title": "Rename a list",
      "given": ["a list named \"Groceries\""],
      "when": ["PATCH /api/lists/{id} is called with {\"name\": \"Errands\"}"],
      "then": ["the response is 200", "the stored name is \"Errands\""],
      "junit": "renames a list and leaves the other fields alone",
      "expectedStatus": 200,
      "kind": "code"
    }
  ],
  "diagram": {
    "participants": [
      { "id": "Client", "label": "HTTP client" },
      { "id": "API", "label": "TodoListController/TodoListService" },
      { "id": "Store", "label": "TodoListRepository" }
    ],
    "actorPick": "c",
    "actions": {
      "receiveUpdate": { "from": "Client", "to": "API", "label": "PATCH request", "request": "PATCH /api/lists/{id}" },
      "validate": { "from": "API", "to": "API", "label": "validate the supplied fields" },
      "updateList": { "from": "API", "to": "Store", "label": "computeIfPresent update" }
    },
    "showVars": ["lists", "status"],
    "hiddenVars": ["pc", "lastAction", "outcome", "requests", "target", "inputName", "snapshot"]
  }
}
```

This skeleton is shortened to one scenario and one bug: write 4–6 scenarios and one bug per
invariant. The checker validates it strictly, so match it exactly:

- `title`, `summary` — non-empty strings. `abstractions` — an array of strings (may be empty).
  `findings` — optional, an array of strings.
- `passModule` — optional, defaults to `RealCode`.
- `invariants` — **at least 2**, each `{ "name", "description" }`, names unique.
- `bugs` — **at least 1**, each `{ "module", "invariant", "title", "description" }`. Every
  `bugs[*].invariant` must be one of the names in `invariants`. There is no `mustFail` field any
  more; listing one is an error.
- `scenarios` — **4 to 6** entries. `id` unique; `test` is a run name starting with `Test`;
  `title` non-empty; `given`, `when`, `then` are non-empty arrays of non-empty strings; `kind` is
  `"code"` (with `junit` and an integer `expectedStatus`) or `"model"` (with neither); `when`
  differs between scenarios. At least 3 `code`, at most 2 `model`.
- Every name (`passModule`, invariant names, bug modules, scenario ids and test names, participant
  ids, action keys, `actorPick`) matches `^[A-Za-z][A-Za-z0-9_]*$`.
- `diagram.participants` — non-empty, each `{ "id", "label" }`, ids unique. `diagram.actions` —
  non-empty object keyed by action name, each `{ "from", "to", "label" }` where `from` and `to`
  are participant ids, plus an optional `request` such as `"PATCH /api/lists/{id}"` that the
  diagram uses instead of `label` on the arrow.
- `diagram.showVars` — non-empty array of state variables worth showing after each step, or omit
  it to show all of them.
- `diagram.hiddenVars` — always include `pc` and `lastAction` (and any other variable that only
  drives the model, e.g. `outcome`, `request`/`snapshot` bookkeeping). Hidden variables never
  appear in a diagram note.

The diagram block names real code: participants are the classes/actors involved, `actions` maps
every action name in the spec to one arrow, `label` is what the code does (`save`, `get`,
`computeIfPresent update`). `actorPick` names the non-deterministic pick that selects the client
(usually `c`) so the diagram expands it into one actor per client; the participant that opens the
first client-to-server arrow is the one that gets split. Include an entry for every action in
`step`, even the bug-only ones (`readUpdate`, `writeUpdate`), or those steps lose their arrow.

## Worked example

This is the verified reference model for a `PATCH /api/lists/{id}` change: 5 invariants, 3 bugs,
5 scenarios (4 code, 1 model). It typechecks, every `Test*` run passes, `RealCode` violates
nothing, and each `Bug*` violates its own invariant. Adapt the names, state and actions to the
code in your diff; do not copy it blindly.

Every line below is load-bearing — the `assertedName`/`assertedChecked` maps are what make a lost
update detectable, and the `AtomicUpdate` branch is what the non-atomic bug switches off.

```quint
module Spec {

  const Clients: Set[int]
  const IdPool: Set[int]
  const MaxRequests: int
  const SkipUpdateValidation: bool
  const ReuseIds: bool
  const AtomicUpdate: bool

  type ListData = { nameLen: int, checked: bool }

  var lists: int -> ListData
  var created: int
  var requests: int
  var pc: int -> str
  var target: int -> int
  var inputName: int -> int
  var inputChecked: int -> int
  var outcome: int -> str
  var status: int -> int
  var snapshot: int -> ListData
  var assertedName: int -> int
  var assertedChecked: int -> int
  var lastAction: str

  pure def validName(len: int): bool = len > 0 and len <= 100

  pure def acceptableUpdate(nameLen: int, checked: int): bool =
    (nameLen != -1 or checked != -1) and
    (SkipUpdateValidation or nameLen == -1 or validName(nameLen))

  def acceptable(c: int): bool =
    if (target.get(c) == -1) validName(inputName.get(c))
    else acceptableUpdate(inputName.get(c), inputChecked.get(c))

  action init = all {
    lists' = Map().put(1, { nameLen: 9, checked: false }),
    created' = 0,
    requests' = 0,
    pc' = Clients.mapBy(c => "idle"),
    target' = Map(),
    inputName' = Map(),
    inputChecked' = Map(),
    outcome' = Clients.mapBy(c => "none"),
    status' = Clients.mapBy(c => 0),
    snapshot' = Map(),
    assertedName' = IdPool.mapBy(id => -1),
    assertedChecked' = IdPool.mapBy(id => -1),
    lastAction' = "init",
  }

  action receiveCreate(c, nameLen) =
    all {
      pc.get(c) == "idle",
      requests < MaxRequests,
      requests' = requests + 1,
      target' = target.put(c, -1),
      inputName' = inputName.put(c, nameLen),
      inputChecked' = inputChecked.put(c, -1),
      outcome' = outcome.put(c, "pending"),
      status' = status.put(c, 0),
      pc' = pc.set(c, "validate"),
      lastAction' = "receiveCreate",
      lists' = lists,
      created' = created,
      snapshot' = snapshot,
      assertedName' = assertedName,
      assertedChecked' = assertedChecked,
    }

  action receiveUpdate(c, id, nameLen, checked) =
    all {
      pc.get(c) == "idle",
      requests < MaxRequests,
      requests' = requests + 1,
      target' = target.put(c, id),
      inputName' = inputName.put(c, nameLen),
      inputChecked' = inputChecked.put(c, checked),
      outcome' = outcome.put(c, "pending"),
      status' = status.put(c, 0),
      pc' = pc.set(c, "validate"),
      lastAction' = "receiveUpdate",
      lists' = lists,
      created' = created,
      snapshot' = snapshot,
      assertedName' = assertedName,
      assertedChecked' = assertedChecked,
    }

  action validate(c) =
    all {
      pc.get(c) == "validate",
      if (acceptable(c)) all {
        pc' = pc.set(c, if (target.get(c) == -1) "saveCreate" else "updateList"),
        outcome' = outcome.put(c, "valid"),
        status' = status,
      } else all {
        pc' = pc.set(c, "done"),
        outcome' = outcome.put(c, "bad"),
        status' = status.put(c, 400),
      },
      lastAction' = "validate",
      lists' = lists,
      created' = created,
      requests' = requests,
      target' = target,
      inputName' = inputName,
      inputChecked' = inputChecked,
      snapshot' = snapshot,
      assertedName' = assertedName,
      assertedChecked' = assertedChecked,
    }

  action saveCreate(c, id) =
    all {
      pc.get(c) == "saveCreate",
      ReuseIds or not(lists.keys().contains(id)),
      lists' = lists.put(id, { nameLen: inputName.get(c), checked: false }),
      created' = created + 1,
      outcome' = outcome.put(c, "created"),
      status' = status.put(c, 201),
      pc' = pc.set(c, "done"),
      lastAction' = "saveCreate",
      requests' = requests,
      target' = target,
      inputName' = inputName,
      inputChecked' = inputChecked,
      snapshot' = snapshot,
      assertedName' = assertedName,
      assertedChecked' = assertedChecked,
    }

  action updateList(c) =
    all {
      AtomicUpdate,
      pc.get(c) == "updateList",
      if (lists.keys().contains(target.get(c))) all {
        lists' = lists.put(target.get(c), {
          nameLen: if (inputName.get(c) == -1) lists.get(target.get(c)).nameLen else inputName.get(c),
          checked: if (inputChecked.get(c) == -1) lists.get(target.get(c)).checked else inputChecked.get(c) == 1,
        }),
        outcome' = outcome.put(c, "updated"),
        status' = status.put(c, 200),
        pc' = pc.set(c, "done"),
        assertedName' =
          if (inputName.get(c) == -1) assertedName else assertedName.put(target.get(c), inputName.get(c)),
        assertedChecked' =
          if (inputChecked.get(c) == -1) assertedChecked else assertedChecked.put(target.get(c), inputChecked.get(c)),
      } else all {
        lists' = lists,
        outcome' = outcome.put(c, "notfound"),
        status' = status.put(c, 404),
        pc' = pc.set(c, "done"),
        assertedName' = assertedName,
        assertedChecked' = assertedChecked,
      },
      lastAction' = "updateList",
      created' = created,
      requests' = requests,
      target' = target,
      inputName' = inputName,
      inputChecked' = inputChecked,
      snapshot' = snapshot,
    }

  action readUpdate(c) =
    all {
      not(AtomicUpdate),
      pc.get(c) == "updateList",
      if (lists.keys().contains(target.get(c))) all {
        snapshot' = snapshot.put(c, lists.get(target.get(c))),
        pc' = pc.set(c, "writeUpdate"),
        status' = status,
        outcome' = outcome,
      } else all {
        snapshot' = snapshot,
        pc' = pc.set(c, "done"),
        status' = status.put(c, 404),
        outcome' = outcome.put(c, "notfound"),
      },
      lastAction' = "readUpdate",
      lists' = lists,
      created' = created,
      requests' = requests,
      target' = target,
      inputName' = inputName,
      inputChecked' = inputChecked,
      assertedName' = assertedName,
      assertedChecked' = assertedChecked,
    }

  action writeUpdate(c) =
    all {
      not(AtomicUpdate),
      pc.get(c) == "writeUpdate",
      lists.keys().contains(target.get(c)),
      lists' = lists.put(target.get(c), {
        nameLen: if (inputName.get(c) == -1) snapshot.get(c).nameLen else inputName.get(c),
        checked: if (inputChecked.get(c) == -1) snapshot.get(c).checked else inputChecked.get(c) == 1,
      }),
      outcome' = outcome.put(c, "updated"),
      status' = status.put(c, 200),
      pc' = pc.set(c, "done"),
      assertedName' =
        if (inputName.get(c) == -1) assertedName else assertedName.put(target.get(c), inputName.get(c)),
      assertedChecked' =
        if (inputChecked.get(c) == -1) assertedChecked else assertedChecked.put(target.get(c), inputChecked.get(c)),
      lastAction' = "writeUpdate",
      created' = created,
      requests' = requests,
      target' = target,
      inputName' = inputName,
      inputChecked' = inputChecked,
      snapshot' = snapshot,
    }

  action step = any {
    nondet c = Clients.oneOf()
    any {
      nondet nameLen = Set(0, 3, 100, 101).oneOf()
      receiveCreate(c, nameLen),
      nondet id = IdPool.oneOf()
      nondet nameLen = Set(-1, 0, 10, 101).oneOf()
      nondet checked = Set(-1, 0, 1).oneOf()
      receiveUpdate(c, id, nameLen, checked),
      validate(c),
      nondet id = IdPool.oneOf()
      saveCreate(c, id),
      updateList(c),
      readUpdate(c),
      writeUpdate(c),
    },
    all {
      Clients.forall(c => pc.get(c) != "idle"),
      lists' = lists,
      created' = created,
      requests' = requests,
      pc' = pc,
      target' = target,
      inputName' = inputName,
      inputChecked' = inputChecked,
      outcome' = outcome,
      status' = status,
      snapshot' = snapshot,
      assertedName' = assertedName,
      assertedChecked' = assertedChecked,
      lastAction' = lastAction,
    },
  }

  val StatusMatchesOutcome =
    Clients.forall(c =>
      (outcome.get(c) == "created" implies status.get(c) == 201) and
      (outcome.get(c) == "updated" implies status.get(c) == 200) and
      (outcome.get(c) == "notfound" implies status.get(c) == 404) and
      (outcome.get(c) == "bad" implies status.get(c) == 400)
    )

  val StoredNamesValid =
    lists.keys().forall(id => lists.get(id).nameLen >= 1 and lists.get(id).nameLen <= 100)

  val EveryCreatePersisted =
    lists.keys().size() == created + 1

  val SuccessfulUpdatePersisted =
    lists.keys().forall(id =>
      (assertedName.get(id) == -1 or lists.get(id).nameLen == assertedName.get(id)) and
      (assertedChecked.get(id) == -1 or lists.get(id).checked == (assertedChecked.get(id) == 1))
    )

  val CountersConsistent =
    created <= requests and requests - created <= Clients.size()

  run TestCreateList =
    init
      .then(receiveCreate(1, 9))
      .then(validate(1))
      .then(saveCreate(1, 2))
      .expect(status.get(1) == 201)
      .expect(lists.keys().contains(2))
      .expect(lists.get(2).checked == false)

  run TestRenameList =
    init
      .then(receiveUpdate(1, 1, 10, -1))
      .then(validate(1))
      .then(updateList(1))
      .expect(status.get(1) == 200)
      .expect(lists.get(1).nameLen == 10)
      .expect(lists.get(1).checked == false)

  run TestRejectBlankName =
    init
      .then(receiveUpdate(1, 1, 0, -1))
      .then(validate(1))
      .expect(status.get(1) == 400)
      .expect(lists.get(1).nameLen == 9)

  run TestUnknownId =
    init
      .then(receiveUpdate(1, 7, -1, 1))
      .then(validate(1))
      .then(updateList(1))
      .expect(status.get(1) == 404)

  run TestConcurrentUpdates =
    init
      .then(receiveUpdate(1, 1, 10, -1))
      .then(receiveUpdate(2, 1, -1, 1))
      .then(validate(1))
      .then(validate(2))
      .then(updateList(1))
      .then(updateList(2))
      .expect(lists.get(1).nameLen == 10)
      .expect(lists.get(1).checked == true)
}

module RealCode {
  import Spec(
    Clients = Set(1, 2),
    IdPool = Set(1, 2, 3, 4, 5, 6, 7, 8),
    MaxRequests = 3,
    SkipUpdateValidation = false,
    ReuseIds = false,
    AtomicUpdate = true,
  ).*
}

module BugIdReuse {
  import Spec(
    Clients = Set(1, 2),
    IdPool = Set(1, 2, 3, 4, 5, 6, 7, 8),
    MaxRequests = 3,
    SkipUpdateValidation = false,
    ReuseIds = true,
    AtomicUpdate = true,
  ).*
}
```

`BugSkipUpdateValidation` and `BugNonAtomicUpdate` are the same block with exactly one switch
changed (`SkipUpdateValidation = true`; `AtomicUpdate = false`).

The manifest for it, cut down to two scenarios for space — every field the checker reads is here:

```json
{
  "title": "Update a todo list (PATCH /api/lists/{id})",
  "summary": "Models the PATCH update: validation of the supplied fields, the not-found path and the atomic repository update. Two clients can interleave validation and repository calls, so a lost update shows up as a broken rule.",
  "abstractions": [
    "Names are modelled by their trimmed length over boundary values around the 100 character limit.",
    "Todo lists are small integers, with id 1 standing for an existing list and ids from a bounded pool.",
    "Timestamps are ignored: updatedAt cannot be compared in the model."
  ],
  "passModule": "RealCode",
  "invariants": [
    { "name": "StatusMatchesOutcome", "description": "A finished request reports 201 for a create, 200 for an update, 404 for an unknown id and 400 for invalid input." },
    { "name": "StoredNamesValid", "description": "Every persisted name is between 1 and 100 characters." },
    { "name": "EveryCreatePersisted", "description": "Each successful create adds its own list instead of overwriting an existing id." },
    { "name": "SuccessfulUpdatePersisted", "description": "The fields a successful update supplied are still the stored ones, so no concurrent update is lost." },
    { "name": "CountersConsistent", "description": "Creates and finished requests never outnumber the requests received." }
  ],
  "bugs": [
    { "module": "BugSkipUpdateValidation", "invariant": "StoredNamesValid", "title": "blank name stored on update", "description": "PATCH validation is skipped, so a blank name reaches the repository" },
    { "module": "BugIdReuse", "invariant": "EveryCreatePersisted", "title": "create overwrites an existing list", "description": "a create reuses an id that is already stored" },
    { "module": "BugNonAtomicUpdate", "invariant": "SuccessfulUpdatePersisted", "title": "non-atomic update loses a change", "description": "the update reads the list and writes it back in two steps, so two clients overwrite each other" }
  ],
  "findings": [
    "PATCH checks the name length after trimming, so a raw 102 character value that trims to 100 is accepted, while POST rejects raw names over 100."
  ],
  "scenarios": [
    {
      "id": "RenameList",
      "test": "TestRenameList",
      "title": "Rename a list",
      "given": ["a list named \"Groceries\""],
      "when": ["PATCH /api/lists/{id} is called with {\"name\": \"  Errands  \"}"],
      "then": ["the response is 200 with name \"Errands\"", "checked is still false"],
      "junit": "renames a list and leaves the other fields alone",
      "expectedStatus": 200,
      "kind": "code"
    },
    {
      "id": "ConcurrentUpdate",
      "test": "TestConcurrentUpdates",
      "title": "Two clients update the same list at once",
      "given": ["a list named \"Groceries\""],
      "when": [
        "one client PATCHes {\"name\": \"Errands\"}",
        "another PATCHes {\"checked\": true} before the first finishes"
      ],
      "then": ["both changes survive: the name is \"Errands\" and checked is true"],
      "kind": "model"
    }
  ],
  "diagram": {
    "participants": [
      { "id": "Client", "label": "HTTP client" },
      { "id": "API", "label": "TodoListController/TodoListService" },
      { "id": "Store", "label": "TodoListRepository" }
    ],
    "actorPick": "c",
    "actions": {
      "receiveCreate": { "from": "Client", "to": "API", "label": "POST request", "request": "POST /api/lists" },
      "receiveUpdate": { "from": "Client", "to": "API", "label": "PATCH request", "request": "PATCH /api/lists/{id}" },
      "validate": { "from": "API", "to": "API", "label": "validate the supplied fields" },
      "saveCreate": { "from": "API", "to": "Store", "label": "save" },
      "updateList": { "from": "API", "to": "Store", "label": "computeIfPresent update" },
      "readUpdate": { "from": "API", "to": "Store", "label": "read for update (bug)" },
      "writeUpdate": { "from": "API", "to": "Store", "label": "write the stale list (bug)" }
    },
    "showVars": ["lists", "status", "created"],
    "hiddenVars": ["pc", "lastAction", "outcome", "requests", "target", "inputName", "inputChecked", "snapshot", "assertedName", "assertedChecked"]
  }
}
```

(The real manifest lists all 5 scenarios, because 4–6 are required. Write the full set.)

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
- the pass module of this repo is named `RealCode`; `import Spec(...).*` works the same way.

Added for scenarios:

- `run Test<Name> = init.then(action(args)).then(action(args)).expect(cond)` — declared inside
  `module Spec`. `quint test --main=RealCode` finds it, because `RealCode` imports `Spec(...).*`;
  the qualified name is `RealCode::Spec::Test<Name>` and the checker matches on the suffix.
- A run's name must start with `Test`: the checker runs `quint test --match='^Test'`.
- `.then(a).then(b)` applies the actions in order on one state; `.expect(cond)` may be chained
  several times at the end and checks the state after the last `.then`. Guards still have to
  hold, so only use a step the model allows from the state before it.
- Actions used in a run are the same actions `step` offers — same guards, same assignments.

## Self-check before you finish

Run these and fix what they report:

```bash
npx --yes @informalsystems/quint@0.35.0 typecheck $SPEC_WORK/Spec.qnt
npx --yes @informalsystems/quint@0.35.0 test $SPEC_WORK/Spec.qnt --main=RealCode \
  --backend=typescript --match='^Test'
npx --yes @informalsystems/quint@0.35.0 run $SPEC_WORK/Spec.qnt --main=RealCode \
  --invariants <every invariant name> --max-samples=2000 --n-traces=200 \
  --max-steps=15 --seed=0x1 --mbt --backend=typescript
npx --yes @informalsystems/quint@0.35.0 run $SPEC_WORK/Spec.qnt --main=Bug<Name> \
  --invariants <the invariant it must break> --max-samples=3000 --n-traces=1 \
  --max-steps=15 --seed=0x1 --mbt --backend=typescript
```

- typecheck prints nothing on success;
- `quint test` prints `N passing` with no failing run — every `Test*` run must pass;
- `RealCode` prints `[ok] No violation found`;
- every `Bug*` module prints `[violation] Found an issue` naming its own invariant;
- always pass `--backend=typescript`; the Rust backend may not be downloadable.

Then re-read the manifest against the schema above: 4–6 scenarios, at least 3 of kind `code`
whose `junit` names a passing test from the report, at most 2 of kind `model`, at least 2
invariants, at least 1 bug, `hiddenVars` containing `pc` and `lastAction`.
