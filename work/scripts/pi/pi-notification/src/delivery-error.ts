import { sanitizeError } from "./log.ts";
import { HttpDeliveryError } from "./providers/http.ts";

/** The side effect may already have happened; running it again could duplicate it. */
export class UnconfirmedDeliveryError extends Error {}

/** 渠道前置条件未满足，未开始外部投递。 */
export class UnavailableDeliveryError extends Error {}

/** Only bounded diagnostics and known retry metadata may cross IPC or leave the provider. */
export type DeliveryFailure =
  | { kind: "http"; message: string; retryable: boolean; status?: number }
  | { kind: "unconfirmed" | "unavailable" | "failed"; message: string };

export function deliveryFailure(error: unknown): DeliveryFailure {
  const message = sanitizeError(error instanceof Error ? error.message : error);
  if (error instanceof HttpDeliveryError) {
    return { kind: "http", message, retryable: error.retryable, status: error.status };
  }
  if (error instanceof UnconfirmedDeliveryError) return { kind: "unconfirmed", message };
  if (error instanceof UnavailableDeliveryError) return { kind: "unavailable", message };
  return { kind: "failed", message };
}

export function deliveryError(failure: DeliveryFailure): Error {
  switch (failure.kind) {
    case "http": return new HttpDeliveryError(failure.message, failure.retryable, failure.status);
    case "unconfirmed": return new UnconfirmedDeliveryError(failure.message);
    case "unavailable": return new UnavailableDeliveryError(failure.message);
    case "failed": return new Error(failure.message);
  }
}
