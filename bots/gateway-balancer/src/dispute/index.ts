import type { CreateDisputeLoops } from "../ports";
import { acceptedGatewayVersions } from "./config";
import { DisputeLane } from "./loop";

export { classify, DISPUTE_CLASSES, type CallOutcome, type Classification, type DisputeClass } from "./classify";
export { acceptedGatewayVersions, disputeConfigSchema, type DisputeConfig, type PairDisputeConfig } from "./config";
export { bufferedGas, DisputeLane, MAX_RECHECKS, submitKey } from "./loop";
export { factStage, nextStage } from "./stage";

/**
 * Dispute lane: two loops per pair listed under `dispute.pairs` with `enabled: true`
 * (`dispute:<pair>:home` and `dispute:<pair>:foreign`), sharing one `DisputeLane`. A pair not listed, or disabled, gets
 * no loop and no chain I/O; nothing here reads a chain (the version gate is read on the first tick).
 */
export const createDisputeLoops: CreateDisputeLoops = (ports, { gateways }) => {
  const config = ports.config.dispute;
  const { chains, pairs } = ports.config.topology;
  for (const pairId of Object.keys(config.pairs)) {
    if (!pairs.some((pair) => pair.id === pairId)) throw new Error(`dispute.pairs: unknown pair ${pairId}`);
  }
  return pairs.flatMap((pair) => {
    const pairConfig = config.pairs[pair.id];
    if (!pairConfig?.enabled) return [];
    const home = gateways.home.get(pair.id);
    const foreign = gateways.foreign.get(pair.id);
    if (!home || !foreign) throw new Error(`dispute: no dispute gateways for ${pair.id}`);
    const homeChain = ports.chains.get(pair.homeChainId);
    const foreignChain = ports.chains.get(pair.foreignChainId);
    if (!homeChain || !foreignChain) throw new Error(`dispute: no chain client for one of ${pair.id}'s chains`);
    const confirmationsOf = (chainId: number) =>
      pairConfig.confirmations ?? chains.find((chain) => chain.id === chainId)?.confirmations ?? 1;
    const lane = new DisputeLane(ports, {
      pair,
      config: pairConfig,
      supportedVersions: acceptedGatewayVersions(config),
      versionRecheckMs: config.versionRecheckMs,
      // Creation-failure guard c: the reporter routes that can serve this pair's home reporters (the ruling leg's).
      homeRoutes: ports.config.topology.routes.filter(
        (route) => route.pairId === pair.id && route.chainId === pair.homeChainId
      ),
      home,
      foreign,
      homeChain,
      foreignChain,
      homeConfirmations: confirmationsOf(pair.homeChainId),
      foreignConfirmations: confirmationsOf(pair.foreignChainId),
      gasLimitBufferPercent: ports.config.platform.executor.gasLimitBufferPercent,
      failingAfterMs: ports.config.platform.schedule.failingAfterMs,
    });
    return [lane.foreignLoop, lane.homeLoop];
  });
};
