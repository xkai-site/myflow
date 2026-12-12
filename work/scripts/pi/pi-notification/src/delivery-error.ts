import { sanitizeError } from "./log.ts";
import { HttpDeliveryError } from "./providers/http.ts";

/** The side effect may already have happened; running it again could duplicate it. */
export class UnconfirmedDeliveryError extends Error {}

/** Only bounded diagnostics and known retry metadata may cross IPC or leave the provider. */
export type DeliveryFailure =
  | { kind: "http"; message: string; retryable: boolean; status?: number }
  | { kind: "unconfirmed" | "failed"; message: string };

export function deliveryFailure(error: unknown): DeliveryFailure {
  const message = sanitizeError(error instanceof Error ? error.message : error);
  if (error instanceof HttpDeliveryError) {
    return { kind: "http", message, retryable: error.retryable, status: error.status };
  }
  return { kind: error instanceof UnconfirmedDeliveryError ? "unconfirmed" : "failed", message };
}

export function deliveryError(failure: DeliveryFailure): Error {
  switch (failure.kind) {
    case "http": return new HttpDeliveryError(failure.message, failure.retryable, failure.status);
    case "unconfirmed": return new UnconfirmedDeliveryError(failure.message);
    case "failed": return new Error(failure.message);
  }
}
