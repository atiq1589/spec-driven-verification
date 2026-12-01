/// Quint model of app/worker.mjs + app/wallet.mjs.
///
/// Mirrors specs/tla/Payment.tla action for action, so the two can be diffed:
///   pick     worker receives a message from the at-least-once queue
///   check    reads the idempotency record and the balance (a yield point)
///   charge   writes the result
///   ack      deletes the message from the queue
///   crash    worker dies before ack -> the message is redelivered
///
/// Atomic     = check + debit happen in one DB transaction
/// Idempotent = the dedupe record is consulted
module Payment {
  const Workers: Set[int]
  const Payments: Set[int]
  const InitialBalance: int
  const Amount: int
  const Atomic: bool
  const Idempotent: bool

  var balance: int
  var processed: Set[int]
  var chargedCounts: int -> int
  var debits: int
  var queue: Set[int]
  var pc: int -> str
  var msg: int -> int
  var observed: int -> int

  action init = all {
    balance' = InitialBalance,
    processed' = Set(),
    chargedCounts' = Payments.mapBy(p => 0),
    debits' = 0,
    queue' = Payments,
    pc' = Workers.mapBy(w => "idle"),
    msg' = Workers.mapBy(w => 0),
    observed' = Workers.mapBy(w => 0),
  }

  action pick(w) = all {
    pc.get(w) == "idle",
    queue.size() > 0,
    nondet p = queue.oneOf()
    all {
      msg' = msg.set(w, p),
      observed' = observed.set(w, balance),
      pc' = pc.set(w, "picked"),
      balance' = balance,
      processed' = processed,
      chargedCounts' = chargedCounts,
      debits' = debits,
      queue' = queue,
    },
  }

  action check(w) = all {
    pc.get(w) == "picked",
    pc' = pc.set(w, "checked"),
    balance' = balance,
    processed' = processed,
    chargedCounts' = chargedCounts,
    debits' = debits,
    queue' = queue,
    msg' = msg,
    observed' = observed,
  }

  action charge(w) = all {
    pc.get(w) == "checked",
    if (Atomic)
      all {
        if ((Idempotent and processed.contains(msg.get(w))) or not(balance >= Amount))
          all {
            pc' = pc.set(w, "done"),
            balance' = balance,
            processed' = processed,
            chargedCounts' = chargedCounts,
            debits' = debits,
          }
          else all {
            pc' = pc.set(w, "done"),
            balance' = balance - Amount,
            processed' = processed.union(Set(msg.get(w))),
            chargedCounts' = chargedCounts.set(msg.get(w), chargedCounts.get(msg.get(w)) + 1),
            debits' = debits + 1,
          },
      }
      else all {
        if (Idempotent and processed.contains(msg.get(w)))
          all {
            pc' = pc.set(w, "done"),
            balance' = balance,
            processed' = processed,
            chargedCounts' = chargedCounts,
            debits' = debits,
          }
          else all {
            pc' = pc.set(w, "done"),
            balance' = observed.get(w) - Amount,
            processed' = processed.union(Set(msg.get(w))),
            chargedCounts' = chargedCounts.set(msg.get(w), chargedCounts.get(msg.get(w)) + 1),
            debits' = debits + 1,
          },
      },
    queue' = queue,
    msg' = msg,
    observed' = observed,
  }

  action ack(w) = all {
    pc.get(w) == "done",
    queue' = queue.filter(p => p != msg.get(w)),
    pc' = pc.set(w, "idle"),
    msg' = msg.set(w, 0),
    balance' = balance,
    processed' = processed,
    chargedCounts' = chargedCounts,
    debits' = debits,
    observed' = observed,
  }

  action crash(w) = all {
    pc.get(w) != "idle",
    pc' = pc.set(w, "idle"),
    msg' = msg.set(w, 0),
    balance' = balance,
    processed' = processed,
    chargedCounts' = chargedCounts,
    debits' = debits,
    queue' = queue,
    observed' = observed,
  }

  action step = {
    nondet w = Workers.oneOf()
    any {
      pick(w),
      check(w),
      charge(w),
      ack(w),
      crash(w),
    }
  }

  // ---- properties: one per failure mode in the app ----

  val NoOverdraft = balance >= 0

  val NoDoubleCharge = Payments.forall(p => chargedCounts.get(p) <= 1)

  val LedgerConservation = InitialBalance - balance == Amount * debits
}

module Fixed {
  import Payment(
    Workers = Set(1, 2),
    Payments = Set(1, 2),
    InitialBalance = 1000,
    Amount = 80,
    Atomic = true,
    Idempotent = true
  ).*
}

module Racy {
  import Payment(
    Workers = Set(1, 2),
    Payments = Set(1, 2),
    InitialBalance = 100,
    Amount = 80,
    Atomic = false,
    Idempotent = true
  ).*
}

module Naive {
  import Payment(
    Workers = Set(1, 2),
    Payments = Set(1, 2),
    InitialBalance = 1000,
    Amount = 80,
    Atomic = true,
    Idempotent = false
  ).*
}
