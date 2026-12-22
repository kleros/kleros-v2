import type {
  CorePorts,
  CreateGatewayAdapters,
  CreateRefundReserve,
  DisputeGateways,
  ForeignDisputeGateway,
  ForeignGatewayTreasury,
  HomeDisputeGateway,
  HomeGatewayFunding,
} from "../ports";
import { acceptedGatewayVersions } from "../dispute/config";
import { ForeignDisputeGatewayAdapter } from "./foreignDisputes";
import { ForeignGatewayTreasuryAdapter } from "./foreignGateway";
import { HomeDisputeGatewayAdapter } from "./homeDisputes";
import { HomeGatewayFundingAdapter } from "./homeGateway";
import { RefundReserveAdapter, type RefundReservePair } from "./refundReserve";

export { ForeignGatewayTreasuryAdapter } from "./foreignGateway";
export { HomeGatewayFundingAdapter, unwrapTx, type DepositMethod } from "./homeGateway";
export { ForeignDisputeGatewayAdapter } from "./foreignDisputes";
export { HomeDisputeGatewayAdapter } from "./homeDisputes";
export {
  CREATE_RECEIVED_DISPUTE_SELECTOR,
  DISPUTE_RECEIVED_EVENT,
  checkCreateMessage,
  computeDisputeHash,
  decodeDisputeMessage,
  encodeDisputeMessage,
} from "./disputeMessage";
export { decodeRevert, describeRevert, readRevertSuffix, type DecodedRevert, type RevertSuffix } from "./revert";
export { checkGatewayVersions, ONE_STEP_GATEWAY_VERSION, readGatewayVersion } from "./versionGate";
export { RefundReserveAdapter, type RefundReservePair } from "./refundReserve";

/** Refill lane: ForeignGateway treasury and HomeGateway funding adapters over the compiled contracts. */
export const createGatewayAdapters: CreateGatewayAdapters = (ports) => {
  const treasuries = new Map<string, ForeignGatewayTreasury>();
  const homeGateways = new Map<string, HomeGatewayFunding>();
  for (const pair of ports.config.topology.pairs) {
    const foreign = ports.chains.get(pair.foreignChainId);
    const home = ports.chains.get(pair.homeChainId);
    if (!foreign || !home) throw new Error(`pair ${pair.id}: no chain client for one of its chains`);
    treasuries.set(
      pair.id,
      new ForeignGatewayTreasuryAdapter(pair.id, foreign, pair.foreignGateway, pair.collectedAssets, ports.signer)
    );
    homeGateways.set(pair.id, new HomeGatewayFundingAdapter(pair.id, home, pair.homeGateway));
  }
  return { treasuries, homeGateways };
};

/**
 * Dispute lane: the HomeGateway and ForeignGateway dispute adapters of every pair. No chain I/O here: the commands
 * that build every lane over inert ports (`status`, `reconcile`, `close-operation`) must not touch a chain.
 */
export function createDisputeGateways(ports: Pick<CorePorts, "config" | "chains">): DisputeGateways {
  const home = new Map<string, HomeDisputeGateway>();
  const foreign = new Map<string, ForeignDisputeGateway>();
  for (const pair of ports.config.topology.pairs) {
    const foreignChain = ports.chains.get(pair.foreignChainId);
    const homeChain = ports.chains.get(pair.homeChainId);
    if (!foreignChain || !homeChain) throw new Error(`pair ${pair.id}: no chain client for one of its chains`);
    home.set(pair.id, new HomeDisputeGatewayAdapter(pair.id, homeChain, pair.homeGateway));
    foreign.set(pair.id, new ForeignDisputeGatewayAdapter(pair.id, foreignChain, pair.foreignGateway));
  }
  return { home, foreign };
}

/**
 * The refund reserve of every pair, over the dispute gateways and the journal's probe cursor. Only the refill
 * reads it: the reporter lane's `balances()` is left as it was. It confirms at the depth of the pair's probe (the
 * dispute lane's `confirmations`, else the foreign chain's). No chain I/O here.
 */
export const createRefundReserve: CreateRefundReserve = (ports, { gateways }) => {
  const pairs = new Map<string, RefundReservePair>();
  for (const pair of ports.config.topology.pairs) {
    const home = gateways.home.get(pair.id);
    const foreign = gateways.foreign.get(pair.id);
    const foreignChain = ports.chains.get(pair.foreignChainId);
    const homeChain = ports.chains.get(pair.homeChainId);
    if (!home || !foreign) throw new Error(`refund reserve: no dispute gateways for ${pair.id}`);
    if (!foreignChain || !homeChain) throw new Error(`refund reserve: no chain client for one of ${pair.id}'s chains`);
    const confirmations =
      ports.config.dispute.pairs[pair.id]?.confirmations ??
      ports.config.topology.chains.find((chain) => chain.id === pair.foreignChainId)?.confirmations ??
      1;
    pairs.set(pair.id, { home, foreign, foreignChain, homeChain, foreignGateway: pair.foreignGateway, confirmations });
  }
  return new RefundReserveAdapter({
    journal: ports.journal,
    pairs,
    supportedVersions: acceptedGatewayVersions(ports.config.dispute),
  });
};
