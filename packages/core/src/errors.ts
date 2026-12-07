import { Cause, Runtime, Schema, type PlatformError } from "effect";
import { CliError } from "effect/cli";

export class Refusal extends Schema.TaggedError<Refusal, { readonly brand: unique symbol }>()(
  "Refusal",
  { message: Schema.String },
) {
  get [CliError.userMessage]() {
    return this.message;
  }
}

export class NativeFailure extends Schema.TaggedError<
  NativeFailure,
  { readonly brand: unique symbol }
>()("NativeFailure", { code: Schema.Int }) {
  get [Runtime.errorExitCode]() {
    return this.code;
  }
  readonly [Runtime.errorReported] = false;
}

const SourceIssue = Schema.Literals([
  "read-failed",
  "missing-executable",
  "timeout",
  "output-too-large",
  "command-failed",
  "invalid-response",
  "not-running",
  "unsupported-protocol",
  "unsafe-origin",
  "rpc-rejected",
]);

export class SourceReadFailure extends Schema.TaggedError<
  SourceReadFailure,
  { readonly brand: unique symbol }
>()("SourceReadFailure", {
  reason: Schema.optionalKey(SourceIssue),
}) {}

export class ByteLimitExceeded extends Schema.TaggedError<
  ByteLimitExceeded,
  { readonly brand: unique symbol }
>()("ByteLimitExceeded", {}) {
  get [CliError.userMessage]() {
    return "Byte bound exceeded; inspection incomplete.";
  }
}

export const processReadFailure = (
  error: PlatformError.PlatformError | Cause.TimeoutError | ByteLimitExceeded,
) =>
  new SourceReadFailure({
    reason: Cause.isTimeoutError(error)
      ? "timeout"
      : error._tag === "ByteLimitExceeded"
        ? "output-too-large"
        : error.reason._tag === "NotFound"
          ? "missing-executable"
          : "read-failed",
  });
