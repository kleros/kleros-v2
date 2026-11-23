import fs from "fs";
import path from "path";
import { expect } from "chai";
import { deployments, ethers, network } from "hardhat";
import hre from "hardhat";
import {
  ForeignGateway__factory,
  GatewayLightbulb__factory,
  HomeGateway__factory,
  KlerosCoreRuler,
  KlerosCoreRuler__factory,
} from "../../typechain-types";
import {
  DEFAULT_CREATION_TIMEOUT,
  DEPLOYMENT_NAMES,
  foreignProblems,
  homeProblems,
  lightbulbExtraData,
  MAINNET_DEFAULTS,
  mirrorProblems,
  readForeignGateway,
  readHomeGateway,
  setManualRuling,
  standInParameters,
  VEASHI_TAGS,
  VeashiParameters,
} from "../../deploy/utils/veashi";
import { deployUpgradable } from "../../deploy/utils/deployUpgradable";
import deployVeashiForeignGateway from "../../deploy/10-veashi-foreign-gateway";
import deployVeashiHomeGateway from "../../deploy/11-veashi-home-gateway";
import configureVeashiForeignGateway from "../../deploy/12-veashi-foreign-configure";
import { ALL_TAGS, installStandIn, isolate, REPO_ROOT, runTags, STAND_IN_AXELAR_FEE, StandIn } from "./fixture";

const NATIVE = ethers.ZeroAddress;
const DAY = 24n * 60n * 60n;

async function contracts() {
  const [deployer] = await ethers.getSigners();
  const foreign = ForeignGateway__factory.connect(
    (await deployments.get(DEPLOYMENT_NAMES.foreignGateway)).address,
    deployer
  );
  const home = HomeGateway__factory.connect((await deployments.get(DEPLOYMENT_NAMES.homeGateway)).address, deployer);
  const lightbulb = GatewayLightbulb__factory.connect(
    (await deployments.get(DEPLOYMENT_NAMES.lightbulb)).address,
    deployer
  );
  const ruler = KlerosCoreRuler__factory.connect(await home.arbitrator(), deployer);
  return { deployer, foreign, home, lightbulb, ruler };
}

/** A KlerosCoreRuler proxy deployed outside the Veashi scripts (the "existing ruler" choice), with its own fee. */
async function existingRuler(feeForJuror: bigint): Promise<KlerosCoreRuler> {
  const [deployer] = await ethers.getSigners();
  const implementation = await (await ethers.getContractFactory("KlerosCoreRuler")).deploy();
  const init = implementation.interface.encodeFunctionData("initialize", [
    deployer.address,
    ethers.ZeroAddress,
    [0, 10_000, feeForJuror, 256],
  ]);
  const proxy = await (await ethers.getContractFactory("KlerosCoreRulerProxy")).deploy(implementation.target, init);
  return KlerosCoreRuler__factory.connect(await proxy.getAddress(), deployer);
}

describe("Veashi deploy scripts (in-process hardhat, stand-in parameters)", function () {
  this.timeout(120_000);
  isolate();

  describe("deploys through the three tags", () => {
    let standIn: StandIn;
    let p: VeashiParameters;
    let fromBlock: number;

    beforeEach(async () => {
      fromBlock = (await ethers.provider.getBlockNumber()) + 1;
      standIn = await installStandIn();
      p = standInParameters();
      await runTags(ALL_TAGS);
    });

    it("configures the ForeignGateway as the parameters say", async () => {
      const { deployer, foreign, home, lightbulb } = await contracts();
      expect(await foreign.governor()).to.equal(deployer.address);
      expect(await foreign.keeper()).to.equal(standIn.keeper);
      expect(await foreign.homeGateway()).to.equal(await home.getAddress());
      expect(await foreign.homeChainID()).to.equal(p.homeChainId);
      expect(await foreign.yaho()).to.equal(standIn.addresses.foreign.yaho);
      expect(await foreign.yaru()).to.equal(standIn.addresses.foreign.yaru);
      expect(await foreign.oracleCount()).to.equal(3);
      for (let id = 0; id < 3; id++) {
        const oracle = await foreign.oracles(id);
        const want = standIn.addresses.foreign.oracles[id];
        expect([oracle.outboundReporter, oracle.outboundAdapter, oracle.inboundAdapter, oracle.enabled]).to.deep.equal([
          want.outboundReporter,
          want.outboundAdapter,
          want.inboundAdapter,
          true,
        ]);
        expect(await foreign.oracleBridgingCost(id)).to.equal(MAINNET_DEFAULTS.oracles[id].bridgingCost);
      }
      const defaults = await foreign.getDefaultOracles();
      expect(defaults.oracleIDs).to.deep.equal([0n, 1n, 2n]);
      expect(defaults.threshold).to.equal(2n);

      // The juror fee is on the court the Lightbulb's extraData names.
      const extraData = await lightbulb.arbitratorExtraData();
      expect(extraData).to.equal(lightbulbExtraData(p));
      const [court] = ethers.AbiCoder.defaultAbiCoder().decode(["uint256", "uint256"], extraData);
      expect(await foreign.feeForJuror(court)).to.equal(MAINNET_DEFAULTS.court.feeForJuror);
      expect(await lightbulb.gateway()).to.equal(await foreign.getAddress());

      const usdc = await foreign.currencyRates(MAINNET_DEFAULTS.usdc.address);
      expect(usdc.feePaymentAccepted).to.equal(true);
      expect(usdc.rateInEth).to.equal(MAINNET_DEFAULTS.usdc.rateInEth);
      expect(usdc.rateInEth > 0n).to.equal(true);
      expect(usdc.rateDecimals).to.equal(MAINNET_DEFAULTS.usdc.rateDecimals);
      expect(await foreign.homeNativeRate()).to.equal(10n ** 18n);

      const snapshot = await readForeignGateway(foreign, p);
      expect(
        foreignProblems(snapshot, p, {
          governor: deployer.address,
          homeGateway: await home.getAddress(),
        })
      ).to.deep.equal([]);
    });

    it("a re-run of step 3 keeps the USDC rate the keeper (the bot) has moved since", async () => {
      const { foreign } = await contracts();
      const usdc = MAINNET_DEFAULTS.usdc.address;
      await network.provider.send("hardhat_impersonateAccount", [standIn.keeper]);
      await network.provider.send("hardhat_setBalance", [standIn.keeper, ethers.toQuantity(ethers.parseEther("1"))]);
      const keeper = await ethers.getSigner(standIn.keeper);
      const moved = (MAINNET_DEFAULTS.usdc.rateInEth * 104n) / 100n; // one step inside the 5% guardrail
      await foreign.connect(keeper).changeCurrencyRates(usdc, moved, MAINNET_DEFAULTS.usdc.rateDecimals);
      await network.provider.send("hardhat_stopImpersonatingAccount", [standIn.keeper]);

      await configureVeashiForeignGateway(hre);

      const rate = await foreign.currencyRates(usdc);
      expect(rate.rateInEth).to.equal(moved);
      expect(rate.rateDecimals).to.equal(MAINNET_DEFAULTS.usdc.rateDecimals);
    });

    it("mirrors the ForeignGateway's oracles on the HomeGateway: same IDs, inbound and outbound swapped", async () => {
      const { deployer, foreign, home, ruler } = await contracts();
      expect(await home.arbitrator()).to.equal((await deployments.get(DEPLOYMENT_NAMES.ruler)).address);
      expect(await home.governor()).to.equal(deployer.address);
      expect(await home.foreignGateway()).to.equal(await foreign.getAddress());
      expect(await home.foreignChainID()).to.equal(p.foreignChainId);
      expect(await home.yaho()).to.equal(standIn.addresses.home.yaho);
      expect(await home.yaru()).to.equal(standIn.addresses.home.yaru);
      expect(await home.oracleCount()).to.equal(await foreign.oracleCount());
      for (let id = 0; id < 3; id++) {
        const [f, h] = [await foreign.oracles(id), await home.oracles(id)];
        expect(h.inboundAdapter).to.equal(f.outboundAdapter);
        expect(h.outboundAdapter).to.equal(f.inboundAdapter);
        expect(h.outboundReporter).to.equal(standIn.reporters.home[id]);
      }
      const [foreignSnapshot, homeSnapshot] = [await readForeignGateway(foreign, p), await readHomeGateway(home)];
      expect(mirrorProblems(foreignSnapshot, homeSnapshot)).to.deep.equal([]);
      const expected = {
        governor: deployer.address,
        arbitrator: await ruler.getAddress(),
        foreignGateway: await foreign.getAddress(),
      };
      expect(homeProblems(homeSnapshot, p, expected)).to.deep.equal([]);
    });

    it("sets the ruler's mode for the HomeGateway to manual, with the deployer as its ruler", async () => {
      const { deployer, home, ruler } = await contracts();
      expect(await ruler.rulers(await home.getAddress())).to.equal(deployer.address);
      expect((await ruler.settings(await home.getAddress())).rulingMode).to.equal(1n); // manual
      expect(await ruler.governor()).to.equal(deployer.address);
    });

    it("sets minThreshold 2 on both gateways and keeps the HomeGateway's 7-day creationTimeout, each change sent once", async () => {
      const { foreign, home } = await contracts();
      expect(MAINNET_DEFAULTS.minThreshold).to.deep.equal({ foreign: 2, home: 2 });
      expect(await foreign.minThreshold()).to.equal(2n);
      expect(await home.minThreshold()).to.equal(2n);
      expect(DEFAULT_CREATION_TIMEOUT).to.equal(7n * DAY);
      expect(await home.creationTimeout()).to.equal(DEFAULT_CREATION_TIMEOUT);
      const changes = async () => [
        (await foreign.queryFilter(foreign.filters.MinThresholdChanged(), fromBlock)).map((e) => e.args._minThreshold),
        (await home.queryFilter(home.filters.MinThresholdChanged(), fromBlock)).map((e) => e.args._minThreshold),
        (await home.queryFilter(home.filters.CreationTimeoutChanged(), fromBlock)).length,
      ];
      expect(await changes()).to.deep.equal([[2n], [2n], 0]); // the timeout already is initialize's 7 days

      // A re-run of steps 1 and 2 finds both values set and sends neither again.
      await deployVeashiForeignGateway(hre);
      await deployVeashiHomeGateway(hre);
      expect(await changes()).to.deep.equal([[2n], [2n], 0]);
    });

    it("reads back the Lightbulb's arbitrationCost: juror fees plus the default oracles' bridging costs", async () => {
      const { foreign } = await contracts();
      const snapshot = await readForeignGateway(foreign, p);
      const jurorFees = MAINNET_DEFAULTS.court.feeForJuror * MAINNET_DEFAULTS.court.minJurors;
      const bridgingFees = MAINNET_DEFAULTS.oracles.reduce((sum, o) => sum + o.bridgingCost, 0n);
      expect(snapshot.lightbulbCost).to.deep.equal({ cost: jurorFees + bridgingFees });
      expect(snapshot.minThreshold).to.equal(2n);
    });

    it("the read-back flags a minThreshold or creationTimeout changed since, and a re-run of steps 1 and 2 restores them", async () => {
      const { deployer, foreign, home } = await contracts();
      await (await home.changeMinThreshold(1)).wait();
      await (await foreign.changeMinThreshold(1)).wait();
      await (await home.changeCreationTimeout(DAY)).wait();
      const expected = { governor: deployer.address, homeGateway: await home.getAddress() };
      expect(foreignProblems(await readForeignGateway(foreign, p), p, expected)).to.deep.equal([
        "ForeignGateway: minThreshold 1, expected 2",
      ]);
      const homeExpected = {
        governor: deployer.address,
        arbitrator: await home.arbitrator(),
        foreignGateway: await foreign.getAddress(),
      };
      expect(homeProblems(await readHomeGateway(home), p, homeExpected)).to.deep.equal([
        "HomeGateway: minThreshold 1, expected 2",
        `HomeGateway: creationTimeout ${DAY}, expected ${DEFAULT_CREATION_TIMEOUT}`,
      ]);

      await deployVeashiForeignGateway(hre);
      await deployVeashiHomeGateway(hre);
      expect([await foreign.minThreshold(), await home.minThreshold(), await home.creationTimeout()]).to.deep.equal([
        2n,
        2n,
        DEFAULT_CREATION_TIMEOUT,
      ]);
      expect(foreignProblems(await readForeignGateway(foreign, p), p, expected)).to.deep.equal([]);
      expect(homeProblems(await readHomeGateway(home), p, homeExpected)).to.deep.equal([]);
    });

    it("the mirror read-back refuses a HomeGateway minThreshold above the ForeignGateway's", async () => {
      const { foreign, home } = await contracts();
      await (await home.changeMinThreshold(3)).wait();
      const problems = mirrorProblems(await readForeignGateway(foreign, p), await readHomeGateway(home));
      expect(problems).to.have.length(1);
      expect(problems[0]).to.match(/^HomeGateway.minThreshold 3 is above ForeignGateway.minThreshold 2: /);
      await expect(configureVeashiForeignGateway(hre)).to.be.rejectedWith(
        /Veashi read-back failed \(gateway mirror\):\n {2}- HomeGateway.minThreshold 3 is above/
      );
    });

    it("step 2 refuses before any transaction to put the HomeGateway's minThreshold above the ForeignGateway's live one", async () => {
      const { deployer, foreign, home } = await contracts();
      // The governor lowered both after launch; the parameters still say 2/2.
      await (await foreign.changeMinThreshold(1)).wait();
      await (await home.changeMinThreshold(1)).wait();
      const nonce = await ethers.provider.getTransactionCount(deployer.address);
      await expect(deployVeashiHomeGateway(hre)).to.be.rejectedWith(
        new RegExp(
          `Veashi read-back failed \\(gateway mirror\\):\\n {2}- ForeignGateway ${await foreign.getAddress()} has ` +
            "minThreshold 1, below minThreshold.home 2: a dispute relayed with a threshold in between would never be delivered"
        )
      );
      expect(await ethers.provider.getTransactionCount(deployer.address)).to.equal(nonce);
      expect(await home.minThreshold()).to.equal(1n);

      // Step 1 restores the ForeignGateway's first, then step 2 may restore the HomeGateway's.
      await deployVeashiForeignGateway(hre);
      await deployVeashiHomeGateway(hre);
      expect([await foreign.minThreshold(), await home.minThreshold()]).to.deep.equal([2n, 2n]);
    });

    it("a Lightbulb requestSwitch creates a dispute whose fees appear in availableFees, split into juror and bridging fees", async () => {
      const { foreign, lightbulb } = await contracts();
      const [, user] = await ethers.getSigners();
      const extraData = await lightbulb.arbitratorExtraData();
      const cost = await foreign["arbitrationCost(bytes)"](extraData);
      const jurorFees = MAINNET_DEFAULTS.court.feeForJuror * MAINNET_DEFAULTS.court.minJurors;
      const bridgingFees = MAINNET_DEFAULTS.oracles.reduce((sum, o) => sum + o.bridgingCost, 0n);
      expect(cost).to.equal(jurorFees + bridgingFees);
      const before = await Promise.all(standIn.reporters.foreign.map((r) => ethers.provider.getBalance(r)));

      const tx = lightbulb.connect(user)["requestSwitch()"]({ value: cost });
      await expect(tx).to.emit(foreign, "CrossChainDisputeOutgoing");
      await expect(tx).to.emit(foreign, "DisputeRelayed");

      const [total, juror, bridging] = await foreign.availableFees(NATIVE);
      expect([total, juror, bridging]).to.deep.equal([cost, jurorFees, bridgingFees]);
      // Every selected reporter dispatched through Yaho and paid its fee from its own prefunded balance.
      const after = await Promise.all(standIn.reporters.foreign.map((r) => ethers.provider.getBalance(r)));
      after.forEach((balance, i) => expect(before[i] - balance).to.equal(STAND_IN_AXELAR_FEE));
    });

    it("the read-back fails when one oracle is swapped on the HomeGateway", async () => {
      const { deployer, foreign, home, ruler } = await contracts();
      const homeSnapshot = await readHomeGateway(home);
      const foreignSnapshot = await readForeignGateway(foreign, p);

      // In the snapshot: swap oracles 0 and 1.
      const swapped = {
        ...homeSnapshot,
        oracles: [homeSnapshot.oracles[1], homeSnapshot.oracles[0], homeSnapshot.oracles[2]],
      };
      expect(mirrorProblems(foreignSnapshot, swapped).join("\n")).to.match(/oracle 0: HomeGateway inbound adapter/);

      // On-chain: a HomeGateway registered with oracles 0 and 1 swapped, then the configure script pointed at it.
      const order = [1, 0, 2].map((i) => standIn.addresses.home.oracles[i]);
      const bad = await deployUpgradable(deployments, "VeashiHomeGatewaySwapped", {
        contract: "HomeGateway",
        proxyAlias: "UUPSProxy",
        from: deployer.address,
        args: [
          deployer.address,
          await ruler.getAddress(),
          p.foreignChainId,
          await foreign.getAddress(),
          standIn.addresses.home.yaho,
          standIn.addresses.home.yaru,
          order,
        ],
      });
      const badSnapshot = await readHomeGateway(HomeGateway__factory.connect(bad.address, deployer));
      const problems = mirrorProblems(foreignSnapshot, badSnapshot);
      expect(problems.join("\n")).to.match(/oracle 0: HomeGateway inbound adapter .* != ForeignGateway outbound/);
      expect(problems.join("\n")).to.match(/oracle 1: HomeGateway outbound adapter .* != ForeignGateway inbound/);
      expect(
        homeProblems(badSnapshot, p, {
          governor: deployer.address,
          arbitrator: await ruler.getAddress(),
          foreignGateway: await foreign.getAddress(),
        })
      ).to.not.deep.equal([]);

      const homeDeployment = await deployments.get(DEPLOYMENT_NAMES.homeGateway);
      await deployments.save(DEPLOYMENT_NAMES.homeGateway, {
        ...homeDeployment,
        address: bad.address,
      });
      await expect(configureVeashiForeignGateway(hre)).to.be.rejectedWith(/Veashi read-back failed \(gateway mirror\)/);
    });
  });

  describe("minThreshold, creationTimeout, the court fee and USDC across the steps", () => {
    it("step 1 sets the ForeignGateway's minThreshold before the HomeGateway exists, step 2 the HomeGateway's", async () => {
      await installStandIn();
      await runTags([VEASHI_TAGS.foreign]);
      const [deployer] = await ethers.getSigners();
      const foreign = ForeignGateway__factory.connect(
        (await deployments.get(DEPLOYMENT_NAMES.foreignGateway)).address,
        deployer
      );
      expect(await foreign.minThreshold()).to.equal(2n);
      expect(await deployments.getOrNull(DEPLOYMENT_NAMES.homeGateway)).to.not.exist;

      await runTags([VEASHI_TAGS.home]);
      const { home } = await contracts();
      expect([await home.minThreshold(), await home.creationTimeout()]).to.deep.equal([2n, DEFAULT_CREATION_TIMEOUT]);
    });

    it("a non-default minThreshold and creationTimeout land on chain and read back clean", async () => {
      await installStandIn({ minThreshold: { foreign: 2, home: 1 }, creationTimeout: 3n * DAY });
      const p = standInParameters();
      expect([p.minThreshold, p.creationTimeout]).to.deep.equal([{ foreign: 2, home: 1 }, 3n * DAY]);
      const fromBlock = (await ethers.provider.getBlockNumber()) + 1;
      await runTags(ALL_TAGS);
      const { deployer, foreign, home, ruler } = await contracts();
      expect([await foreign.minThreshold(), await home.minThreshold(), await home.creationTimeout()]).to.deep.equal([
        2n,
        1n,
        3n * DAY,
      ]);
      const changed = await home.queryFilter(home.filters.CreationTimeoutChanged(), fromBlock);
      expect(changed.map((e) => e.args._creationTimeout)).to.deep.equal([3n * DAY]);
      const [foreignSnapshot, homeSnapshot] = [await readForeignGateway(foreign, p), await readHomeGateway(home)];
      expect(
        foreignProblems(foreignSnapshot, p, { governor: deployer.address, homeGateway: await home.getAddress() })
      ).to.deep.equal([]);
      expect(
        homeProblems(homeSnapshot, p, {
          governor: deployer.address,
          arbitrator: await ruler.getAddress(),
          foreignGateway: await foreign.getAddress(),
        })
      ).to.deep.equal([]);
      expect(mirrorProblems(foreignSnapshot, homeSnapshot)).to.deep.equal([]);
    });

    it("between step 1 and step 3 the Lightbulb's court has no fee: its disputes revert and the read-back names the revert", async () => {
      await installStandIn();
      const p = standInParameters();
      await runTags([VEASHI_TAGS.foreign]);
      const [deployer, user] = await ethers.getSigners();
      const foreign = ForeignGateway__factory.connect(
        (await deployments.get(DEPLOYMENT_NAMES.foreignGateway)).address,
        deployer
      );
      const lightbulb = GatewayLightbulb__factory.connect(
        (await deployments.get(DEPLOYMENT_NAMES.lightbulb)).address,
        user
      );
      await expect(lightbulb["requestSwitch()"]({ value: ethers.parseEther("0.01") })).to.be.revertedWithCustomError(
        foreign,
        "CourtNotSupported"
      );
      const snapshot = await readForeignGateway(foreign, p);
      expect(snapshot.lightbulbCost).to.deep.equal({ error: `CourtNotSupported(${p.court.id})` });
      const problems = foreignProblems(snapshot, p, { governor: deployer.address, homeGateway: ethers.ZeroAddress });
      expect(problems).to.include(
        `ForeignGateway: arbitrationCost(Lightbulb extraData) reverts CourtNotSupported(${p.court.id}): ` +
          `the court ${p.court.id} needs its juror fee (changeCourtJurorFee)`
      );
    });

    it("step 3 refuses before any transaction when the USDC address has no code (InvalidFeeToken)", async () => {
      await installStandIn();
      await runTags([VEASHI_TAGS.foreign, VEASHI_TAGS.home]);
      await network.provider.send("hardhat_setCode", [MAINNET_DEFAULTS.usdc.address, "0x"]);
      const [deployer] = await ethers.getSigners();
      const nonce = await ethers.provider.getTransactionCount(deployer.address);
      await expect(runTags([VEASHI_TAGS.foreignConfigure])).to.be.rejectedWith(
        new RegExp(`usdc.address ${MAINNET_DEFAULTS.usdc.address} has no code on hardhat; it is not a token`)
      );
      expect(await ethers.provider.getTransactionCount(deployer.address)).to.equal(nonce);
    });
  });

  describe("ruler choice ([O10])", () => {
    it("deploys a dedicated KlerosCoreRuler proxy by default, under a Veashi name, governed by the deployer", async () => {
      await installStandIn();
      await runTags(ALL_TAGS);
      const { deployer, home, ruler } = await contracts();
      const deployment = await deployments.get(DEPLOYMENT_NAMES.ruler);
      expect(await home.arbitrator()).to.equal(deployment.address);
      expect(await ruler.governor()).to.equal(deployer.address);
      expect((await ruler.courts(1)).feeForJuror).to.equal(MAINNET_DEFAULTS.court.feeForJuror);
      expect(await deployments.getOrNull("KlerosCoreRuler")).to.not.exist;
    });

    it("reuses an existing ruler without redeploying it and takes its manual mode for the HomeGateway", async () => {
      const existing = await existingRuler(MAINNET_DEFAULTS.court.feeForJuror);
      const address = await existing.getAddress();
      await installStandIn({ ruler: { kind: "existing", address } });
      await runTags(ALL_TAGS);
      const { deployer, home } = await contracts();
      expect(await home.arbitrator()).to.equal(address);
      expect(await deployments.getOrNull(DEPLOYMENT_NAMES.ruler)).to.not.exist;
      expect(await existing.rulers(await home.getAddress())).to.equal(deployer.address);
      expect((await existing.settings(await home.getAddress())).rulingMode).to.equal(1n);
    });

    it("rejects an existing ruler whose manual mode for the HomeGateway belongs to someone else", async () => {
      const existing = await existingRuler(MAINNET_DEFAULTS.court.feeForJuror);
      const [deployer, , , squatter] = await ethers.getSigners();
      await installStandIn({
        ruler: { kind: "existing", address: await existing.getAddress() },
      });
      await runTags(["VeashiForeign"]);
      // The HomeGateway proxy will be the deployer's second contract of the home script (implementation, then proxy).
      const nonce = await ethers.provider.getTransactionCount(deployer.address);
      const predicted = ethers.getCreateAddress({
        from: deployer.address,
        nonce: nonce + 1,
      });
      await (await existing.connect(squatter).changeRulingModeToManual(predicted)).wait();

      await expect(runTags(["VeashiHome"])).to.be.rejectedWith(
        /already names .* as the ruler of the HomeGateway .* is not accepted/
      );
      expect(await existing.rulers(predicted)).to.equal(squatter.address);
    });

    it("setManualRuling refuses a HomeGateway whose ruler is already another account", async () => {
      const existing = await existingRuler(MAINNET_DEFAULTS.court.feeForJuror);
      const [deployer, , , squatter] = await ethers.getSigners();
      const target = ethers.Wallet.createRandom().address;
      await (await existing.connect(squatter).changeRulingModeToManual(target)).wait();
      await expect(setManualRuling(existing, target, deployer.address)).to.be.rejectedWith(/is not accepted/);
    });

    it("stops before deploying the HomeGateway when the ruler's arbitration cost differs from the parameters", async () => {
      const existing = await existingRuler(MAINNET_DEFAULTS.court.feeForJuror * 2n);
      await installStandIn({
        ruler: { kind: "existing", address: await existing.getAddress() },
      });
      await runTags(["VeashiForeign"]);
      await expect(runTags(["VeashiHome"])).to.be.rejectedWith(/arbitration cost mismatch/);
      expect(await deployments.getOrNull(DEPLOYMENT_NAMES.homeGateway)).to.not.exist;
    });

    it("the ruler deployed from the mainnet fee and court charges the bot's referenceCaseCostEth for the Lightbulb, under 0.000001 ETH ([L7], [O6])", async () => {
      const botConfig = JSON.parse(
        fs.readFileSync(path.join(REPO_ROOT, "bots", "gateway-balancer", "config", "mainnet.example.json"), "utf8")
      );
      const referenceCaseCostEth: string = botConfig.refill.pairs["base-arbitrum"].referenceCaseCostEth;
      await installStandIn(); // the stand-in keeps MAINNET_DEFAULTS' court, fee and ruler choice
      const p = standInParameters();
      expect(p.court).to.deep.equal(MAINNET_DEFAULTS.court);
      expect(p.ruler).to.deep.equal(MAINNET_DEFAULTS.ruler);
      await runTags(["VeashiForeign", "VeashiHome"]);
      const ruler = KlerosCoreRuler__factory.connect(
        (await deployments.get(DEPLOYMENT_NAMES.ruler)).address,
        ethers.provider
      );
      const extraData = await GatewayLightbulb__factory.connect(
        (await deployments.get(DEPLOYMENT_NAMES.lightbulb)).address,
        ethers.provider
      ).arbitratorExtraData();
      const cost = await ruler["arbitrationCost(bytes)"](extraData);
      expect(cost).to.equal(ethers.parseEther(referenceCaseCostEth));
      expect(cost < ethers.parseEther("0.000001")).to.equal(true);
      expect(cost).to.equal(390_000_000_000n); // 1.3e11 wei x 3 jurors, about $0.001
    });
  });
});
