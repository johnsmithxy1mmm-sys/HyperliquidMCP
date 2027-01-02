// What the Actor hands out and when. Kept apart from main.js so it can be
// tested without the Apify runtime.

const EVENT = "premium-call";

/**
 * Charge for the premium result, then store it. Under pay-per-event a result
 * that was not charged is never stored: this throws and main.js fails the run.
 *
 * @param {any} actor the Apify `Actor` (or a stand-in)
 * @param {{ tool: string, summary: string, data: unknown }} result
 */
export async function deliver(actor, result) {
  const paid = actor.getChargingManager().getPricingInfo().isPayPerEvent;
  let charged = 0;
  let reason = "the run's charge limit is reached";
  try {
    charged = (await actor.charge({ eventName: EVENT }))?.chargedCount ?? 0;
  } catch (err) {
    reason = err instanceof Error ? err.message : String(err);
  }
  if (paid && !(charged >= 1)) {
    throw new Error(`The ${EVENT} event was not charged, so the result is withheld: ${reason}`);
  }
  await actor.pushData({ ...result, ts: Date.now() });
  await actor.setValue("OUTPUT", result);
}
