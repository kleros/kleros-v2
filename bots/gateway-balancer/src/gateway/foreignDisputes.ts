import { encodeFunctionData } from "viem";
import { foreignGatewayAbi } from "../contracts/abi";
import type { Address, Hex, PairId, TxRequest } from "../domain";
import type {
  ChainClient,
  ForeignDisputeData,
  ForeignDisputeGateway,
  ForeignDisputeState,
  ForeignReceivedRuling,
} from "../ports";
import { assertDisputeHash, assertForeignDisputeId } from "./disputeMessage";
import { readGatewayVersion } from "./versionGate";

const ZERO_HASH = /^0x0{64}$/;

type DisputeDataView = readonly [bigint, boolean, Address, boolean, Address, bigint, bigint];
type ReceivedRulingView = readonly [bigint, boolean, boolean];

/** The ForeignGateway reads and the `executeRuling` call of the dispute lane (SPEC S6), over the compiled ABI. */
export class ForeignDisputeGatewayAdapter implements ForeignDisputeGateway {
  readonly chainId: number;

  constructor(
    readonly pairId: PairId,
    private readonly chain: ChainClient,
    readonly address: Address
  ) {
    this.chainId = chain.chainId;
  }

  private read<T>(functionName: string, args: readonly unknown[], blockNumber?: bigint): Promise<T> {
    return this.chain.readContract<T>({
      address: this.address,
      abi: foreignGatewayAbi,
      functionName,
      args,
      blockNumber,
    });
  }

  version(): Promise<string | null> {
    return readGatewayVersion(this.chain, this.address, foreignGatewayAbi);
  }

  disputeHash(foreignId: bigint, blockNumber?: bigint): Promise<Hex> {
    return this.read<Hex>("disputeIDtoHash", [foreignId], blockNumber);
  }

  async disputeData(hash: Hex, blockNumber?: bigint): Promise<ForeignDisputeData> {
    assertDisputeHash(hash);
    const [id, ruled, arbitrable, relayed, feeToken, feesForJurors, feesForBridging] = await this.read<DisputeDataView>(
      "disputeHashtoDisputeData",
      [hash],
      blockNumber
    );
    return { id, ruled, arbitrable, relayed, feeToken, feesForJurors, feesForBridging };
  }

  async receivedRuling(foreignId: bigint, blockNumber?: bigint): Promise<ForeignReceivedRuling> {
    const [ruling, creationFailed, executed] = await this.read<ReceivedRulingView>(
      "receivedRulings",
      [foreignId],
      blockNumber
    );
    return { ruling, creationFailed, executed };
  }

  async refundPending(foreignId: bigint, blockNumber?: bigint): Promise<boolean> {
    const hash = await this.read<Hex>("pendingRefunds", [foreignId], blockNumber);
    return !ZERO_HASH.test(hash);
  }

  /**
   * Every read at one block, the head read first when none is given. Throws when the dispute data does not point
   * back at the ID: the gateway sets both at creation, so a mismatch is a wrong address or a broken read.
   */
  async readDispute(foreignId: bigint, blockNumber?: bigint): Promise<ForeignDisputeState | null> {
    assertForeignDisputeId(foreignId);
    const at = blockNumber ?? (await this.chain.getBlockNumber());
    const hash = await this.disputeHash(foreignId, at);
    if (ZERO_HASH.test(hash)) return null;
    const data = await this.disputeData(hash, at);
    if (data.id !== foreignId) {
      throw new Error(
        `ForeignGateway ${this.address} of pair ${this.pairId}: disputeIDtoHash(${foreignId}) is ${hash}, ` +
          `whose dispute data has ID ${data.id}`
      );
    }
    const ruling = await this.receivedRuling(foreignId, at);
    const refundPending = await this.refundPending(foreignId, at);
    return { foreignId, hash, data, ruling, refundPending, blockNumber: at };
  }

  executeRulingTx(foreignId: bigint): TxRequest {
    assertForeignDisputeId(foreignId);
    return {
      chainId: this.chainId,
      to: this.address,
      value: 0n,
      data: encodeFunctionData({ abi: foreignGatewayAbi, functionName: "executeRuling", args: [foreignId] }),
    };
  }
}
