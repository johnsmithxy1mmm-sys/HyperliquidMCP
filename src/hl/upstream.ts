/** A source that failed, told apart from a call that failed: only the first may leave a gap in an answer. */
import { ToolError, UpstreamError } from "../core/errors.js";
import { log } from "../logger.js";

/** For a catch that goes on without the data: a busy server, a client that left or a bad argument ends the call. */
export function rethrowUnlessSource(err: unknown): void {
  if (err instanceof ToolError && !(err instanceof UpstreamError)) throw err;
}

/** The error of a tool whose source did not answer; thrown, it gives the charged call back. */
export function sourceUnavailable(message: string, err: unknown): ToolError {
  rethrowUnlessSource(err);
  log.warn("source unavailable", { message, err: String(err) });
  return new ToolError("upstream_unavailable", message);
}
