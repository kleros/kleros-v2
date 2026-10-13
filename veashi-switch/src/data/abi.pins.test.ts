// The ABI fragments the app uses are pinned, by signature, to the sources of truth: the gateways to the bot's generated
// ABIs (bots/gateway-balancer/src/contracts/abi.ts, from the compiled contracts) and the Hashi contracts to the
// SDK's own ABIs (loaded from the SDK root: Node only, never the browser bundle).
import { YahoAbi, YaruAbi, AdapterAbi } from "@kleros/veashi-sdk";
import { describe, expect, it } from "vitest";
import type { Abi, AbiParameter } from "viem";
import {
  foreignGatewayAbi as botForeign,
  homeGatewayAbi as botHome,
} from "../../../bots/gateway-balancer/src/contracts/abi";
import {
  adapterAbi,
  allErrorsAbi,
  foreignGatewayAbi,
  homeGatewayAbi,
  yahoAbi,
  yaruAbi,
  yaruMainnetErrorsAbi,
} from "./abi";

type Item = {
  type: string;
  name?: string;
  inputs?: readonly AbiParameter[];
  outputs?: readonly AbiParameter[];
  stateMutability?: string;
};

const types = (params: readonly AbiParameter[] = []): string =>
  params
    .map((p) =>
      p.type.startsWith("tuple")
        ? `(${types((p as unknown as { components: AbiParameter[] }).components)})${p.type.slice(5)}`
        : p.type
    )
    .join(",");
/** type, name and input types: what the selector and the topic depend on. */
const signature = (i: Item) => `${i.type} ${i.name}(${types(i.inputs)})`;
/** The signature, the mutability and the output names and types: what decoding a read depends on. */
const full = (i: Item) =>
  `${signature(i)} ${i.stateMutability ?? ""} -> (${(i.outputs ?? []).map((o) => `${o.type} ${o.name}`).join(", ")})`;
/** The signature, the mutability and the output types (a read the app decodes positionally). */
const shape = (i: Item) => `${signature(i)} ${i.stateMutability ?? ""} -> (${types(i.outputs)})`;

const items = (abi: Abi | readonly unknown[]) => (abi as readonly Item[]).filter((i) => i.type !== "constructor");
const bySignature = (abi: Abi | readonly unknown[]) => new Map(items(abi).map((i) => [signature(i), i]));

/** Every fragment of `ours` must exist in `source` with the same signature (and, for reads, the same outputs). */
function pinned(ours: readonly unknown[], source: readonly unknown[], compare: (i: Item) => string = signature) {
  const theirs = bySignature(source);
  const missing: string[] = [];
  for (const item of items(ours)) {
    const match = theirs.get(signature(item));
    if (!match || compare(match) !== compare(item)) missing.push(compare(item));
  }
  return missing;
}

describe("the ForeignGateway fragments match the bot's generated ABI", () => {
  it("the fee-counter disputeHashtoDisputeData and availableFees, with their outputs", () => {
    const pick = (abi: readonly unknown[], name: string) => items(abi).find((i) => i.name === name)!;
    expect(full(pick(foreignGatewayAbi, "disputeHashtoDisputeData"))).toBe(
      full(pick(botForeign, "disputeHashtoDisputeData"))
    );
    expect(full(pick(foreignGatewayAbi, "disputeHashtoDisputeData"))).toBe(
      "function disputeHashtoDisputeData(bytes32) view -> (uint248 id, bool ruled, address arbitrable, bool relayed, address feeToken, uint256 feesForJurors, uint256 feesForBridging)"
    );
    expect(full(pick(foreignGatewayAbi, "availableFees"))).toBe(full(pick(botForeign, "availableFees")));
    expect(full(pick(foreignGatewayAbi, "availableFees"))).toBe(
      "function availableFees(address) view -> (uint256 total, uint256 jurorFees, uint256 bridgingFees)"
    );
  });

  it("every function and event the app reads, fragment by fragment", () => {
    expect(
      pinned(
        foreignGatewayAbi.filter((i) => i.type !== "error"),
        botForeign,
        shape
      )
    ).toEqual([]);
  });

  it("every gateway error the app can meet (ForeignGateway)", () => {
    expect(
      pinned(
        foreignGatewayAbi.filter((i) => i.type === "error"),
        botForeign
      )
    ).toEqual([]);
  });
});

describe("the HomeGateway fragments match the bot's generated ABI", () => {
  it("functions, events and errors", () => {
    expect(
      pinned(
        homeGatewayAbi.filter((i) => i.type !== "error"),
        botHome,
        shape
      )
    ).toEqual([]);
    expect(
      pinned(
        homeGatewayAbi.filter((i) => i.type === "error"),
        botHome
      )
    ).toEqual([]);
  });
});

describe("the Hashi fragments match the SDK's ABIs (root import, Node only)", () => {
  it("the deployed Yaru's errors: ThresholdNotMet() and CallFailed(), and the two the app already decoded", () => {
    expect(yaruMainnetErrorsAbi.map(signature)).toEqual(["error ThresholdNotMet()", "error CallFailed()"]);
    expect(pinned(yaruMainnetErrorsAbi, YaruAbi)).toEqual([]);
    const sdkErrors = items(YaruAbi)
      .filter((i) => i.type === "error")
      .map(signature)
      .sort();
    expect(sdkErrors).toEqual([
      "error CallFailed()",
      "error InvalidToChainId(uint256,uint256)",
      "error MessageIdAlreadyExecuted(uint256)",
      "error ThresholdNotMet()",
    ]);
    expect(
      pinned(
        yaruAbi.filter((i) => i.type === "error" && i.name !== "ThresholdNotMet"),
        YaruAbi
      )
    ).toEqual([]);
  });

  it("the devnet MockYaru's ThresholdNotMet(uint256,uint256) is the only Yaru fragment the SDK does not have", () => {
    expect(pinned(yaruAbi, YaruAbi)).toEqual(["error ThresholdNotMet(uint256,uint256)"]);
    // both selectors decode: the deployed contract's and the mock's
    const names = allErrorsAbi.filter((i) => i.name === "ThresholdNotMet").map((i) => signature(i as Item));
    expect(names.sort()).toEqual(["error ThresholdNotMet()", "error ThresholdNotMet(uint256,uint256)"]);
  });

  it("executeMessages, executed and MessageExecuted (Yaru), MessageDispatched and its errors (Yaho), HashStored (adapters)", () => {
    expect(
      pinned(
        yaruAbi.filter((i) => i.type !== "error"),
        YaruAbi
      )
    ).toEqual([]);
    expect(pinned(yahoAbi, YahoAbi)).toEqual([]);
    expect(
      pinned(
        adapterAbi.filter((i) => i.name === "HashStored" || i.name === "getHash"),
        AdapterAbi
      )
    ).toEqual([]);
  });
});
