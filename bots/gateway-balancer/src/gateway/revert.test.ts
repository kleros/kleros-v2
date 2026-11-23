import { BaseError, encodeAbiParameters, encodeErrorResult } from "viem";
import { describe, expect, it } from "vitest";
import { foreignGatewayAbi, homeGatewayAbi } from "../contracts/abi";
import { Redactor } from "../platform/redact";
import { ABORTED } from "../ports";
import { decodeRevert, describeRevert, errorText, readRevertSuffix } from "./revert";

const INSUFFICIENT_FUNDS = encodeErrorResult({ abi: homeGatewayAbi, errorName: "InsufficientFunds", args: [3n, 1n] });
const ERROR_STRING = `0x08c379a0${encodeAbiParameters([{ type: "string" }], ["no court"]).slice(2)}` as const;
const PANIC = `0x4e487b71${encodeAbiParameters([{ type: "uint256" }], [0x11n]).slice(2)}` as const;

describe("readRevertSuffix", () => {
  it("reads the bytes or none at the end of the text", () => {
    expect(readRevertSuffix(`execution reverted revertData=${INSUFFICIENT_FUNDS}`)).toEqual({
      kind: "data",
      data: INSUFFICIENT_FUNDS,
    });
    expect(readRevertSuffix("execution reverted revertData=none")).toEqual({ kind: "none" });
    expect(readRevertSuffix("revertData=0xdeadbeef")).toEqual({ kind: "data", data: "0xdeadbeef" });
    expect(readRevertSuffix("execution reverted revertData=0xdeadbeef \n")).toEqual({
      kind: "data",
      data: "0xdeadbeef",
    });
    expect(readRevertSuffix(`${ABORTED} shutdown requested before signing revertData=none`)).toEqual({ kind: "none" });
  });

  it("finds none without the suffix, after it or inside a word", () => {
    expect(readRevertSuffix("HTTP request failed")).toBeNull();
    expect(readRevertSuffix("The request took too long to respond.")).toBeNull();
    expect(readRevertSuffix("revertData=0xdeadbeef and then more")).toBeNull();
    expect(readRevertSuffix("xrevertData=0xdeadbeef")).toBeNull();
    expect(readRevertSuffix("")).toBeNull();
  });

  it("takes no altered or odd bytes for revert data", () => {
    // `0x` alone is no bytes; an odd number of digits is not bytes.
    expect(readRevertSuffix("execution reverted revertData=0x")).toEqual({ kind: "none" });
    expect(readRevertSuffix("execution reverted revertData=0xdeadbee")).toBeNull();
    // A secret inside the hex, replaced by the redactor: the text no longer ends with hex.
    const redact = new Redactor(["0xbeef1234"]).text;
    const redacted = redact(`execution reverted revertData=0xdeadbeef12340000`);
    expect(redacted).toContain("[redacted]");
    expect(readRevertSuffix(redacted)).toBeNull();
  });
});

describe("decodeRevert", () => {
  it("names a custom error of the gateway ABI, with its arguments", () => {
    expect(decodeRevert(homeGatewayAbi, INSUFFICIENT_FUNDS)).toEqual({
      kind: "named",
      selector: "0x03eb8b54",
      name: "InsufficientFunds",
      args: [3n, 1n],
    });
    const executed = encodeErrorResult({ abi: foreignGatewayAbi, errorName: "RulingAlreadyExecuted" });
    expect(decodeRevert(foreignGatewayAbi, executed)).toMatchObject({ kind: "named", name: "RulingAlreadyExecuted" });
    // Each ABI names its own errors only.
    expect(decodeRevert(homeGatewayAbi, executed)).toEqual({ kind: "unnamed", selector: executed });
  });

  it("reads Solidity's Error(string) and Panic(uint256)", () => {
    expect(decodeRevert(homeGatewayAbi, ERROR_STRING)).toEqual({
      kind: "error-string",
      selector: "0x08c379a0",
      message: "no court",
    });
    expect(decodeRevert(homeGatewayAbi, PANIC)).toEqual({ kind: "panic", selector: "0x4e487b71", code: 0x11n });
  });

  it("keeps the selector of an error no ABI names", () => {
    expect(decodeRevert(homeGatewayAbi, "0xdeadbeef")).toEqual({ kind: "unnamed", selector: "0xdeadbeef" });
    expect(decodeRevert(homeGatewayAbi, "0xdeadbeef0000")).toEqual({ kind: "unnamed", selector: "0xdeadbeef" });
  });

  it("calls fewer than four bytes, or a known selector with arguments that do not decode, malformed", () => {
    expect(decodeRevert(homeGatewayAbi, "0x12")).toEqual({ kind: "malformed", data: "0x12" });
    expect(decodeRevert(homeGatewayAbi, "0x123456")).toEqual({ kind: "malformed", data: "0x123456" });
    expect(decodeRevert(homeGatewayAbi, "0xdeadbee")).toEqual({ kind: "malformed", data: "0xdeadbee" });
    const short = INSUFFICIENT_FUNDS.slice(0, 20) as `0x${string}`;
    expect(decodeRevert(homeGatewayAbi, short)).toEqual({ kind: "malformed", data: short });
    expect(decodeRevert(homeGatewayAbi, "0x08c379a0")).toEqual({ kind: "malformed", data: "0x08c379a0" });
  });

  it("describes each kind in one short text", () => {
    expect(describeRevert(decodeRevert(homeGatewayAbi, INSUFFICIENT_FUNDS))).toBe("InsufficientFunds(3, 1)");
    expect(describeRevert(decodeRevert(homeGatewayAbi, ERROR_STRING))).toBe('Error("no court")');
    expect(describeRevert(decodeRevert(homeGatewayAbi, PANIC))).toBe("Panic(0x11)");
    expect(describeRevert(decodeRevert(homeGatewayAbi, "0xdeadbeef"))).toBe("custom error 0xdeadbeef");
    expect(describeRevert(decodeRevert(homeGatewayAbi, "0x12"))).toBe("malformed revert data 0x12");
    expect(describeRevert(null)).toBe("a revert without data");
  });
});

describe("errorText", () => {
  it("reads strings, viem's short message and plain errors", () => {
    expect(errorText("as is")).toBe("as is");
    expect(errorText(new Error("plain"))).toBe("plain");
    expect(errorText(new BaseError("short", { details: "long details" }))).toBe("short");
    expect(errorText(42)).toBe("42");
  });
});
