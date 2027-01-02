import assert from "node:assert/strict";
import { test } from "node:test";
// @ts-expect-error plain JS module without types
import { deliver } from "../apify-actor/deliver.js";

const RESULT = { tool: "hl_funding_screener", summary: "s", data: { secretRows: [1] } };

function fakeActor(isPayPerEvent: boolean, charge: () => Promise<unknown>) {
  const calls: string[] = [];
  const actor = {
    getChargingManager: () => ({ getPricingInfo: () => ({ isPayPerEvent }) }),
    charge: async (opts: { eventName: string }) => {
      calls.push(`charge:${opts.eventName}`);
      return charge();
    },
    pushData: async (item: unknown) => void calls.push(`pushData:${JSON.stringify(item).includes("secretRows")}`),
    setValue: async (key: string) => void calls.push(`setValue:${key}`),
  };
  return { actor, calls };
}

const charged = (chargedCount: number) => async () => ({ chargedCount, eventChargeLimitReached: chargedCount === 0 });

test("pay per event, nothing charged: no data is stored and the run gets an error", async () => {
  const { actor, calls } = fakeActor(true, charged(0));
  await assert.rejects(deliver(actor, RESULT), /not charged.*withheld/);
  assert.deepEqual(calls, ["charge:premium-call"]);
});

test("pay per event, charging fails: no data is stored and the run gets an error", async () => {
  const { actor, calls } = fakeActor(true, async () => {
    throw new Error("platform down");
  });
  await assert.rejects(deliver(actor, RESULT), /not charged.*withheld.*platform down/);
  assert.deepEqual(calls, ["charge:premium-call"]);
});

test("pay per event, one event charged: the data is stored", async () => {
  const { actor, calls } = fakeActor(true, charged(1));
  await deliver(actor, RESULT);
  assert.deepEqual(calls, ["charge:premium-call", "pushData:true", "setValue:OUTPUT"]);
});

test("without pay per event the data is stored as before, even if charge does nothing or fails", async () => {
  for (const charge of [charged(0), async () => Promise.reject(new Error("x"))]) {
    const { actor, calls } = fakeActor(false, charge);
    await deliver(actor, RESULT);
    assert.deepEqual(calls.slice(-2), ["pushData:true", "setValue:OUTPUT"]);
  }
});
