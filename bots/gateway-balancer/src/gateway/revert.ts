import { AbiErrorSignatureNotFoundError, BaseError, decodeErrorResult, isHex, slice, type Abi } from "viem";
import type { Hex } from "../domain";

/**
 * Reading the revert a gateway call hit, from the fixed suffix the platform puts on errors (`revertData=0x<hex>` or
 * `revertData=none`, ports/executor.ts and platform/chains/rpcError.ts), and decoding its bytes against a gateway's
 * compiled ABI.
 */

/** The suffix at the very end of an error text: the node's revert bytes, or `none`. */
export type RevertSuffix = { kind: "data"; data: Hex } | { kind: "none" };

const SUFFIX = /(?:^|\s)revertData=(0x[0-9a-fA-F]*|none)$/;

/**
 * The `revertData=` suffix of `text`, anchored at its end; null when there is none. A transport error carries none,
 * and neither does text altered after the suffix was written (the redactor replacing a secret inside the hex), so
 * altered bytes never pass for revert data. `revertData=0x` or an odd number of hex digits is not revert data either.
 */
export function readRevertSuffix(text: string): RevertSuffix | null {
  const match = SUFFIX.exec(text.trimEnd());
  if (!match) return null;
  const value = match[1]!;
  if (value === "none") return { kind: "none" };
  if (value.length === 2) return { kind: "none" };
  if (value.length % 2 !== 0) return null;
  return { kind: "data", data: value as Hex };
}

/** The text of a thrown value or an outcome string, as the platform wrote it. */
export function errorText(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof BaseError) return error.shortMessage;
  if (error instanceof Error) return error.message;
  return String(error);
}

/**
 * Revert bytes decoded against a gateway ABI (its custom errors, plus Solidity's `Error(string)` and `Panic(uint256)`):
 * - `named`: a custom error of the ABI;
 * - `error-string`, `panic`: the two built-in reasons;
 * - `unnamed`: four bytes or more whose selector is in none of them, a custom error of another contract (the court,
 *   a dispute kit, Yaho, a reporter or an arbitrable), whose arguments cannot be read;
 * - `malformed`: fewer than four bytes, or a known selector whose arguments do not decode.
 */
export type DecodedRevert =
  | { kind: "named"; selector: Hex; name: string; args: readonly unknown[] }
  | { kind: "error-string"; selector: Hex; message: string }
  | { kind: "panic"; selector: Hex; code: bigint }
  | { kind: "unnamed"; selector: Hex }
  | { kind: "malformed"; data: Hex };

/** Solidity's built-in reasons, which viem decodes whatever the ABI holds: `Error(string)` and `Panic(uint256)`. */
const BUILTIN_SELECTORS = new Map<string, "Error" | "Panic">([
  ["0x08c379a0", "Error"],
  ["0x4e487b71", "Panic"],
]);

export function decodeRevert(abi: Abi, data: Hex): DecodedRevert {
  if (!isHex(data, { strict: true }) || data.length < 10 || data.length % 2 !== 0) return { kind: "malformed", data };
  const selector = slice(data, 0, 4);
  try {
    const decoded = decodeErrorResult({ abi, data });
    const args = decoded.args ?? [];
    const builtin = BUILTIN_SELECTORS.get(selector.toLowerCase());
    if (builtin === "Error") {
      return { kind: "error-string", selector, message: String(args[0]) };
    }
    if (builtin === "Panic") {
      return { kind: "panic", selector, code: args[0] as bigint };
    }
    return { kind: "named", selector, name: decoded.errorName, args };
  } catch (error) {
    if (error instanceof AbiErrorSignatureNotFoundError) return { kind: "unnamed", selector };
    return { kind: "malformed", data };
  }
}

/** A short text for logs and `lastError`: `Name(arg, ...)`, `Error("...")`, `Panic(0x11)` or the bare selector. */
export function describeRevert(revert: DecodedRevert | null): string {
  if (revert === null) return "a revert without data";
  switch (revert.kind) {
    case "named":
      return `${revert.name}(${revert.args.map((arg) => String(arg)).join(", ")})`;
    case "error-string":
      return `Error(${JSON.stringify(revert.message)})`;
    case "panic":
      return `Panic(0x${revert.code.toString(16)})`;
    case "unnamed":
      return `custom error ${revert.selector}`;
    case "malformed":
      return `malformed revert data ${revert.data}`;
  }
}
