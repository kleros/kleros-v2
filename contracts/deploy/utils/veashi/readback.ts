import { Contract, getAddress, Interface, isHexString, Provider } from "ethers";
import { GatewayLightbulb__factory } from "../../../typechain-types";
import type { ForeignGateway, HomeGateway, KlerosCoreRuler } from "../../../typechain-types";
import { DEPLOYMENT_NAMES, lightbulbExtraData, VEASHI_TAGS } from "./network";
import type { VeashiParameters } from "./parameters";

/**
 * Read-back of the deployed Veashi gateways: what each gateway stores, compared with the parameter
 * set and with the other gateway. The two oracle lists must mirror each other, same IDs in the same order: the home
 * oracle i's inbound adapter is the foreign oracle i's outbound adapter and the other way round. Nothing enforces it
 * on-chain, and a mismatch makes `onMessage` revert on the other chain. The HomeGateway's `minThreshold` must not
 * exceed the ForeignGateway's either (nothing enforces it on-chain).
 */

export interface OracleSnapshot {
  outboundReporter: string;
  outboundAdapter: string;
  inboundAdapter: string;
}

export interface ForeignSnapshot {
  address: string;
  governor: string;
  keeper: string;
  homeChainId: bigint;
  homeGateway: string;
  yaho: string;
  yaru: string;
  oracles: Array<OracleSnapshot & { enabled: boolean }>;
  defaultOracleIds: bigint[];
  defaultThreshold: bigint;
  minThreshold: bigint;
  feeForJuror: bigint;
  bridgingCosts: bigint[];
  usdc: { accepted: boolean; rateInEth: bigint; rateDecimals: bigint };
  homeNativeRate: bigint;
  /**
   * `arbitrationCost(bytes)` for the Lightbulb's extraData, or why it reverts: a court without a mirrored juror fee
   * reverts `CourtNotSupported`, and so does every `createDispute` the Lightbulb makes.
   */
  lightbulbCost: { cost: bigint } | { error: string };
}

export interface HomeSnapshot {
  address: string;
  governor: string;
  arbitrator: string;
  foreignChainId: bigint;
  foreignGateway: string;
  yaho: string;
  yaru: string;
  oracles: OracleSnapshot[];
  minThreshold: bigint;
  creationTimeout: bigint;
}

const same = (a: string, b: string) => getAddress(a) === getAddress(b);

export type GatewayName = "ForeignGateway" | "HomeGateway";

/**
 * The `version()` of each gateway these scripts deploy (`version` in ForeignGateway.sol and HomeGateway.sol). A step
 * reads it back from the gateway it deployed, and step 3 requires it from both gateways before any transaction.
 */
export const FOREIGN_GATEWAY_VERSION = "0.9.0";
export const HOME_GATEWAY_VERSION = "0.9.3";
const DEPLOYED_VERSIONS: Readonly<Record<GatewayName, string>> = {
  ForeignGateway: FOREIGN_GATEWAY_VERSION,
  HomeGateway: HOME_GATEWAY_VERSION,
};
const RECORD_NAMES: Readonly<Record<GatewayName, string>> = {
  ForeignGateway: DEPLOYMENT_NAMES.foreignGateway,
  HomeGateway: DEPLOYMENT_NAMES.homeGateway,
};
const DEPLOY_STEPS: Readonly<Record<GatewayName, string>> = {
  ForeignGateway: `step 1 (${VEASHI_TAGS.foreign})`,
  HomeGateway: `step 2 (${VEASHI_TAGS.home})`,
};
/**
 * A getter each gateway has and the other has not. Both answer `version()` "0.9.0", so a record of one that points at
 * the other passes the version check: it is refused here, before a transaction or an upgrade in place is proposed.
 */
const OWN_GETTERS: Readonly<Record<GatewayName, string>> = {
  ForeignGateway: "homeChainID",
  HomeGateway: "foreignChainID",
};

/**
 * The versions of a recorded gateway these scripts accept before any transaction: the two-step gateways. The 0.9.0
 * HomeGateway has the storage layout, functions and messages of the 0.9.3 one (0.9.3 changes only the events of a
 * dispute creation), so it may be upgraded in place to it. The live one-step gateways answer "0.8.0": the scripts never
 * send them a transaction, and a proxy is never upgraded in place from them (contracts/README.md, "Veashi gateways").
 */
export const SUPPORTED_GATEWAY_VERSIONS: Readonly<Record<GatewayName, readonly string[]>> = {
  ForeignGateway: [FOREIGN_GATEWAY_VERSION],
  HomeGateway: ["0.9.0", HOME_GATEWAY_VERSION],
};

const VERSION_ABI = ["function version() view returns (string)"];

async function versionProblems(
  name: GatewayName,
  address: string,
  provider: Provider,
  deployed: boolean
): Promise<string[]> {
  if ((await provider.getCode(address)) === "0x") return [`${name} ${address} has no code`];
  let version: string;
  try {
    version = await new Contract(address, VERSION_ABI, provider).version();
  } catch (error) {
    return [`${name} ${address}: version() fails (${(error as { shortMessage?: string }).shortMessage ?? error})`];
  }
  const supported = SUPPORTED_GATEWAY_VERSIONS[name];
  if (!supported.includes(version)) {
    return [
      `${name} ${address} is version ${version}, expected ${supported.join(" or ")}: a gateway of another version is ` +
        "never upgraded in place or configured by these scripts; move its records out of deployments/",
    ];
  }
  const getter = OWN_GETTERS[name];
  try {
    await new Contract(address, [`function ${getter}() view returns (uint256)`], provider)[getter]();
  } catch (error) {
    const reason = (error as { shortMessage?: string }).shortMessage ?? error;
    return [
      `${name} ${address} answers version() ${version} but not ${getter}(): it is no ${name}; move its records out ` +
        `of deployments/ (${getter}() fails: ${reason}; after an RPC error, run the step again instead)`,
    ];
  }
  const expected = DEPLOYED_VERSIONS[name];
  if (!deployed || version === expected) return [];
  // Only a recorded HomeGateway gets here (0.9.0): until step 2 of this build has run, its recorded implementation is
  // the 0.9.0 one, and an upgrade to it would change nothing.
  return [
    `${name} ${address} is version ${version}, expected ${expected}: its proxy still runs an earlier implementation, ` +
      "which hardhat-deploy cannot upgrade (its upgradeToAndCall calls initialize, which reverts once the proxy is " +
      `initialized). Run ${DEPLOY_STEPS[name]} of this build until the ${RECORD_NAMES[name]}_Implementation record ` +
      `answers version() ${expected} (the step deploys and records it, then its upgrade reverts); the governor then ` +
      "calls upgradeToAndCall(<that address>, 0x) on this proxy, and the steps run again",
  ];
}

/**
 * Why the recorded gateway at `address` is not one these scripts may touch, or nothing: its `version()` must be one of
 * `SUPPORTED_GATEWAY_VERSIONS` for its contract, and it must answer its own getter (`OWN_GETTERS`). Fails closed: no
 * code, or a `version()` or getter that reverts or does not decode, is a problem.
 */
export async function gatewayVersionProblems(
  name: GatewayName,
  address: string,
  provider: Provider
): Promise<string[]> {
  return versionProblems(name, address, provider, false);
}

/**
 * `gatewayVersionProblems`, and then the version these scripts deploy for its contract (`FOREIGN_GATEWAY_VERSION`,
 * `HOME_GATEWAY_VERSION`): the read-back of a gateway a step deployed or upgraded, and step 3's check of both gateways.
 */
export async function deployedGatewayVersionProblems(
  name: GatewayName,
  address: string,
  provider: Provider
): Promise<string[]> {
  return versionProblems(name, address, provider, true);
}

/** What the deployed GatewayLightbulb was built with; all of it is fixed at construction. */
export interface LightbulbSnapshot {
  address: string;
  gateway: string;
  arbitratorExtraData: string;
  templateId: bigint;
  templateUri: string;
}

/** Reads the GatewayLightbulb at `address`; throws when it has no code. */
export async function readLightbulb(address: string, provider: Provider): Promise<LightbulbSnapshot> {
  if ((await provider.getCode(address)) === "0x") throw new Error(`Veashi: GatewayLightbulb ${address} has no code`);
  const lightbulb = GatewayLightbulb__factory.connect(address, provider);
  return {
    address: getAddress(address),
    gateway: await lightbulb.gateway(),
    arbitratorExtraData: await lightbulb.arbitratorExtraData(),
    templateId: await lightbulb.templateId(),
    templateUri: await lightbulb.templateUri(),
  };
}

/**
 * The GatewayLightbulb against the parameter set and the ForeignGateway it must call. Step 1 deploys it through
 * `getContractOrDeploy`, which reuses any existing record without comparing its constructor arguments, so a record
 * left from an earlier deploy (the 0.8.0 one-step gateway's, or another court or template) is caught here or nowhere.
 * Its `arbitratorExtraData` equal to `lightbulbExtraData(p)` also makes the ForeignGateway read-back's `lightbulbCost`
 * the cost of the Lightbulb's own disputes.
 */
export function lightbulbProblems(s: LightbulbSnapshot, p: VeashiParameters, expected: { gateway: string }): string[] {
  const problems: string[] = [];
  const check = (ok: boolean, message: string) => ok || problems.push(`GatewayLightbulb ${s.address}: ${message}`);
  check(
    same(s.gateway, expected.gateway),
    `gateway ${s.gateway}, expected the ForeignGateway ${expected.gateway} (an earlier deploy's Lightbulb: move its ` +
      "record out of deployments/ with the gateway records)"
  );
  const extraData = lightbulbExtraData(p);
  check(
    s.arbitratorExtraData.toLowerCase() === extraData.toLowerCase(),
    `arbitratorExtraData ${s.arbitratorExtraData}, expected ${extraData} (court ${p.court.id}, ${p.court.minJurors} jurors)`
  );
  check(s.templateId === p.lightbulb.templateId, `templateId ${s.templateId}, expected ${p.lightbulb.templateId}`);
  check(
    s.templateUri === p.lightbulb.templateUri,
    `templateUri ${JSON.stringify(s.templateUri)}, expected ${JSON.stringify(p.lightbulb.templateUri)}`
  );
  return problems;
}

export async function readForeignGateway(gateway: ForeignGateway, p: VeashiParameters): Promise<ForeignSnapshot> {
  const count = Number(await gateway.oracleCount());
  const oracles: ForeignSnapshot["oracles"] = [];
  const bridgingCosts: bigint[] = [];
  for (let id = 0; id < count; id++) {
    const oracle = await gateway.oracles(id);
    oracles.push({
      outboundReporter: oracle.outboundReporter,
      outboundAdapter: oracle.outboundAdapter,
      inboundAdapter: oracle.inboundAdapter,
      enabled: oracle.enabled,
    });
    bridgingCosts.push(await gateway.oracleBridgingCost(id));
  }
  const defaults = await gateway.getDefaultOracles();
  const usdc = await gateway.currencyRates(p.usdc.address);
  let lightbulbCost: ForeignSnapshot["lightbulbCost"];
  try {
    lightbulbCost = { cost: await gateway["arbitrationCost(bytes)"](lightbulbExtraData(p)) };
  } catch (error) {
    lightbulbCost = { error: revertReason(error, gateway.interface) };
  }
  return {
    address: await gateway.getAddress(),
    governor: await gateway.governor(),
    keeper: await gateway.keeper(),
    homeChainId: await gateway.homeChainID(),
    homeGateway: await gateway.homeGateway(),
    yaho: await gateway.yaho(),
    yaru: await gateway.yaru(),
    oracles,
    defaultOracleIds: [...defaults.oracleIDs],
    defaultThreshold: defaults.threshold,
    minThreshold: await gateway.minThreshold(),
    feeForJuror: await gateway.feeForJuror(p.court.id),
    bridgingCosts,
    usdc: {
      accepted: usdc.feePaymentAccepted,
      rateInEth: usdc.rateInEth,
      rateDecimals: usdc.rateDecimals,
    },
    homeNativeRate: await gateway.homeNativeRate(),
    lightbulbCost,
  };
}

/**
 * A call's revert as `Name(args)` when the ABI decodes it (ethers' decoded `revert` from an RPC, or the raw `data` the
 * in-process hardhat network attaches), else the error's own message.
 */
function revertReason(error: unknown, abi: Interface): string {
  const e = error as { revert?: { name: string; args: unknown[] }; data?: unknown; shortMessage?: string };
  const format = (name: string, args: ArrayLike<unknown>) => `${name}(${Array.from(args).map(String).join(", ")})`;
  if (e.revert) return format(e.revert.name, e.revert.args);
  if (typeof e.data === "string" && isHexString(e.data) && e.data.length >= 10) {
    const parsed = abi.parseError(e.data);
    if (parsed) return format(parsed.name, parsed.args);
  }
  return e.shortMessage ?? (error instanceof Error ? error.message : String(error));
}

export async function readHomeGateway(gateway: HomeGateway): Promise<HomeSnapshot> {
  const count = Number(await gateway.oracleCount());
  const oracles: OracleSnapshot[] = [];
  for (let id = 0; id < count; id++) {
    const oracle = await gateway.oracles(id);
    oracles.push({
      outboundReporter: oracle.outboundReporter,
      outboundAdapter: oracle.outboundAdapter,
      inboundAdapter: oracle.inboundAdapter,
    });
  }
  return {
    address: await gateway.getAddress(),
    governor: await gateway.governor(),
    arbitrator: await gateway.arbitrator(),
    foreignChainId: await gateway.foreignChainID(),
    foreignGateway: await gateway.foreignGateway(),
    yaho: await gateway.yaho(),
    yaru: await gateway.yaru(),
    oracles,
    minThreshold: await gateway.minThreshold(),
    creationTimeout: await gateway.creationTimeout(),
  };
}

function checkOracleAddresses(
  problems: string[],
  label: string,
  actual: OracleSnapshot[],
  expected: VeashiParameters["addresses"]["foreign"]["oracles"]
): void {
  if (actual.length !== expected.length)
    problems.push(`${label}: ${actual.length} oracles, expected ${expected.length}`);
  expected.forEach((want, id) => {
    const have = actual[id];
    if (!have) return;
    for (const field of ["outboundReporter", "outboundAdapter", "inboundAdapter"] as const) {
      if (!same(have[field], want[field])) {
        problems.push(`${label} oracle ${id}: ${field} ${have[field]}, expected ${want[field]}`);
      }
    }
  });
}

/** The ForeignGateway against the parameter set. `homeGateway` is the expected HomeGateway (once configured). */
export function foreignProblems(
  s: ForeignSnapshot,
  p: VeashiParameters,
  expected: { governor: string; homeGateway: string }
): string[] {
  const problems: string[] = [];
  const check = (ok: boolean, message: string) => ok || problems.push(`ForeignGateway: ${message}`);
  check(same(s.governor, expected.governor), `governor ${s.governor}, expected ${expected.governor}`);
  check(same(s.keeper, p.keeper), `keeper ${s.keeper}, expected ${p.keeper}`);
  check(same(s.homeGateway, expected.homeGateway), `homeGateway ${s.homeGateway}, expected ${expected.homeGateway}`);
  check(s.homeChainId === BigInt(p.homeChainId), `homeChainID ${s.homeChainId}, expected ${p.homeChainId}`);
  check(same(s.yaho, p.addresses.foreign.yaho), `yaho ${s.yaho}, expected ${p.addresses.foreign.yaho}`);
  check(same(s.yaru, p.addresses.foreign.yaru), `yaru ${s.yaru}, expected ${p.addresses.foreign.yaru}`);
  checkOracleAddresses(problems, "ForeignGateway", s.oracles, p.addresses.foreign.oracles);
  s.oracles.forEach((o, id) => check(o.enabled, `oracle ${id} is disabled`));
  const ids = s.defaultOracleIds.map(Number);
  check(
    ids.join(",") === p.defaultOracleIds.join(",") && s.defaultThreshold === BigInt(p.defaultThreshold),
    `default oracles [${ids}] threshold ${s.defaultThreshold}, expected [${p.defaultOracleIds}] threshold ${p.defaultThreshold}`
  );
  check(
    s.minThreshold === BigInt(p.minThreshold.foreign),
    `minThreshold ${s.minThreshold}, expected ${p.minThreshold.foreign}`
  );
  check(
    s.feeForJuror === p.court.feeForJuror,
    `feeForJuror(${p.court.id}) ${s.feeForJuror}, expected ${p.court.feeForJuror}`
  );
  if ("error" in s.lightbulbCost) {
    check(
      false,
      `arbitrationCost(Lightbulb extraData) reverts ${s.lightbulbCost.error}: the court ${p.court.id} needs its juror fee (changeCourtJurorFee)`
    );
  } else {
    const bridging = p.oracles
      .filter((o) => p.defaultOracleIds.includes(o.id))
      .reduce((sum, o) => sum + o.bridgingCost, 0n);
    const expected = (p.court.feeForJuror * p.court.minJurors * p.homeNativeRate) / 10n ** 18n + bridging;
    check(
      s.lightbulbCost.cost === expected,
      `arbitrationCost(Lightbulb extraData) ${s.lightbulbCost.cost}, expected ${expected} (juror fees plus the default oracles' bridging costs)`
    );
  }
  p.oracles.forEach((o) =>
    check(
      s.bridgingCosts[o.id] === o.bridgingCost,
      `bridging cost of oracle ${o.id} ${s.bridgingCosts[o.id]}, expected ${o.bridgingCost}`
    )
  );
  check(s.usdc.accepted, `USDC ${p.usdc.address} is not accepted`);
  // The keeper (the bot) moves the USDC rate after launch: the parameter is only its initial value.
  check(
    s.usdc.rateInEth > 0n && s.usdc.rateDecimals === BigInt(p.usdc.rateDecimals),
    `USDC rate ${s.usdc.rateInEth}/10^${s.usdc.rateDecimals}, expected a non-zero rate with ${p.usdc.rateDecimals} decimals`
  );
  check(s.homeNativeRate === p.homeNativeRate, `homeNativeRate ${s.homeNativeRate}, expected ${p.homeNativeRate}`);
  return problems;
}

/** The HomeGateway against the parameter set. */
export function homeProblems(
  s: HomeSnapshot,
  p: VeashiParameters,
  expected: { governor: string; arbitrator: string; foreignGateway: string }
): string[] {
  const problems: string[] = [];
  const check = (ok: boolean, message: string) => ok || problems.push(`HomeGateway: ${message}`);
  check(same(s.governor, expected.governor), `governor ${s.governor}, expected ${expected.governor}`);
  check(same(s.arbitrator, expected.arbitrator), `arbitrator ${s.arbitrator}, expected ${expected.arbitrator}`);
  check(
    same(s.foreignGateway, expected.foreignGateway),
    `foreignGateway ${s.foreignGateway}, expected ${expected.foreignGateway}`
  );
  check(
    s.foreignChainId === BigInt(p.foreignChainId),
    `foreignChainID ${s.foreignChainId}, expected ${p.foreignChainId}`
  );
  check(same(s.yaho, p.addresses.home.yaho), `yaho ${s.yaho}, expected ${p.addresses.home.yaho}`);
  check(same(s.yaru, p.addresses.home.yaru), `yaru ${s.yaru}, expected ${p.addresses.home.yaru}`);
  checkOracleAddresses(problems, "HomeGateway", s.oracles, p.addresses.home.oracles);
  check(
    s.minThreshold === BigInt(p.minThreshold.home),
    `minThreshold ${s.minThreshold}, expected ${p.minThreshold.home}`
  );
  check(s.creationTimeout === p.creationTimeout, `creationTimeout ${s.creationTimeout}, expected ${p.creationTimeout}`);
  return problems;
}

/**
 * The two gateways against each other: they name each other, their oracle lists mirror (same IDs, same order), and
 * the HomeGateway's `minThreshold` is at most the ForeignGateway's.
 */
export function mirrorProblems(foreign: ForeignSnapshot, home: HomeSnapshot): string[] {
  const problems: string[] = [];
  if (!same(foreign.homeGateway, home.address)) {
    problems.push(`ForeignGateway.homeGateway ${foreign.homeGateway} is not the HomeGateway ${home.address}`);
  }
  if (!same(home.foreignGateway, foreign.address)) {
    problems.push(`HomeGateway.foreignGateway ${home.foreignGateway} is not the ForeignGateway ${foreign.address}`);
  }
  if (home.minThreshold > foreign.minThreshold) {
    problems.push(
      `HomeGateway.minThreshold ${home.minThreshold} is above ForeignGateway.minThreshold ${foreign.minThreshold}: ` +
        "a dispute relayed with a threshold in between would never be delivered"
    );
  }
  if (foreign.oracles.length !== home.oracles.length) {
    problems.push(`oracle count: ForeignGateway ${foreign.oracles.length}, HomeGateway ${home.oracles.length}`);
  }
  const count = Math.min(foreign.oracles.length, home.oracles.length);
  for (let id = 0; id < count; id++) {
    const [f, h] = [foreign.oracles[id], home.oracles[id]];
    if (!same(h.inboundAdapter, f.outboundAdapter)) {
      problems.push(
        `oracle ${id}: HomeGateway inbound adapter ${h.inboundAdapter} != ForeignGateway outbound ${f.outboundAdapter}`
      );
    }
    if (!same(h.outboundAdapter, f.inboundAdapter)) {
      problems.push(
        `oracle ${id}: HomeGateway outbound adapter ${h.outboundAdapter} != ForeignGateway inbound ${f.inboundAdapter}`
      );
    }
  }
  return problems;
}

/** KlerosCoreRuler mode for the HomeGateway: manual (1), with `ruler` as its ruler. */
export async function rulerProblems(
  ruler: KlerosCoreRuler,
  homeGateway: string,
  rulerAccount: string
): Promise<string[]> {
  const problems: string[] = [];
  const current = await ruler.rulers(homeGateway);
  if (!same(current, rulerAccount)) problems.push(`ruler of the HomeGateway is ${current}, expected ${rulerAccount}`);
  const mode = (await ruler.settings(homeGateway)).rulingMode;
  if (mode !== 1n) problems.push(`ruling mode of the HomeGateway is ${mode}, expected manual (1)`);
  return problems;
}

export function assertNoProblems(what: string, problems: string[]): void {
  if (problems.length > 0) throw new Error(`Veashi read-back failed (${what}):\n  - ${problems.join("\n  - ")}`);
}
