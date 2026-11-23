import {
  BaseError,
  concat,
  decodeAbiParameters,
  encodeAbiParameters,
  encodePacked,
  keccak256,
  slice,
  toFunctionSelector,
  type AbiEvent,
  type AbiFunction,
  type AbiParameter,
} from "viem";
import { homeGatewayAbi } from "../contracts/abi";
import type { Address, ChainId, Hex, TxRequest } from "../domain";
import type { DisputeMessage, HomeReceivedDispute, MessageCheck } from "../ports";

/**
 * The dispute message of the two-step gateways, kept exact (SPEC R1). The HomeGateway stores the `keccak256` of the
 * delivered `abi.encode(IForeignGateway.DisputeMessage)` and `createReceivedDispute` accepts only a message that
 * re-encodes to those bytes, its `templateUri` included, which the dispute hash does not cover. So the bot builds the
 * create from the delivered bytes themselves and checks the argument decoded back from that calldata: the hash of
 * its encoding against `messageHash`, and the HomeGateway dispute hash recomputed from it against the dispute's.
 */

const createReceivedDispute = homeGatewayAbi.find(
  (item): item is Extract<(typeof homeGatewayAbi)[number], { type: "function"; name: "createReceivedDispute" }> =>
    item.type === "function" && item.name === "createReceivedDispute"
);
const disputeReceived = homeGatewayAbi.find(
  (item): item is Extract<(typeof homeGatewayAbi)[number], { type: "event"; name: "DisputeReceived" }> =>
    item.type === "event" && item.name === "DisputeReceived"
);
if (!createReceivedDispute || !disputeReceived) {
  throw new Error("homeGatewayAbi has no createReceivedDispute or DisputeReceived: regenerate src/contracts/abi.ts");
}

/** `IForeignGateway.DisputeMessage` as the compiled HomeGateway declares it (`createReceivedDispute`'s argument). */
export const DISPUTE_MESSAGE_PARAMETER: AbiParameter = createReceivedDispute.inputs[0];

/**
 * The same tuple with every `string` read as `bytes`. Both have the same ABI encoding, so decoding and re-encoding
 * with it gives back the delivered bytes exactly; a `string` goes through UTF-8, which would replace any byte that is
 * not valid UTF-8 and so change the hash.
 */
export const EXACT_DISPUTE_MESSAGE_PARAMETER: AbiParameter = {
  ...DISPUTE_MESSAGE_PARAMETER,
  components: (DISPUTE_MESSAGE_PARAMETER as { components: readonly AbiParameter[] }).components.map((component) =>
    component.type === "string" ? { ...component, type: "bytes" } : component
  ),
} as AbiParameter;

/** `DisputeReceived(bytes32 indexed _disputeHash, IForeignGateway.DisputeMessage _message)` of the compiled ABI. */
export const DISPUTE_RECEIVED_EVENT: AbiEvent = disputeReceived;

/** The selector of `createReceivedDispute`, whose argument is the `DisputeMessage` tuple. */
export const CREATE_RECEIVED_DISPUTE_SELECTOR: Hex = toFunctionSelector(createReceivedDispute as AbiFunction);

type RawMessage = {
  foreignArbitrable: Address;
  foreignDisputeID: bigint;
  choices: bigint;
  extraData: Hex;
  externalDisputeID: bigint;
  templateId: bigint;
  templateUri: string | Hex;
  oracleIDs: readonly bigint[];
  threshold: bigint;
};

/** The fields `_computeDisputeHash` covers. */
export type DisputeHashFields = Pick<
  DisputeMessage,
  "foreignArbitrable" | "foreignDisputeID" | "choices" | "extraData" | "oracleIDs" | "threshold"
>;

/** `abi.encode(message)`, as the ForeignGateway relays it and `DisputeReceived` logs it. */
export function encodeDisputeMessage(message: DisputeMessage): Hex {
  return encodeAbiParameters([DISPUTE_MESSAGE_PARAMETER], [message]);
}

/** Decodes `abi.encode(DisputeMessage)` for reading, `templateUri` as UTF-8. Throws on bytes that do not decode. */
export function decodeDisputeMessage(data: Hex): DisputeMessage {
  const [raw] = decodeAbiParameters([DISPUTE_MESSAGE_PARAMETER], data) as unknown as [RawMessage];
  return {
    foreignArbitrable: raw.foreignArbitrable,
    foreignDisputeID: raw.foreignDisputeID,
    choices: raw.choices,
    extraData: raw.extraData,
    externalDisputeID: raw.externalDisputeID,
    templateId: raw.templateId,
    templateUri: raw.templateUri as string,
    oracleIDs: [...raw.oracleIDs],
    threshold: raw.threshold,
  };
}

/**
 * The HomeGateway's `_computeDisputeHash(message, foreignChainID, foreignGateway)`, which is also the ForeignGateway's
 * `_computeDisputeHash` with its `block.chainid` and own address:
 * `keccak256(abi.encodePacked("createDispute", chainId, gateway, arbitrable, foreignDisputeID, choices, extraData,
 * keccak256(abi.encode(oracleIDs, threshold))))`.
 */
export function computeDisputeHash(
  fields: DisputeHashFields,
  foreignChainId: bigint | ChainId,
  foreignGateway: Address
): Hex {
  const selection = keccak256(
    encodeAbiParameters([{ type: "uint256[]" }, { type: "uint256" }], [fields.oracleIDs, fields.threshold])
  );
  return keccak256(
    encodePacked(
      ["string", "uint256", "address", "address", "uint256", "uint256", "bytes", "bytes32"],
      [
        "createDispute",
        BigInt(foreignChainId),
        foreignGateway,
        fields.foreignArbitrable,
        fields.foreignDisputeID,
        fields.choices,
        fields.extraData,
        selection,
      ]
    )
  );
}

const ZERO_HASH = /^0x0{64}$/;
const BYTES32 = /^0x[0-9a-fA-F]{64}$/;

/** Throws unless `hash` is 32 bytes of hex: every dispute-hash input of the adapters and the fakes checks it. */
export function assertDisputeHash(hash: Hex): void {
  if (!BYTES32.test(hash)) throw new Error(`not a dispute hash: ${hash}`);
}

/** Throws unless `foreignId` can be a ForeignGateway dispute ID: they start at 1 with no gaps. */
export function assertForeignDisputeId(foreignId: bigint): void {
  if (foreignId < 1n) throw new Error(`foreign dispute IDs start at 1, got ${foreignId}`);
}

const errorText = (error: unknown) =>
  error instanceof BaseError ? error.shortMessage : error instanceof Error ? error.message : String(error);
const sameHex = (a: Hex, b: Hex) => a.toLowerCase() === b.toLowerCase();

export interface CreateCheckInput {
  /** The home chain and the HomeGateway the request is for. */
  chainId: ChainId;
  homeGateway: Address;
  /** The dispute's hash (the probe row's, from `ForeignGateway.disputeIDtoHash`). */
  hash: Hex;
  /** The stored `DisputeReceived` data. */
  messageData: Hex;
  /** `getReceivedDispute(hash)`, read live. */
  received: Pick<HomeReceivedDispute, "receivedAt" | "messageHash">;
  /** The HomeGateway's own `foreignChainID()` and `foreignGateway()`: what `createReceivedDispute` hashes with. */
  foreignChainId: bigint;
  foreignGateway: Address;
}

/**
 * The R1 checks, pure, on the exact calldata. The calldata is the selector and the stored bytes; the argument is
 * decoded back from that calldata, then
 * - `keccak256(abi.encode(argument))` must equal `messageHash`, and
 * - the dispute hash recomputed from the argument must equal `hash`.
 * The request is returned only when both hold, so every create the bot can send was checked on its own calldata.
 */
export function checkCreateMessage(input: CreateCheckInput): MessageCheck {
  let exact: RawMessage;
  try {
    [exact] = decodeAbiParameters([EXACT_DISPUTE_MESSAGE_PARAMETER], input.messageData) as unknown as [RawMessage];
  } catch (error) {
    return { ok: false, reason: "undecodable", detail: `the stored message does not decode: ${errorText(error)}` };
  }
  const canonical = encodeAbiParameters([EXACT_DISPUTE_MESSAGE_PARAMETER], [exact]);
  if (!sameHex(canonical, input.messageData)) {
    return {
      ok: false,
      reason: "not-canonical",
      detail: "the stored message decodes, but re-encoding it gives other bytes than the delivered ones",
    };
  }
  const data = concat([CREATE_RECEIVED_DISPUTE_SELECTOR, input.messageData]);

  // From here on, only what the calldata itself carries.
  const [argument] = decodeAbiParameters([EXACT_DISPUTE_MESSAGE_PARAMETER], slice(data, 4)) as unknown as [RawMessage];
  if (input.received.receivedAt === 0n || ZERO_HASH.test(input.received.messageHash)) {
    return { ok: false, reason: "not-received", detail: `the HomeGateway has not received ${input.hash}` };
  }
  const argumentHash = keccak256(encodeAbiParameters([EXACT_DISPUTE_MESSAGE_PARAMETER], [argument]));
  if (!sameHex(argumentHash, input.received.messageHash)) {
    return {
      ok: false,
      reason: "message-hash",
      detail:
        `keccak256(abi.encode(message)) ${argumentHash} is not the delivered messageHash ` + input.received.messageHash,
    };
  }
  const disputeHash = computeDisputeHash(argument, input.foreignChainId, input.foreignGateway);
  if (!sameHex(disputeHash, input.hash)) {
    return {
      ok: false,
      reason: "dispute-hash",
      detail:
        `the dispute hash recomputed from the message with foreign chain ${input.foreignChainId} and gateway ` +
        `${input.foreignGateway} is ${disputeHash}, not ${input.hash}`,
    };
  }
  return {
    ok: true,
    request: { chainId: input.chainId, to: input.homeGateway, value: 0n, data } satisfies TxRequest,
    message: decodeDisputeMessage(input.messageData),
  };
}
