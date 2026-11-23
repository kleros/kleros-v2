import {
  concat,
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  keccak256,
  pad,
  stringToHex,
  toHex,
  type Hex,
} from "viem";
import { describe, expect, it } from "vitest";
import { homeGatewayAbi } from "../contracts/abi";
import type { Address } from "../domain";
import type { DisputeMessage } from "../ports";
import {
  CREATE_RECEIVED_DISPUTE_SELECTOR,
  DISPUTE_MESSAGE_PARAMETER,
  DISPUTE_RECEIVED_EVENT,
  EXACT_DISPUTE_MESSAGE_PARAMETER,
  checkCreateMessage,
  computeDisputeHash,
  decodeDisputeMessage,
  encodeDisputeMessage,
  type CreateCheckInput,
} from "./disputeMessage";

const FOREIGN_CHAIN_ID = 8453n;
const FOREIGN_GATEWAY: Address = "0x00000000000000000000000000000000000f0e16";
const HOME_GATEWAY: Address = "0x0000000000000000000000000000000000000403";

const MESSAGE: DisputeMessage = {
  // Checksummed, as viem decodes an address.
  foreignArbitrable: getAddress("0x00000000000000000000000000000000000a5b1e"),
  foreignDisputeID: 7n,
  choices: 2n,
  extraData: encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], [1n, 3n]),
  externalDisputeID: 70n,
  templateId: 0n,
  templateUri: "https://example.org/template.json?a=1&b=ü",
  oracleIDs: [0n, 2n],
  threshold: 2n,
};

function input(messageData: Hex, overrides: Partial<CreateCheckInput> = {}): CreateCheckInput {
  return {
    chainId: 42161,
    homeGateway: HOME_GATEWAY,
    hash: computeDisputeHash(MESSAGE, FOREIGN_CHAIN_ID, FOREIGN_GATEWAY),
    messageData,
    received: { receivedAt: 1_700_000_000n, messageHash: keccak256(messageData) },
    foreignChainId: FOREIGN_CHAIN_ID,
    foreignGateway: FOREIGN_GATEWAY,
    ...overrides,
  };
}

describe("the dispute message", () => {
  it("takes the tuple and the event from the compiled HomeGateway ABI", () => {
    expect(DISPUTE_MESSAGE_PARAMETER).toMatchObject({
      type: "tuple",
      internalType: "struct IForeignGateway.DisputeMessage",
    });
    const names = (DISPUTE_MESSAGE_PARAMETER as unknown as { components: Array<{ name: string }> }).components.map(
      (c) => c.name
    );
    expect(names).toEqual([
      "foreignArbitrable",
      "foreignDisputeID",
      "choices",
      "extraData",
      "externalDisputeID",
      "templateId",
      "templateUri",
      "oracleIDs",
      "threshold",
    ]);
    // The exact variant differs only in reading the string as bytes.
    const exact = (EXACT_DISPUTE_MESSAGE_PARAMETER as unknown as { components: Array<{ name: string; type: string }> })
      .components;
    expect(exact.map((c) => c.type)).toEqual([
      "address",
      "uint256",
      "uint256",
      "bytes",
      "uint256",
      "uint256",
      "bytes",
      "uint256[]",
      "uint256",
    ]);
    expect(DISPUTE_RECEIVED_EVENT.name).toBe("DisputeReceived");
    expect(CREATE_RECEIVED_DISPUTE_SELECTOR).toBe(encodeDisputeMessageCall(MESSAGE).slice(0, 10) as Hex);
  });

  it("round-trips a message, an https template URI and non-ASCII text included", () => {
    const data = encodeDisputeMessage(MESSAGE);
    expect(decodeDisputeMessage(data)).toEqual(MESSAGE);
    // abi.encode of a dynamic struct: a 32-byte offset to the tuple, as Solidity writes it.
    expect(data.slice(0, 66)).toBe(pad(toHex(32)));
  });

  it("computes the dispute hash as _computeDisputeHash packs it", () => {
    const packed = concat([
      stringToHex("createDispute"),
      pad(toHex(FOREIGN_CHAIN_ID)),
      FOREIGN_GATEWAY,
      MESSAGE.foreignArbitrable,
      pad(toHex(MESSAGE.foreignDisputeID)),
      pad(toHex(MESSAGE.choices)),
      MESSAGE.extraData,
      keccak256(
        encodeAbiParameters([{ type: "uint256[]" }, { type: "uint256" }], [MESSAGE.oracleIDs, MESSAGE.threshold])
      ),
    ]);
    const hash = computeDisputeHash(MESSAGE, FOREIGN_CHAIN_ID, FOREIGN_GATEWAY);
    expect(hash).toBe(keccak256(packed));
    // A number chain ID is the same.
    expect(computeDisputeHash(MESSAGE, 8453, FOREIGN_GATEWAY)).toBe(hash);
    // Every covered field matters; the template, the external ID and the template ID do not.
    expect(computeDisputeHash(MESSAGE, 42161n, FOREIGN_GATEWAY)).not.toBe(hash);
    expect(computeDisputeHash(MESSAGE, FOREIGN_CHAIN_ID, HOME_GATEWAY)).not.toBe(hash);
    expect(computeDisputeHash({ ...MESSAGE, oracleIDs: [0n, 1n] }, FOREIGN_CHAIN_ID, FOREIGN_GATEWAY)).not.toBe(hash);
    expect(computeDisputeHash({ ...MESSAGE, threshold: 1n }, FOREIGN_CHAIN_ID, FOREIGN_GATEWAY)).not.toBe(hash);
    expect(computeDisputeHash({ ...MESSAGE, extraData: "0x" }, FOREIGN_CHAIN_ID, FOREIGN_GATEWAY)).not.toBe(hash);
    const uncovered = { ...MESSAGE, templateUri: "", templateId: 9n, externalDisputeID: 1n };
    expect(computeDisputeHash(uncovered, FOREIGN_CHAIN_ID, FOREIGN_GATEWAY)).toBe(hash);
  });
});

/** What viem's own encoder makes of a create with this message, from the compiled ABI. */
function encodeDisputeMessageCall(message: DisputeMessage): Hex {
  return encodeFunctionData({ abi: homeGatewayAbi, functionName: "createReceivedDispute", args: [message] });
}

describe("checkCreateMessage (R1)", () => {
  it("builds the create from the stored bytes when both checks pass on its calldata", () => {
    const data = encodeDisputeMessage(MESSAGE);
    const check = checkCreateMessage(input(data));
    if (!check.ok) throw new Error(check.detail);
    expect(check.request).toEqual({
      chainId: 42161,
      to: HOME_GATEWAY,
      value: 0n,
      data: concat([CREATE_RECEIVED_DISPUTE_SELECTOR, data]),
    });
    expect(check.message).toEqual(MESSAGE);
    // It is a well-formed createReceivedDispute call with exactly the message.
    const decoded = decodeFunctionData({ abi: homeGatewayAbi, data: check.request.data! });
    expect(decoded.functionName).toBe("createReceivedDispute");
    expect(decoded.args).toEqual([MESSAGE]);
    expect(check.request.data).toBe(encodeDisputeMessageCall(MESSAGE));
  });

  it("keeps template bytes that are not UTF-8, which a string round trip would change", () => {
    const exact = { ...MESSAGE, templateUri: "0xfffe41" as Hex };
    const data = encodeAbiParameters([EXACT_DISPUTE_MESSAGE_PARAMETER], [exact]);
    expect(encodeDisputeMessage(decodeDisputeMessage(data))).not.toBe(data);
    const check = checkCreateMessage(input(data));
    if (!check.ok) throw new Error(check.detail);
    expect(check.request.data).toBe(concat([CREATE_RECEIVED_DISPUTE_SELECTOR, data]));
  });

  it("refuses bytes that do not decode", () => {
    expect(checkCreateMessage(input("0x1234"))).toMatchObject({ ok: false, reason: "undecodable" });
    expect(checkCreateMessage(input("0x"))).toMatchObject({ ok: false, reason: "undecodable" });
  });

  it("refuses bytes that decode but are not the canonical encoding", () => {
    const data = encodeDisputeMessage(MESSAGE);
    const trailing = `${data}00` as Hex;
    expect(
      checkCreateMessage(input(trailing, { received: { receivedAt: 1n, messageHash: keccak256(trailing) } }))
    ).toMatchObject({ ok: false, reason: "not-canonical" });
  });

  it("refuses a dispute the HomeGateway has not received", () => {
    const data = encodeDisputeMessage(MESSAGE);
    expect(
      checkCreateMessage(input(data, { received: { receivedAt: 0n, messageHash: `0x${"0".repeat(64)}` } }))
    ).toMatchObject({ ok: false, reason: "not-received" });
  });

  it("refuses a copy whose template the redactor replaced: another message hash", () => {
    const delivered = encodeDisputeMessage(MESSAGE);
    const redacted = encodeDisputeMessage({ ...MESSAGE, templateUri: "[redacted-url]" });
    const check = checkCreateMessage(
      input(redacted, { received: { receivedAt: 1n, messageHash: keccak256(delivered) } })
    );
    expect(check).toMatchObject({ ok: false, reason: "message-hash" });
  });

  it("refuses a message whose recomputed hash is another dispute's", () => {
    const data = encodeDisputeMessage(MESSAGE);
    expect(checkCreateMessage(input(data, { foreignChainId: 42161n }))).toMatchObject({
      ok: false,
      reason: "dispute-hash",
    });
    expect(checkCreateMessage(input(data, { foreignGateway: HOME_GATEWAY }))).toMatchObject({
      ok: false,
      reason: "dispute-hash",
    });
    const other = encodeDisputeMessage({ ...MESSAGE, foreignDisputeID: 8n });
    expect(checkCreateMessage(input(other))).toMatchObject({ ok: false, reason: "dispute-hash" });
  });
});
