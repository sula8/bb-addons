export type CompactErrorCode =
  | "no_keys"
  | "thread_not_found"
  | "history_unavailable"
  | "nothing_to_compact"
  | "too_large"
  | "rate_limited"
  | "gemini_rejected"
  | "invalid_response"
  | "truncated"
  | "cli_failed"
  | "timed_out"
  | "spawn_failed"
  | "internal";

export class ExternalCompactError extends Error {
  readonly code: CompactErrorCode;
  constructor(code: CompactErrorCode, message: string) {
    super(message);
    this.name = "ExternalCompactError";
    this.code = code;
  }
}

export const errMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));
