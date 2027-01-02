import { z } from "zod";
import type { ToolDef } from "../registry.js";

/** Enough on its own to write a verifier. */
const HOW_TO_VERIFY =
  "The signed message is the JSON string itself (UTF-8 bytes), not a hash of it: JSON.stringify({payload, ts}) with object keys " +
  "sorted alphabetically at every level and no whitespace. payload has exactly four fields, {coin, direction, refPx, type}: " +
  "for an event from hl_poll_alerts take them from event.payload, for a webhook body from its top level. ts is the `at` of the " +
  "event or body (ms). The signature is `signature` next to those fields: base64 of a pure Ed25519 signature, to be checked with " +
  "publicKey, a base64 SPKI DER key.";

export const signalPubkey: ToolDef = {
  name: "hl_signal_pubkey",
  tier: "free",
  title: "Get signal verification public key",
  description:
    "Returns the server's Ed25519 public key (SPKI DER, base64) used to sign emitted signals, so anyone can " +
    "independently verify a signal's authenticity and timestamp. `canonicalization` in the answer says how, step by step.",
  inputSchema: {},
  outputSchema: {
    alg: z.string(),
    publicKey: z.string(),
    ephemeral: z.boolean(),
    canonicalization: z.string(),
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  run: async (_args, ctx) => {
    return {
      summary: `Ed25519 public key${ctx.signer.ephemeral ? " (EPHEMERAL — rotates on restart)" : ""}.`,
      data: {
        alg: "ed25519",
        publicKey: ctx.signer.publicKey(),
        ephemeral: ctx.signer.ephemeral,
        canonicalization: HOW_TO_VERIFY,
      },
    };
  },
};
