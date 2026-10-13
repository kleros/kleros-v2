import type { Address, RulingAction } from "../data";

/** What the Track page knows about `KlerosCoreRuler.rulers(HomeGateway)`. */
export type RulerRead = { kind: "loading" } | { kind: "known"; address: Address } | { kind: "failed" };

/**
 * Whether the ruling panel is offered. Devnet: whenever the action exists (the test wallet's demo decision). Mainnet:
 * only to the connected account that is the ruler; failing closed while the ruler is unknown, for a disconnected
 * account and when there is no action.
 */
export function rulingOffered(args: {
  action: Pick<RulingAction, "kind"> | undefined;
  account: Address | null;
  ruler: RulerRead;
}): boolean {
  const { action, account, ruler } = args;
  if (!action) return false;
  if (action.kind === "devnet") return true;
  return account !== null && ruler.kind === "known" && ruler.address.toLowerCase() === account.toLowerCase();
}
