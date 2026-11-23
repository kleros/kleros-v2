import type { Loop } from "../domain";
import type { CorePorts } from "./core";
import type { DisputeGateways } from "./disputes";
import type { GatewayAdapters } from "./gateway";
import type { PriceOracle } from "./prices";
import type { RefundReserve } from "./refund";
import type { RouteProvider } from "./routing";
import type { Transfers } from "./transfers";

/**
 * The composition contract between lanes. `src/main.ts` wires these in this order; each lane exports its
 * factory from its `index.ts` with exactly this type, and the stubs committed with the seed keep the wiring
 * compiling before a lane delivers.
 */
export interface Platform {
  ports: CorePorts;
  /** `argv`: `start` | `status` | `reconcile`. Resolves with the process exit code. */
  run(loops: Loop[], argv: string[]): Promise<number>;
}

/** `argv` is the command (`start` | `status` | `reconcile`), so `status` can open the journal read-only. */
export type CreatePlatform = (env: NodeJS.ProcessEnv, argv: string[]) => Promise<Platform>;
export type CreatePriceOracle = (ports: CorePorts) => PriceOracle;
export type CreateGatewayAdapters = (ports: CorePorts) => GatewayAdapters;
export type CreateRouteProvider = (ports: CorePorts, deps: { priceOracle: PriceOracle }) => RouteProvider;
export type CreateTransfers = (
  ports: CorePorts,
  deps: { routeProvider: RouteProvider; priceOracle: PriceOracle }
) => Transfers;
/** The refund reserve (R9) over the dispute gateways; the refill alone reads it, never the reporter lane. */
export type CreateRefundReserve = (ports: CorePorts, deps: { gateways: DisputeGateways }) => RefundReserve;
export type CreateRefillLoops = (
  ports: CorePorts,
  deps: { gateways: GatewayAdapters; transfers: Transfers; priceOracle: PriceOracle; refundReserve: RefundReserve }
) => Loop[];
export type CreateReporterLoops = (
  ports: CorePorts,
  deps: { gateways: GatewayAdapters; transfers: Transfers; routeProvider: RouteProvider }
) => Loop[];
export type CreateRatesLoops = (ports: CorePorts, deps: { priceOracle: PriceOracle }) => Loop[];
export type CreateDisputeLoops = (ports: CorePorts, deps: { gateways: DisputeGateways }) => Loop[];
