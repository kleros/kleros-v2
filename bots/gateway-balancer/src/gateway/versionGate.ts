import type { Abi } from "viem";
import type { Address } from "../domain";
import type { AcceptedGatewayVersions, ChainClient, GatewayVersionGate } from "../ports";
import { errorText, readRevertSuffix } from "./revert";

/** The one-step gateways' `version()`: they have no `pendingRefunds` and no refund path, so nothing is owed. */
export const ONE_STEP_GATEWAY_VERSION = "0.8.0";

/**
 * What viem's `readContract` throws when the node answered `version()` without a revert but the answer is no
 * `string` (ContractFunctionZeroDataError, PositionOutOfBoundsError, AbiDecodingDataSizeTooSmallError), as
 * `ChainClient` passes it on: viem's whole short message, nothing else. Such an answer is the same on every read: a
 * contract whose fallback does not revert (a proxy with no handler set) returns no data, another contract returns
 * something that is no ABI string. Anchored at both ends, so an RPC error that merely mentions one never matches.
 */
const NOT_A_STRING_ANSWER: readonly RegExp[] = [
  /^The contract function "version" returned no data \("0x"\)\.$/,
  /^Position `[^`]+` is out of bounds \(`0 < position < \d+`\)\.$/,
  /^Data size of \d+ bytes is too small for given parameters\.$/,
];

/**
 * `version()` of a gateway; null when there is no such version:
 * - the call reverts (a contract without `version()`);
 * - there is no contract at the address;
 * - the node answers without a revert, but with no data or data that does not decode as a string
 *   (`NOT_A_STRING_ANSWER`): not a gateway either.
 * Any other failure (an RPC, transport or timeout error, or a client that hands back a decoded value that is not a
 * string) is thrown, so it is never taken for a version or for the absence of one.
 */
export async function readGatewayVersion(chain: ChainClient, address: Address, abi: Abi): Promise<string | null> {
  try {
    const version = await chain.readContract<unknown>({ address, abi, functionName: "version" });
    if (typeof version !== "string") throw new Error(`version() of ${address} returned ${typeof version}`);
    return version;
  } catch (error) {
    const text = errorText(error);
    if (readRevertSuffix(text) !== null) return null;
    if ((await chain.getCode(address)) === "0x") return null;
    if (NOT_A_STRING_ANSWER.some((pattern) => pattern.test(text))) return null;
    throw error;
  }
}

/**
 * The version gate of a pair: each gateway must report a version accepted from it (`acceptedGatewayVersions`:
 * `dispute.supportedGatewayVersions` from both, `dispute.supportedHomeGatewayVersions` from the HomeGateway only).
 * A one-step `ONE_STEP_GATEWAY_VERSION` gateway pairs only with another one, whatever the lists accept: its
 * counterpart of another version has none of the one-step contract's functions. A read that fails is `unreadable`,
 * never `unsupported`: an RPC outage must not disable the lane and raise the mismatch alert. The home gateway is read
 * first, then the foreign one.
 */
export async function checkGatewayVersions(
  home: { version(): Promise<string | null> },
  foreign: { version(): Promise<string | null> },
  accepted: AcceptedGatewayVersions
): Promise<GatewayVersionGate> {
  let homeVersion: string | null;
  let foreignVersion: string | null;
  try {
    homeVersion = await home.version();
    foreignVersion = await foreign.version();
  } catch (error) {
    return { status: "unreadable", detail: `version() could not be read: ${errorText(error)}` };
  }
  const known = (version: string | null, list: readonly string[]) => version !== null && list.includes(version);
  const listedEach = known(homeVersion, accepted.home) && known(foreignVersion, accepted.foreign);
  const mixesOneStep = (homeVersion === ONE_STEP_GATEWAY_VERSION) !== (foreignVersion === ONE_STEP_GATEWAY_VERSION);
  if (listedEach && !mixesOneStep) return { status: "supported", home: homeVersion!, foreign: foreignVersion! };
  const shown = (version: string | null) => (version === null ? "none" : JSON.stringify(version));
  const listed = (list: readonly string[]) => list.map((version) => JSON.stringify(version)).join(" or ") || "none";
  const oneStep = JSON.stringify(ONE_STEP_GATEWAY_VERSION);
  return {
    status: "unsupported",
    home: homeVersion,
    foreign: foreignVersion,
    detail:
      `HomeGateway version ${shown(homeVersion)}, ForeignGateway version ${shown(foreignVersion)}; ` +
      `supported: HomeGateway ${listed(accepted.home)}, ForeignGateway ${listed(accepted.foreign)}` +
      (listedEach ? `; a ${oneStep} gateway pairs only with another ${oneStep} one` : ""),
  };
}
