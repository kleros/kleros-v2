import type { AppConfig } from "../config/schema";
import type { Address } from "../domain";
import type { ChainClients } from "./chain";
import type { Clock } from "./clock";
import type { TxExecutor } from "./executor";
import type { Journal } from "./journal";
import type { Liveness } from "./liveness";
import type { Logger } from "./logger";
import type { Notifier } from "./notifier";

/** What the platform provides to every loop. */
export interface CorePorts {
  config: AppConfig;
  logger: Logger;
  clock: Clock;
  journal: Journal;
  chains: ChainClients;
  executor: TxExecutor;
  notifier: Notifier;
  /** Where a part reports that it has stopped doing its job (`Liveness`); `/healthz` answers 503 while one holds. */
  liveness: Liveness;
  /** The balancer EOA, the same address on every chain. */
  signer: Address;
  /** HTTP for LI.FI, price providers and notification adapters. Tests inject it; the fakes refuse the network. */
  fetch: typeof globalThis.fetch;
}
