module TodoList {

  const Clients: Set[int]
  const IdPool: Set[int]
  const MaxRequests: int
  const FreshIds: bool

  type Name = { present: bool, rawLen: int, trimmedLen: int }

  type Entry = {
    present: bool,
    rawLen: int,
    trimmedLen: int,
    status: int,
    storedLen: int,
  }

  var lists: int -> int
  var created: int
  var rejected: int
  var pc: int -> str
  var pending: int -> Name
  var requests: int
  var history: List[Entry]

  pure val BoundLens = Set(0, 1, 2, 99, 100, 101, 102)

  pure val PresentNames: Set[Name] =
    BoundLens.fold(Set(), (acc, raw) =>
      acc.union(
        BoundLens.filter(t => t <= raw).map(t =>
          { present: true, rawLen: raw, trimmedLen: t }
        )
      )
    )

  pure val RequestNames: Set[Name] =
    PresentNames.union(Set({ present: false, rawLen: 0, trimmedLen: 0 }))

  pure def isValidName(n: Name): bool =
    n.present and n.trimmedLen > 0 and n.rawLen <= 100

  action init = all {
    lists' = Map(),
    created' = 0,
    rejected' = 0,
    pc' = Clients.mapBy(c => "idle"),
    pending' = Clients.mapBy(c => { present: false, rawLen: 0, trimmedLen: 0 }),
    requests' = 0,
    history' = [],
  }

  action receive(c) =
    nondet name = RequestNames.oneOf()
    all {
      pc.get(c) == "idle",
      requests < MaxRequests,
      requests' = requests + 1,
      if (isValidName(name)) all {
        pc' = pc.set(c, "validated"),
        pending' = pending.set(c, name),
        lists' = lists,
        created' = created,
        rejected' = rejected,
        history' = history,
      } else all {
        pc' = pc,
        pending' = pending,
        lists' = lists,
        created' = created,
        rejected' = rejected + 1,
        history' = history.append({
          present: name.present,
          rawLen: name.rawLen,
          trimmedLen: name.trimmedLen,
          status: 400,
          storedLen: 0,
        }),
      },
    }

  action save(c) =
    nondet id =
      IdPool
        .filter(i => not(FreshIds) or not(lists.keys().contains(i)))
        .oneOf()
    all {
      pc.get(c) == "validated",
      lists' = lists.put(id, pending.get(c).trimmedLen),
      created' = created + 1,
      rejected' = rejected,
      pc' = pc.set(c, "idle"),
      pending' = pending,
      requests' = requests,
      history' = history.append({
        present: pending.get(c).present,
        rawLen: pending.get(c).rawLen,
        trimmedLen: pending.get(c).trimmedLen,
        status: 201,
        storedLen: pending.get(c).trimmedLen,
      }),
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
      history' = history,
    },
  }

  val StoredNamesValid =
    lists.keys().forall(k => lists.get(k) >= 1 and lists.get(k) <= 100)

  val NoListLost =
    lists.keys().size() == created

  val ValidationMatchesContract =
    history.indices().forall(i =>
      (history[i].status == 201) ==
        (history[i].present and history[i].trimmedLen > 0 and history[i].rawLen <= 100)
    )

  val ResponseNameIsTrimmed =
    history.indices().forall(i =>
      history[i].status != 201 or history[i].storedLen == history[i].trimmedLen
    )

  val RawLongButTrimmedShortRejected =
    history.indices().exists(i =>
      history[i].status == 400 and
        history[i].present and
        history[i].rawLen > 100 and
        history[i].trimmedLen <= 100
    )
}

module Unique {
  import TodoList(
    Clients = Set(1, 2),
    IdPool = Set(1, 2, 3, 4, 5, 6, 7, 8),
    MaxRequests = 4,
    FreshIds = true,
  ).*
}

module Collision {
  import TodoList(
    Clients = Set(1, 2),
    IdPool = Set(1, 2),
    MaxRequests = 4,
    FreshIds = false,
  ).*
}
