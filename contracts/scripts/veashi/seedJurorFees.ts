/**
 * Seeds the Veashi ForeignGateway's juror fees with one overpaid dispute, so the gateway balancer bot's refill path
 * (withdraw on Base, LI.FI to Arbitrum, deposit on the HomeGateway) runs during the mainnet test (decisions [O5],
 * [O13]). The overpayment over the bridging cost of the default oracles becomes juror fees (`_createDispute`), which
 * the bot sweeps once they reach its economic minimum. Run from the repository root:
 *
 *   VEASHI_SEED_AMOUNT_ETH=0.004 \
 *     yarn workspace @kleros/kleros-v2-contracts hardhat run --network base scripts/veashi/seedJurorFees.ts
 *   VEASHI_SEED_TOKEN=usdc VEASHI_SEED_AMOUNT_USDC=10 \
 *     yarn workspace @kleros/kleros-v2-contracts hardhat run --network base scripts/veashi/seedJurorFees.ts
 *
 * The signer (`PRIVATE_KEY`) calls `createDispute(2, abi.encode(1, 3))` itself, with the default oracles. The script
 * never relays the dispute, and nobody else can (the dispute hash includes the creator). Relayed, it would cost the
 * HomeGateway a case whose outcome never lands on Base: `onMessage` only records the ruling (or the creation failure),
 * and `executeRuling` then calls `rule` (or `onDisputeCreationFailed`) on the arbitrable, which reverts forever for an
 * EOA, so a refund could never be claimed either. Never call `relayDispute` for it. Unrelayed, it never owes a refund:
 * its whole overpayment stays juror fees.
 *
 * Guards, in this order: the network (`base`, or the in-process `hardhat` of the tests) before any read or signer
 * lookup; the amount (from the environment only, at most `SEED_CAPS`); then, after reading the gateway, an amount at or
 * below `arbitrationCost(extraData)` or whose juror-fee credit is under the bot's economic minimum is refused before
 * anything is sent.
 */
import { AbiCoder, formatUnits, parseUnits } from "ethers";
import type { HardhatRuntimeEnvironment, Network } from "hardhat/types";
import { DEPLOYMENT_NAMES, isInProcessHardhat, MAINNET_CHAINS, MAINNET_DEFAULTS } from "../../deploy/utils/veashi";
import { ForeignGateway__factory } from "../../typechain-types";

export const SEED_ENV = {
  token: "VEASHI_SEED_TOKEN",
  amountEth: "VEASHI_SEED_AMOUNT_ETH",
  amountUsdc: "VEASHI_SEED_AMOUNT_USDC",
} as const;

export type SeedAsset = "ETH" | "USDC";

/** Native USDC on Base, the ForeignGateway's one accepted ERC20. Amounts always have 6 decimals; never read on chain. */
export const SEED_USDC = { address: MAINNET_DEFAULTS.usdc.address, decimals: 6 } as const;

/** The largest seed accepted, in whole units. */
export const SEED_CAPS: Record<SeedAsset, string> = { ETH: "0.01", USDC: "20" };

/**
 * The bot's economic minimums (`refill.pairs.base-arbitrum.economicMinimums` of the generated configuration, checked
 * by a test): a juror-fee balance under them is never swept, so a smaller seed would not exercise the refill.
 */
export const SEED_ECONOMIC_MINIMUMS: Record<SeedAsset, string> = { ETH: "0.0001", USDC: "5" };

/** Two choices, the Lightbulb's court and jurors: `abi.encode(1, 3)`. */
export const SEED_CHOICES = 2n;
export const SEED_EXTRA_DATA = AbiCoder.defaultAbiCoder().encode(
  ["uint256", "uint256"],
  [MAINNET_DEFAULTS.court.id, MAINNET_DEFAULTS.court.minJurors]
);

const NATIVE = "0x0000000000000000000000000000000000000000";
const DECIMALS: Record<SeedAsset, number> = { ETH: 18, USDC: SEED_USDC.decimals };
const ERC20_ABI = [
  "function approve(address spender, uint256 amount) returns (bool)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function balanceOf(address account) view returns (uint256)",
];

export interface SeedRequest {
  asset: SeedAsset;
  amount: bigint;
}

export interface SeedResult extends SeedRequest {
  /** The fee token as the ForeignGateway names it: the zero address for ETH. */
  feeToken: string;
  disputeId: bigint;
  /** What the dispute credits to juror fees: `amount - bridgingCharge`. */
  jurorCredit: bigint;
  /** `bridgingCost(default oracles)`, converted into USDC (rounded up, as the gateway books it) for a USDC seed. */
  bridgingCharge: bigint;
  availableFees: { total: bigint; jurorFees: bigint; bridgingFees: bigint };
  txHash: string;
}

/**
 * The ForeignGateway's bridging charge of a token-paid dispute: `convertEthToTokenAmount`, rounded up as
 * `_createDispute` books it (`_convertEthToTokenAmountRoundedUp`, not public), so `jurorCredit` is exact at any rate.
 */
export function ethToTokenRoundedUp(amountInEth: bigint, rateInEth: bigint, rateDecimals: bigint): bigint {
  const scaled = amountInEth * 10n ** rateDecimals;
  return scaled / rateInEth + (scaled % rateInEth === 0n ? 0n : 1n);
}

/** Refuses every network but Base (8453) and the in-process hardhat network, before anything is read. */
export function assertSeedNetwork(network: Pick<Network, "name" | "live" | "config">): void {
  if (isInProcessHardhat(network)) return;
  if (network.name === "base" && network.config.chainId === MAINNET_CHAINS.foreign) return;
  throw new Error(
    `Veashi seed: network ${network.name} (chain ${network.config.chainId ?? "unknown"}) is refused; ` +
      `run it on base (${MAINNET_CHAINS.foreign}) only`
  );
}

function readAmount(env: NodeJS.ProcessEnv, name: string, asset: SeedAsset): bigint {
  const raw = env[name]?.trim();
  if (!raw) throw new Error(`Veashi seed: ${name} is not set (the ${asset} amount, e.g. 0.004 ETH or 10 USDC)`);
  if (!/^\d+(\.\d+)?$/.test(raw)) throw new Error(`Veashi seed: ${name} is not a decimal amount`);
  let amount: bigint;
  try {
    amount = parseUnits(raw, DECIMALS[asset]);
  } catch {
    throw new Error(`Veashi seed: ${name} has more than ${DECIMALS[asset]} decimals`);
  }
  if (amount === 0n) throw new Error(`Veashi seed: ${name} is zero`);
  const cap = parseUnits(SEED_CAPS[asset], DECIMALS[asset]);
  if (amount > cap) throw new Error(`Veashi seed: ${raw} ${asset} is above the cap of ${SEED_CAPS[asset]} ${asset}`);
  return amount;
}

/** The asset and amount, from the environment only. Reads nothing on chain. */
export function parseSeedRequest(env: NodeJS.ProcessEnv): SeedRequest {
  const token = (env[SEED_ENV.token]?.trim() || "eth").toLowerCase();
  if (token === "eth") {
    if (env[SEED_ENV.amountUsdc]?.trim()) {
      throw new Error(
        `Veashi seed: ${SEED_ENV.amountUsdc} is set for an ETH seed; set ${SEED_ENV.token}=usdc or unset it`
      );
    }
    return { asset: "ETH", amount: readAmount(env, SEED_ENV.amountEth, "ETH") };
  }
  if (token === "usdc") {
    if (env[SEED_ENV.amountEth]?.trim()) {
      throw new Error(`Veashi seed: ${SEED_ENV.amountEth} is set for a USDC seed; unset it`);
    }
    return { asset: "USDC", amount: readAmount(env, SEED_ENV.amountUsdc, "USDC") };
  }
  throw new Error(`Veashi seed: ${SEED_ENV.token} must be eth or usdc`);
}

/**
 * Creates one overpaid dispute on the deployed Veashi ForeignGateway from the first signer, with the default oracles,
 * and never relays it. Uses only `hre` (its network, deployments and ethers) and `env`; returns what it did.
 */
export async function seedJurorFees(
  hre: HardhatRuntimeEnvironment,
  env: NodeJS.ProcessEnv,
  log: (line: string) => void = console.log
): Promise<SeedResult> {
  assertSeedNetwork(hre.network);
  const { asset, amount } = parseSeedRequest(env);
  const decimals = DECIMALS[asset];
  const format = (value: bigint) => `${formatUnits(value, decimals)} ${asset}`;

  const { address } = await hre.deployments.get(DEPLOYMENT_NAMES.foreignGateway);
  const gateway = ForeignGateway__factory.connect(address, hre.ethers.provider);
  const defaults = await gateway.getDefaultOracles();
  const bridgingCost = await gateway.bridgingCost([...defaults.oracleIDs]);
  let feeToken: string;
  let cost: bigint;
  let bridgingCharge: bigint;
  if (asset === "ETH") {
    feeToken = NATIVE;
    cost = await gateway["arbitrationCost(bytes)"](SEED_EXTRA_DATA);
    bridgingCharge = bridgingCost;
  } else {
    feeToken = SEED_USDC.address;
    if (!(await gateway.currencyRates(feeToken)).feePaymentAccepted) {
      throw new Error(`Veashi seed: the ForeignGateway ${address} does not accept USDC ${feeToken}`);
    }
    cost = await gateway["arbitrationCost(bytes,address)"](SEED_EXTRA_DATA, feeToken);
    const rate = await gateway.currencyRates(feeToken);
    bridgingCharge = ethToTokenRoundedUp(bridgingCost, rate.rateInEth, rate.rateDecimals);
  }
  if (amount <= cost) {
    throw new Error(`Veashi seed: ${format(amount)} is at or below arbitrationCost(extraData) ${format(cost)}`);
  }
  // As `_createDispute` books it: everything above the bridging charge is juror fees.
  const jurorCredit = amount - bridgingCharge;
  const minimum = parseUnits(SEED_ECONOMIC_MINIMUMS[asset], decimals);
  if (jurorCredit < minimum) {
    throw new Error(
      `Veashi seed: ${format(amount)} credits ${format(jurorCredit)} of juror fees, under the bot's economic minimum ` +
        `${format(minimum)}; send at least ${format(bridgingCharge + minimum)}`
    );
  }

  const [signer] = await hre.ethers.getSigners();
  const writable = gateway.connect(signer);
  let tx;
  if (asset === "ETH") {
    tx = await writable["createDispute(uint256,bytes)"](SEED_CHOICES, SEED_EXTRA_DATA, { value: amount });
  } else {
    const usdc = new hre.ethers.Contract(feeToken, ERC20_ABI, signer);
    const balance: bigint = await usdc.balanceOf(signer.address);
    if (balance < amount) throw new Error(`Veashi seed: the signer holds ${format(balance)}, under ${format(amount)}`);
    // Exactly the amount, never more: the gateway pulls `amount` in the same transaction as the dispute.
    await (await usdc.approve(address, amount)).wait();
    const allowance: bigint = await usdc.allowance(signer.address, address);
    if (allowance !== amount) throw new Error(`Veashi seed: allowance ${allowance} differs from the amount ${amount}`);
    tx = await writable["createDispute(uint256,bytes,address,uint256)"](
      SEED_CHOICES,
      SEED_EXTRA_DATA,
      feeToken,
      amount
    );
  }
  const receipt = await tx.wait();
  if (!receipt || receipt.status !== 1) throw new Error(`Veashi seed: createDispute ${tx.hash} failed`);
  const created = receipt.logs
    .map((entry) => {
      try {
        return gateway.interface.parseLog(entry);
      } catch {
        return null;
      }
    })
    .find((parsed) => parsed?.name === "CrossChainDisputeOutgoing");
  if (!created) throw new Error(`Veashi seed: no CrossChainDisputeOutgoing in ${tx.hash}`);
  const disputeId: bigint = created.args._foreignDisputeID;
  const [total, jurorFees, bridgingFees] = await gateway.availableFees(feeToken);

  log(`Veashi seed: dispute ${disputeId} created by ${signer.address} with ${format(amount)} (tx ${tx.hash})`);
  log(`  juror fees credited ${format(jurorCredit)}, bridging fees ${format(bridgingCharge)}`);
  log(
    `  availableFees(${feeToken}): total ${format(total)}, jurorFees ${format(jurorFees)}, ` +
      `bridgingFees ${format(bridgingFees)}`
  );
  log(
    "  Never relay this dispute: its creator is an EOA, so executeRuling (which calls rule on the arbitrable) " +
      "would revert forever on Base, after the HomeGateway paid for the case."
  );
  return {
    asset,
    amount,
    feeToken,
    disputeId,
    jurorCredit,
    bridgingCharge,
    availableFees: { total, jurorFees, bridgingFees },
    txHash: tx.hash,
  };
}

async function main(): Promise<void> {
  // `hardhat run --network base` provides the runtime environment; only this entry point loads it.
  const hre = (await import("hardhat")).default;
  await seedJurorFees(hre, process.env);
}

if (require.main === module) {
  main()
    .then(() => process.exit(0))
    .catch((error) => {
      console.error(error instanceof Error ? error.message : error);
      process.exit(1);
    });
}
