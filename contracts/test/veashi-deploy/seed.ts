import fs from "fs";
import path from "path";
import { expect } from "chai";
import hre, { deployments, ethers, network } from "hardhat";
import { HardhatRuntimeEnvironment } from "hardhat/types";
import { ForeignGateway, ForeignGateway__factory, GatewayLightbulb__factory } from "../../typechain-types";
import { DEPLOYMENT_NAMES, MAINNET_DEFAULTS } from "../../deploy/utils/veashi";
import {
  ethToTokenRoundedUp,
  SEED_CAPS,
  SEED_ECONOMIC_MINIMUMS,
  SEED_ENV,
  SEED_EXTRA_DATA,
  SEED_USDC,
  seedJurorFees,
} from "../../scripts/veashi/seedJurorFees";
import {
  ALL_TAGS,
  installStandIn,
  installTokenCode,
  isolate,
  REPO_ROOT,
  runTags,
  Spies,
  StandIn,
  syntheticHre,
} from "./fixture";

/**
 * The juror-fee seeding script (decisions [O5], [O13], [O14], [L4], [L12]) on the in-process hardhat network, against
 * the Veashi contracts the deploy scripts install over the stand-in. Nothing here reaches a live chain.
 */

const NATIVE = ethers.ZeroAddress;
const SCRIPT = path.join(__dirname, "..", "..", "scripts", "veashi", "seedJurorFees.ts");
const quiet = () => {};

/**
 * `syntheticHre` spies on what sends or records a deployment and on signer lookups; this adds every read the script
 * could make before its network check (deployment lookups, the ethers provider, the network's provider), for these
 * tests only (the guards tests keep `syntheticHre` as is).
 */
function withReadSpies(target: HardhatRuntimeEnvironment, spies: Spies): HardhatRuntimeEnvironment {
  const recorded = <T extends object>(object: T, label: string, methods: string[], properties: string[]) =>
    new Proxy(object, {
      get(o, property, receiver) {
        const value = Reflect.get(o, property, receiver);
        if (properties.includes(String(property))) spies.calls.push(`${label}.${String(property)}`);
        if (typeof value === "function" && methods.includes(String(property))) {
          return (...args: unknown[]) => {
            spies.calls.push(`${label}.${String(property)}`);
            return value.apply(o, args);
          };
        }
        return value;
      },
    });
  const wrapped = Object.create(target) as HardhatRuntimeEnvironment;
  Object.defineProperty(wrapped, "network", { value: recorded(target.network, "network", [], ["provider"]) });
  Object.defineProperty(wrapped, "deployments", {
    value: recorded(target.deployments, "deployments", ["get", "getOrNull", "all", "read", "getArtifact"], []),
  });
  Object.defineProperty(wrapped, "ethers", { value: recorded(target.ethers, "ethers", [], ["provider"]) });
  return wrapped;
}

function spiedHre(name: string, chainId: number, live = true): { hre: HardhatRuntimeEnvironment; spies: Spies } {
  const synthetic = syntheticHre(hre, name, chainId, live);
  return { hre: withReadSpies(synthetic.hre, synthetic.spies), spies: synthetic.spies };
}

async function foreignGateway(): Promise<ForeignGateway> {
  return ForeignGateway__factory.connect(
    (await deployments.get(DEPLOYMENT_NAMES.foreignGateway)).address,
    ethers.provider
  );
}

async function fees(token: string) {
  const [total, jurorFees, bridgingFees] = await (await foreignGateway()).availableFees(token);
  return { total, jurorFees, bridgingFees };
}

/** Everything a send would change: the signer's nonce and both fee pools. */
async function sendState() {
  const [signer] = await ethers.getSigners();
  return {
    nonce: await ethers.provider.getTransactionCount(signer.address),
    native: await fees(NATIVE),
    usdc: await fees(SEED_USDC.address),
  };
}

/** No `DisputeRelayed`, no log of the ForeignGateway's Yaho and no reporter spending since `fromBlock`. */
async function expectNothingRelayed(standIn: StandIn, fromBlock: number, reporterBalances: bigint[]) {
  const gateway = await foreignGateway();
  expect(await gateway.queryFilter(gateway.filters.DisputeRelayed(), fromBlock)).to.have.length(0);
  expect(await ethers.provider.getLogs({ address: standIn.addresses.foreign.yaho, fromBlock })).to.have.length(0);
  const after = await Promise.all(standIn.reporters.foreign.map((r) => ethers.provider.getBalance(r)));
  expect(after).to.deep.equal(reporterBalances);
}

/** [L4]: TestERC20's runtime code at the Base USDC address, and `amount` in the signer's `_balances` slot (slot 0). */
async function installUsdc(amount: bigint): Promise<void> {
  const [signer] = await ethers.getSigners();
  await installTokenCode(SEED_USDC.address); // already there from installStandIn; kept so the helper stands alone
  const slot = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["address", "uint256"], [signer.address, 0]));
  await network.provider.send("hardhat_setStorageAt", [SEED_USDC.address, slot, ethers.toBeHex(amount, 32)]);
  const usdc = await ethers.getContractAt("TestERC20", SEED_USDC.address);
  expect(await usdc.balanceOf(signer.address)).to.equal(amount); // the slot is OZ's `_balances`
}

describe("Veashi juror-fee seeding script", function () {
  this.timeout(120_000);
  isolate();

  let standIn: StandIn;
  beforeEach(async () => {
    standIn = await installStandIn();
    await runTags(ALL_TAGS);
  });

  it("keeps the bot's economic minimums, the caps and the Lightbulb's extraData", async () => {
    const botConfig = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "bots", "gateway-balancer", "config", "mainnet.example.json"), "utf8")
    );
    expect(SEED_ECONOMIC_MINIMUMS).to.deep.equal(botConfig.refill.pairs["base-arbitrum"].economicMinimums);
    expect(SEED_CAPS).to.deep.equal({ ETH: "0.01", USDC: "20" });
    expect(SEED_USDC).to.deep.equal({ address: MAINNET_DEFAULTS.usdc.address, decimals: 6 });
    expect(SEED_EXTRA_DATA).to.equal(ethers.AbiCoder.defaultAbiCoder().encode(["uint256", "uint256"], [1, 3]));
    const lightbulb = GatewayLightbulb__factory.connect(
      (await deployments.get(DEPLOYMENT_NAMES.lightbulb)).address,
      ethers.provider
    );
    expect(await lightbulb.arbitratorExtraData()).to.equal(SEED_EXTRA_DATA);
  });

  it("an ETH seed credits amount - bridgingCost(default oracles) to juror fees and relays nothing", async () => {
    const gateway = await foreignGateway();
    const [signer] = await ethers.getSigners();
    const bridgingCost = await gateway.bridgingCost([...(await gateway.getDefaultOracles()).oracleIDs]);
    expect(bridgingCost).to.equal(ethers.parseEther("0.00057"));
    const before = await fees(NATIVE);
    const fromBlock = (await ethers.provider.getBlockNumber()) + 1;
    const reporters = await Promise.all(standIn.reporters.foreign.map((r) => ethers.provider.getBalance(r)));
    const lines: string[] = [];

    const result = await seedJurorFees(hre, { [SEED_ENV.amountEth]: "0.004" }, (line) => lines.push(line));

    const after = await fees(NATIVE);
    const amount = ethers.parseEther("0.004");
    expect(after.jurorFees - before.jurorFees).to.equal(amount - bridgingCost); // 0.00343 ETH
    expect(after.jurorFees - before.jurorFees).to.equal(ethers.parseEther("0.00343"));
    expect(after.bridgingFees - before.bridgingFees).to.equal(bridgingCost);
    expect(result).to.include({ asset: "ETH", amount, feeToken: NATIVE, jurorCredit: amount - bridgingCost });
    expect(result.availableFees).to.deep.equal(after);
    const created = await gateway.queryFilter(gateway.filters.CrossChainDisputeOutgoing(), fromBlock);
    expect(created.map((e) => [e.args._foreignArbitrable, e.args._foreignDisputeID, e.args._choices])).to.deep.equal([
      [signer.address, result.disputeId, 2n],
    ]);
    await expectNothingRelayed(standIn, fromBlock, reporters);
    expect(lines.join("\n")).to.match(new RegExp(`dispute ${result.disputeId} created`));
    expect(lines.join("\n")).to.match(
      /availableFees\(0x0{40}\): total .* jurorFees 0\.00343 ETH, bridgingFees 0\.00057 ETH/
    );
    expect(lines.join("\n")).to.match(/Never relay this dispute/);
  });

  it("a USDC seed approves exactly the amount, credits the converted juror and bridging fees and leaves the native pool", async () => {
    const gateway = await foreignGateway();
    const [signer] = await ethers.getSigners();
    const amount = 10_000_000n; // 10 USDC
    await installUsdc(amount);
    const bridgingCost = await gateway.bridgingCost([...(await gateway.getDefaultOracles()).oracleIDs]);
    const charge = await gateway.convertEthToTokenAmount(SEED_USDC.address, bridgingCost);
    expect(charge).to.equal(1_425_000n); // 0.00057 ETH at 2500 USDC per ETH
    const before = await sendState();
    const fromBlock = (await ethers.provider.getBlockNumber()) + 1;
    const reporters = await Promise.all(standIn.reporters.foreign.map((r) => ethers.provider.getBalance(r)));

    const result = await seedJurorFees(hre, { [SEED_ENV.token]: "usdc", [SEED_ENV.amountUsdc]: "10" }, quiet);

    const after = await sendState();
    expect(after.usdc.jurorFees - before.usdc.jurorFees).to.equal(amount - charge); // 8.575 USDC, above 5
    expect(after.usdc.bridgingFees - before.usdc.bridgingFees).to.equal(charge);
    expect(after.native).to.deep.equal(before.native); // [O14]: the native bridging pool is unchanged
    expect(result).to.include({ asset: "USDC", amount, feeToken: SEED_USDC.address, jurorCredit: amount - charge });

    const usdc = await ethers.getContractAt("TestERC20", SEED_USDC.address);
    const approvals = await usdc.queryFilter(usdc.filters.Approval(signer.address), fromBlock);
    expect(approvals.map((e) => [e.args.spender, e.args.value])).to.deep.equal([[await gateway.getAddress(), amount]]);
    expect(await usdc.allowance(signer.address, await gateway.getAddress())).to.equal(0n);
    expect(await usdc.balanceOf(await gateway.getAddress())).to.equal(amount);
    await expectNothingRelayed(standIn, fromBlock, reporters);
  });

  it("at a USDC rate that does not divide the bridging cost, credits what the gateway books: the charge rounded up", async () => {
    const gateway = await foreignGateway();
    const [governor] = await ethers.getSigners();
    const amount = 10_000_000n; // 10 USDC
    await installUsdc(amount);
    const rate = (MAINNET_DEFAULTS.usdc.rateInEth * 104n) / 100n; // 4.16e14 wei per unit: 0.00057 ETH is 1370192.3 units
    await (await gateway.connect(governor).changeCurrencyRates(SEED_USDC.address, rate, 6)).wait();
    const bridgingCost = await gateway.bridgingCost([...(await gateway.getDefaultOracles()).oracleIDs]);
    const roundedDown = await gateway.convertEthToTokenAmount(SEED_USDC.address, bridgingCost);
    expect(roundedDown).to.equal(1_370_192n);
    const before = await sendState();

    const result = await seedJurorFees(hre, { [SEED_ENV.token]: "usdc", [SEED_ENV.amountUsdc]: "10" }, quiet);

    const after = await sendState();
    expect(result.bridgingCharge).to.equal(roundedDown + 1n);
    expect(after.usdc.bridgingFees - before.usdc.bridgingFees).to.equal(result.bridgingCharge);
    expect(after.usdc.jurorFees - before.usdc.jurorFees).to.equal(result.jurorCredit);
    expect(result.jurorCredit).to.equal(amount - roundedDown - 1n);
  });

  it("rounds a token conversion up only when it is not exact", () => {
    const rate = MAINNET_DEFAULTS.usdc.rateInEth; // 4e14
    expect(ethToTokenRoundedUp(ethers.parseEther("0.00057"), rate, 6n)).to.equal(1_425_000n); // exact
    expect(ethToTokenRoundedUp(ethers.parseEther("0.00057") + 1n, rate, 6n)).to.equal(1_425_001n);
    expect(ethToTokenRoundedUp(0n, rate, 6n)).to.equal(0n);
    expect(ethToTokenRoundedUp(1n, rate, 6n)).to.equal(1n);
  });

  it("refuses every network but base and the in-process hardhat before any read or signer lookup", async () => {
    const refused: Array<[string, number, boolean]> = [
      ["arbitrum", 42161, true],
      ["mainnet", 1, true],
      ["baseSepolia", 84532, true],
      ["base", 1, true], // the name alone is not enough
      ["hardhat", 31337, true], // a live network named hardhat is not the in-process one
    ];
    for (const [name, chainId, live] of refused) {
      const { hre: synthetic, spies } = spiedHre(name, chainId, live);
      await expect(seedJurorFees(synthetic, { [SEED_ENV.amountEth]: "0.004" }, quiet), name).to.be.rejectedWith(
        /network .* is refused; run it on base \(8453\) only/
      );
      expect(spies.calls, name).to.deep.equal([]);
    }
  });

  it("on base (8453) passes the network check, then reads the deployment first", async () => {
    const { hre: synthetic, spies } = spiedHre("base", 8453);
    const result = await seedJurorFees(synthetic, { [SEED_ENV.amountEth]: "0.002" }, quiet);
    expect(result.jurorCredit).to.equal(ethers.parseEther("0.00143"));
    expect(spies.calls[0]).to.equal("deployments.get");
    expect(spies.calls).to.include("ethers.getSigners");
  });

  it("refuses an amount above the cap, malformed or missing before any read", async () => {
    const cases: Array<[NodeJS.ProcessEnv, RegExp]> = [
      [{ [SEED_ENV.amountEth]: "0.010000000000000001" }, /above the cap of 0\.01 ETH/],
      [{ [SEED_ENV.token]: "usdc", [SEED_ENV.amountUsdc]: "20.000001" }, /above the cap of 20 USDC/],
      [{}, /VEASHI_SEED_AMOUNT_ETH is not set/],
      [{ [SEED_ENV.amountEth]: "4e-3" }, /not a decimal amount/],
      [{ [SEED_ENV.amountEth]: "0" }, /is zero/],
      [{ [SEED_ENV.token]: "usdc", [SEED_ENV.amountUsdc]: "1.0000001" }, /more than 6 decimals/],
      [{ [SEED_ENV.token]: "dai", [SEED_ENV.amountEth]: "0.004" }, /must be eth or usdc/],
      [{ [SEED_ENV.amountEth]: "0.004", [SEED_ENV.amountUsdc]: "10" }, /set for an ETH seed/],
      [{ [SEED_ENV.token]: "usdc", [SEED_ENV.amountEth]: "0.004", [SEED_ENV.amountUsdc]: "10" }, /set for a USDC seed/],
    ];
    for (const [env, error] of cases) {
      const { hre: synthetic, spies } = spiedHre("hardhat", 31337, false);
      await expect(seedJurorFees(synthetic, env, quiet), JSON.stringify(env)).to.be.rejectedWith(error);
      expect(spies.calls, JSON.stringify(env)).to.deep.equal([]);
    }
  });

  it("refuses an ETH amount whose juror credit is under the economic minimum before any send, and takes the minimum", async () => {
    const before = await sendState();
    // bridgingCost 0.00057 + minimum 0.0001 = 0.00067 ETH; one wei less credits 0.000099999999999999 ETH.
    await expect(seedJurorFees(hre, { [SEED_ENV.amountEth]: "0.000669999999999999" }, quiet)).to.be.rejectedWith(
      /under the bot's economic minimum 0\.0001 ETH; send at least 0\.00067 ETH/
    );
    expect(await sendState()).to.deep.equal(before);
    const result = await seedJurorFees(hre, { [SEED_ENV.amountEth]: "0.00067" }, quiet);
    expect(result.jurorCredit).to.equal(ethers.parseEther("0.0001"));
  });

  it("refuses a USDC amount whose juror credit is under 5 USDC before any send", async () => {
    await installUsdc(20_000_000n);
    const before = await sendState();
    await expect(
      seedJurorFees(hre, { [SEED_ENV.token]: "usdc", [SEED_ENV.amountUsdc]: "6.424999" }, quiet)
    ).to.be.rejectedWith(/under the bot's economic minimum 5\.0 USDC; send at least 6\.425 USDC/);
    expect(await sendState()).to.deep.equal(before);
  });

  it("refuses exactly arbitrationCost(extraData) and one wei less before any send ([L12])", async () => {
    const cost = await (await foreignGateway())["arbitrationCost(bytes)"](SEED_EXTRA_DATA);
    expect(cost).to.equal(ethers.parseEther("0.00057039"));
    const before = await sendState();
    for (const amount of [cost, cost - 1n]) {
      await expect(
        seedJurorFees(hre, { [SEED_ENV.amountEth]: ethers.formatEther(amount) }, quiet),
        String(amount)
      ).to.be.rejectedWith(/is at or below arbitrationCost\(extraData\)/);
    }
    expect(await sendState()).to.deep.equal(before);
  });

  it("never names relayDispute in its code", () => {
    const code = fs
      .readFileSync(SCRIPT, "utf8")
      .split("\n")
      .filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line))
      .join("\n");
    expect(code).to.not.match(/relayDispute/);
  });
});
