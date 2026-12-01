----------------------------- MODULE Payment -----------------------------
\* Models app/worker.mjs + app/wallet.mjs.
\*
\*   Pick(w)    worker receives a message from the at-least-once queue
\*   Check(w)   reads the idempotency record and the balance (a yield point)
\*   Charge(w)  writes the result
\*   Ack(w)     deletes the message from the queue
\*   Crash(w)   worker dies before ack -> SQS redelivers (message stays queued)
\*
\* Two constants switch on the defects the app can have:
\*   Atomic     TRUE  = check+debit is one DB transaction (app: chargeAtomic)
\*              FALSE = check and debit are separate steps (app: applyDebit,
\*                      blind write based on a stale read)
\*   Idempotent TRUE  = the idempotency record is consulted
\*              FALSE = at-least-once consumer without a dedupe check
\*
EXTENDS Integers, FiniteSets

CONSTANTS Workers, Payments, InitialBalance, Amount, Atomic, Idempotent

VARIABLES balance, processed, count, debits, queue, pc, msg, observed

vars == <<balance, processed, count, debits, queue, pc, msg, observed>>

Idle == "idle"    \* no message assigned
Picked == "picked"
Checked == "checked"
Done == "done"

Init == /\ balance = InitialBalance
        /\ processed = {}
        /\ count = [p \in Payments |-> 0]
        /\ debits = 0
        /\ queue = Payments
        /\ pc = [w \in Workers |-> Idle]
        /\ msg = [w \in Workers |-> 0]
        /\ observed = [w \in Workers |-> 0]

Pick(w) ==
    /\ pc[w] = Idle
    /\ queue /= {}
    /\ LET p == CHOOSE x \in queue : TRUE
       IN /\ msg' = [msg EXCEPT ![w] = p]
          /\ observed' = [observed EXCEPT ![w] = balance]   \* the stale read
          /\ pc' = [pc EXCEPT ![w] = Picked]
    /\ UNCHANGED <<balance, processed, count, debits, queue>>

Check(w) ==
    /\ pc[w] = Picked
    /\ pc' = [pc EXCEPT ![w] = Checked]
    /\ UNCHANGED <<balance, processed, count, debits, queue, msg, observed>>

Charge(w) ==
    /\ pc[w] = Checked
    /\ LET dup == Idempotent /\ msg[w] \in processed
       IN IF Atomic
            THEN \* one step: re-check dedupe and balance, then write
                 IF dup \/ balance < Amount
                   THEN /\ pc' = [pc EXCEPT ![w] = Done]
                        /\ UNCHANGED <<balance, processed, count, debits>>
                   ELSE /\ balance' = balance - Amount
                        /\ processed' = processed \cup {msg[w]}
                        /\ count' = [count EXCEPT ![msg[w]] = @ + 1]
                        /\ debits' = debits + 1
                        /\ pc' = [pc EXCEPT ![w] = Done]
            ELSE \* blind write based on the value read in Pick (lost update)
                 IF dup
                   THEN /\ pc' = [pc EXCEPT ![w] = Done]
                        /\ UNCHANGED <<balance, processed, count, debits>>
                   ELSE /\ balance' = observed[w] - Amount
                        /\ processed' = processed \cup {msg[w]}
                        /\ count' = [count EXCEPT ![msg[w]] = @ + 1]
                        /\ debits' = debits + 1
                        /\ pc' = [pc EXCEPT ![w] = Done]
    /\ UNCHANGED <<queue, msg, observed>>

Ack(w) ==
    /\ pc[w] = Done
    /\ queue' = queue \ {msg[w]}
    /\ pc' = [pc EXCEPT ![w] = Idle]
    /\ msg' = [msg EXCEPT ![w] = 0]
    /\ UNCHANGED <<balance, processed, count, debits, observed>>

Crash(w) ==
    /\ pc[w] /= Idle
    /\ pc' = [pc EXCEPT ![w] = Idle]
    /\ msg' = [msg EXCEPT ![w] = 0]
    /\ UNCHANGED <<balance, processed, count, debits, queue, observed>>

Quiescent == /\ queue = {}
             /\ \A w \in Workers : pc[w] = Idle
             /\ UNCHANGED vars

Next == Quiescent
        \/ \E w \in Workers : Pick(w) \/ Check(w) \/ Charge(w) \/ Ack(w) \/ Crash(w)

\* ---- the three properties, one per failure mode in the app ----

\* 1. We never pay out more than we hold.
NoOverdraft == balance >= 0

\* 2. No payment id is ever charged more than once.
NoDoubleCharge == \A p \in Payments : count[p] <= 1

\* 3. Money is conserved: every debit removed exactly Amount from the balance.
LedgerConservation == InitialBalance - balance = Amount * debits
=========================================================================
