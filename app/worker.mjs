/**
 * PaymentWorker: consumes one message from an at-least-once queue.
 *
 * The two `await` points are deliberate. They mirror the two round-trips a
 * real worker makes (idempotency lookup, then the debit write). Every await
 * is a place where another worker can run.
 */
export async function handleMessage({ wallet, message, hooks = {} }) {
  hooks.onStep?.({ action: "Receive", message: message.paymentId });

  if (wallet.atomic) {
    const outcome = wallet.chargeAtomic(message.paymentId, message.amount);
    hooks.onStep?.({ action: "Charge", message: message.paymentId, outcome });
    return { outcome };
  }

  // --- non-atomic path: read ... yield ... write ---
  const seen = wallet.seen(message.paymentId);
  const observed = wallet.balance; // stale read
  hooks.onStep?.({ action: "Check", message: message.paymentId, seen });
  await Promise.resolve(); // yield: a second worker can observe the same state

  if (seen) return { outcome: "duplicate" };
  if (observed < message.amount) return { outcome: "insufficient_funds" };

  const outcome = wallet.applyDebit(message.paymentId, observed - message.amount);
  hooks.onStep?.({ action: "Debit", message: message.paymentId, outcome });
  return { outcome };
}

/**
 * At-least-once delivery: a worker that crashes before ack() causes the
 * message to be redelivered, exactly like SQS visibility timeout expiry.
 */
export class AtLeastOnceQueue {
  constructor(messages) {
    this.messages = structuredClone(messages);
    this.inFlight = new Map();
  }

  deliver() {
    const msg = this.messages.shift();
    if (!msg) return null;
    this.inFlight.set(msg.paymentId, msg);
    return msg;
  }

  ack(msg) {
    this.inFlight.delete(msg.paymentId);
  }

  /** Crash before ack -> the message comes back. */
  expire() {
    const redelivered = [...this.inFlight.values()];
    this.messages.unshift(...redelivered);
    this.inFlight.clear();
    return redelivered;
  }

  get size() {
    return this.messages.length + this.inFlight.size;
  }
}
