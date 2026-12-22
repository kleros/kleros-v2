import type { Address, ChainId, DisputeMessageRecord, Hex, PairId, TxRequest } from "../domain";

/**
 * The dispute lane's view of the two-step gateways: reads, the delivered message and its checks,
 * and the three permissionless calls the bot services: `createReceivedDispute`, `executeRuling` and
 * `sendCreationFailure`. Every read throws on an RPC error; no adapter swallows one.
 */

/** `IForeignGateway.DisputeMessage`: what the ForeignGateway relays and the HomeGateway's `DisputeReceived` logs. */
export interface DisputeMessage {
  foreignArbitrable: Address;
  foreignDisputeID: bigint;
  choices: bigint;
  extraData: Hex;
  externalDisputeID: bigint;
  templateId: bigint;
  /** Decoded as UTF-8 for reading only: the create is built from the delivered bytes, never from this string. */
  templateUri: string;
  oracleIDs: readonly bigint[];
  threshold: bigint;
}

/** `HomeGateway.getReceivedDispute(hash)`. Every field is zero or false for a hash the HomeGateway never received. */
export interface HomeReceivedDispute {
  created: boolean;
  threshold: bigint;
  oracleIDs: readonly bigint[];
  creationFailed: boolean;
  /** Home-chain seconds of the delivery; 0 until delivered. */
  receivedAt: bigint;
  /** `keccak256` of the delivered `abi.encode(DisputeMessage)`; zero until delivered. */
  messageHash: Hex;
}

/** One `DisputeReceived` log: the dispute hash (topic 1) and the delivered message bytes with where the log is. */
export interface DisputeReceivedLog {
  hash: Hex;
  /** `data` is the log's data exactly as the node returned it, `abi.encode(DisputeMessage)`: never redacted. */
  message: DisputeMessageRecord;
}

/** Why the create request was not built. Each one blocks the create; none may lead to a creation failure. */
export type MessageCheckFailure =
  /** The stored bytes are not an `abi.encode(DisputeMessage)`. */
  | "undecodable"
  /** They decode, but re-encoding gives other bytes: the contract would hash something else. */
  | "not-canonical"
  /** `getReceivedDispute(hash).receivedAt` is 0: there is nothing to check the message against yet. */
  | "not-received"
  /** `keccak256(abi.encode(argStruct)) != getReceivedDispute(hash).messageHash`. */
  | "message-hash"
  /** The HomeGateway dispute hash recomputed from the argument (`_computeDisputeHash`) is not the dispute's hash. */
  | "dispute-hash";

/**
 * The message checks on the exact calldata of a create. The request exists only when both checks passed on the argument
 * decoded back from that calldata, so a create that reaches the chain was always checked.
 */
export type MessageCheck =
  | { ok: true; request: TxRequest; message: DisputeMessage }
  | { ok: false; reason: MessageCheckFailure; detail: string };

/**
 * The `version()`s the version gate accepts from each gateway of a pair: `dispute.supportedGatewayVersions` from both,
 * and `dispute.supportedHomeGatewayVersions` from the HomeGateway only (`acceptedGatewayVersions`).
 */
export interface AcceptedGatewayVersions {
  home: readonly string[];
  foreign: readonly string[];
}

/** The version gate of one pair. */
export type GatewayVersionGate =
  | { status: "supported"; home: string; foreign: string }
  /**
   * A gateway answered with a version not accepted from it, or has none (null: `version()` reverts, there is no
   * contract, or the answer is no data or no string), or a one-step `0.8.0` gateway is paired with another version.
   */
  | { status: "unsupported"; home: string | null; foreign: string | null; detail: string }
  /** A read failed (RPC error): nothing is known, so neither enable nor disable the lane on it. */
  | { status: "unreadable"; detail: string };

/** The HomeGateway of one pair, on the home chain. */
export interface HomeDisputeGateway {
  readonly pairId: PairId;
  readonly chainId: ChainId;
  readonly address: Address;
  /**
   * `version()`; null when the contract reverts it, there is no contract at the address, or it answers with no data
   * or data that is no string. An RPC error is thrown.
   */
  version(): Promise<string | null>;
  receivedDispute(hash: Hex, blockNumber?: bigint): Promise<HomeReceivedDispute>;
  /** `creationTimeout()` in seconds, read live: a change applies to disputes already received. */
  creationTimeout(blockNumber?: bigint): Promise<bigint>;
  /** `oracles(oracleId).outboundReporter`: the zero address when muted or for a light-client oracle. */
  outboundReporter(oracleId: bigint, blockNumber?: bigint): Promise<Address>;
  /**
   * The `DisputeReceived` logs of blocks `fromBlock` to `toBlock`, both inclusive, in chain order: one `getLogs`,
   * never split (the caller chunks and caps `toBlock`, see `ChainClient.getLogs`).
   */
  disputeReceivedLogs(fromBlock: bigint, toBlock: bigint): Promise<DisputeReceivedLog[]>;
  /**
   * The log at a stored locator, fetched again; null when its block no longer holds that log (a reorg) or the
   * log there is for another dispute hash.
   */
  disputeReceivedLogAt(hash: Hex, locator: Omit<DisputeMessageRecord, "data">): Promise<DisputeReceivedLog | null>;
  /** `createReceivedDispute` from the stored message bytes, only when the checks pass on that exact calldata. */
  createTx(hash: Hex, messageData: Hex): Promise<MessageCheck>;
  /** `sendCreationFailure(hash)`, value 0. Builds only: the deadline and the creation-failure guards are the lane's. */
  sendCreationFailureTx(hash: Hex): TxRequest;
}

/** `ForeignGateway.disputeHashtoDisputeData(hash)`; `id` is 0 for a hash the ForeignGateway does not have. */
export interface ForeignDisputeData {
  id: bigint;
  /** The ruling, or the creation failure, is received from the home chain. */
  ruled: boolean;
  arbitrable: Address;
  /** Sent to the home chain by `relayDispute`. */
  relayed: boolean;
  /** The zero address for the native currency. */
  feeToken: Address;
  feesForJurors: bigint;
  feesForBridging: bigint;
}

/** `ForeignGateway.receivedRulings(id)`. */
export interface ForeignReceivedRuling {
  ruling: bigint;
  creationFailed: boolean;
  executed: boolean;
}

/** One foreign dispute as the probe sees it, every field read at `blockNumber`. */
export interface ForeignDisputeState {
  foreignId: bigint;
  hash: Hex;
  data: ForeignDisputeData;
  ruling: ForeignReceivedRuling;
  /** `pendingRefunds(id) != 0`: executed after a creation failure, the refund not claimed yet. */
  refundPending: boolean;
  blockNumber: bigint;
}

/** The ForeignGateway of one pair, on the foreign chain. */
export interface ForeignDisputeGateway {
  readonly pairId: PairId;
  readonly chainId: ChainId;
  readonly address: Address;
  /**
   * `version()`; null when the contract reverts it, there is no contract at the address, or it answers with no data
   * or data that is no string. An RPC error is thrown.
   */
  version(): Promise<string | null>;
  /** `disputeIDtoHash(foreignId)`: the zero hash for an ID the gateway has not created. */
  disputeHash(foreignId: bigint, blockNumber?: bigint): Promise<Hex>;
  disputeData(hash: Hex, blockNumber?: bigint): Promise<ForeignDisputeData>;
  receivedRuling(foreignId: bigint, blockNumber?: bigint): Promise<ForeignReceivedRuling>;
  refundPending(foreignId: bigint, blockNumber?: bigint): Promise<boolean>;
  /**
   * The probe's read: every field of the dispute at one block (`blockNumber`, else the head read first); null when the
   * ID has no dispute at that block, which is where the probe stops (IDs start at 1 with no gaps).
   */
  readDispute(foreignId: bigint, blockNumber?: bigint): Promise<ForeignDisputeState | null>;
  /** `executeRuling(foreignId)`, value 0. */
  executeRulingTx(foreignId: bigint): TxRequest;
}

export interface DisputeGateways {
  home: ReadonlyMap<PairId, HomeDisputeGateway>;
  foreign: ReadonlyMap<PairId, ForeignDisputeGateway>;
}
