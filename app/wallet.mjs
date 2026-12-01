/**
 * Wallet: single source of truth for balances.
 *
 * `idempotent` toggles the defect we want the specs to catch:
 *   true  -> charge() is guarded by a "have we seen this payment?" check
 *   false -> the guard is skipped (naive at-least-once consumer)
 *
 * `atomic` toggles a second, subtler defect:
 *   true  -> the guard check + debit happen as one step (DB transaction)
 *   false -> two separate steps, so two workers can interleave (the classic
 *            read-modify-write race that a passing unit test never sees)
 */
export class Wallet {
  constructor({ initial = 100, idempotent = true, atomic = true } = {}) {
    this.initial = initial;
    this.balance = initial;
    this.processed = new Set();
    this.counts = new Map();
    this.debits = 0;
    this.idempotent = idempotent;
    this.atomic = atomic;
  }

  seen(paymentId) {
    return this.idempotent && this.processed.has(paymentId);
  }

  /** The actual state change. Safe on its own; unsafe if the caller raced. */
  debit(paymentId, amount) {
    if (this.balance < amount) return "insufficient_funds";
    this.balance -= amount;
    this.processed.add(paymentId);
    this.counts.set(paymentId, (this.counts.get(paymentId) ?? 0) + 1);
    this.debits += 1;
    return "charged";
  }

  /** One-step charge (what a transactional guard gives you). */
  chargeAtomic(paymentId, amount) {
    if (this.seen(paymentId)) return "duplicate";
    return this.debit(paymentId, amount);
  }

  /**
   * Blind write used by read-modify-write code: it trusts a balance the
   * caller read earlier. This is the lost-update / overdraft bug in the wild.
   */
  applyDebit(paymentId, observedBalance) {
    this.balance = observedBalance;
    this.processed.add(paymentId);
    this.counts.set(paymentId, (this.counts.get(paymentId) ?? 0) + 1);
    this.debits += 1;
    return "charged";
  }

  state() {
    return {
      balance: this.balance,
      debits: this.debits,
      processed: [...this.processed].sort(),
    };
  }
}
