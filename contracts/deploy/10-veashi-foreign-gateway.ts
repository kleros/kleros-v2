import { ZeroAddress } from "ethers";
import { HardhatRuntimeEnvironment } from "hardhat/types";
import { DeployFunction } from "hardhat-deploy/types";
import { ForeignGateway__factory } from "../typechain-types";
import { deployUpgradable } from "./utils/deployUpgradable";
import { getContractOrDeploy } from "./utils/getContractOrDeploy";
import {
  assertNoProblems,
  assertNoVeashiMock,
  DEPLOYMENT_NAMES,
  deployedGatewayVersionProblems,
  deployerAddress,
  gatewayVersionProblems,
  lightbulbExtraData,
  lightbulbProblems,
  readLightbulb,
  skipUnlessVeashiChain,
  VEASHI_TAGS,
  veashiParameters,
} from "./utils/veashi";

// Veashi, step 1 of 3, on Base: the ForeignGateway proxy (home gateway left as a placeholder), its minThreshold and
// the GatewayLightbulb. Then 11-veashi-home-gateway on Arbitrum, then 12-veashi-foreign-configure on Base.
// Parameters: deploy/utils/veashi/parameters.ts. Requires VEASHI_KEEPER_ADDRESS (the bot's address) on a live network.
// The two-step gateways (ForeignGateway 0.9.0, HomeGateway 0.9.3) need fresh proxies: never upgrade a 0.8.0
// VeashiForeignGateway or VeashiHomeGateway in place (new storage and a changed ReceivedDispute layout). Move every old
// Veashi* record out of deployments/ first, the GatewayLightbulb's included: before any transaction this step refuses a
// ForeignGateway record whose version() is not a two-step one, and a Lightbulb record (reused as is) not bound to the
// ForeignGateway the run keeps. After the deploy it reads back version() 0.9.0.

const SCRIPT = "10-veashi-foreign-gateway";

const deployVeashiForeignGateway: DeployFunction = async (hre: HardhatRuntimeEnvironment) => {
  // Validated before any transaction: oracles, selection, threshold, fees, rates and the keeper.
  const p = veashiParameters(hre, "foreign");
  await assertNoVeashiMock(hre, SCRIPT);
  const deployer = await deployerAddress(hre);
  console.log("Veashi %s: %s parameters, deployer %s, keeper %s", SCRIPT, p.set, deployer, p.keeper);

  // Records from an earlier deploy, before any transaction. deployUpgradable would upgrade a recorded proxy in place,
  // so it must already be a two-step gateway. getContractOrDeploy reuses a recorded Lightbulb without comparing its
  // constructor arguments, so it must be bound to the recorded ForeignGateway, with the parameters' court and template.
  const provider = hre.ethers.provider;
  const recordedGateway = await hre.deployments.getOrNull(DEPLOYMENT_NAMES.foreignGateway);
  if (recordedGateway) {
    assertNoProblems(
      "ForeignGateway",
      await gatewayVersionProblems("ForeignGateway", recordedGateway.address, provider)
    );
  }
  const recordedLightbulb = await hre.deployments.getOrNull(DEPLOYMENT_NAMES.lightbulb);
  if (recordedLightbulb) {
    const lightbulb = await readLightbulb(recordedLightbulb.address, provider);
    assertNoProblems(
      "GatewayLightbulb",
      recordedGateway
        ? lightbulbProblems(lightbulb, p, { gateway: recordedGateway.address })
        : [
            `${DEPLOYMENT_NAMES.lightbulb} ${lightbulb.address} is recorded but ${DEPLOYMENT_NAMES.foreignGateway} is ` +
              `not: this run would deploy a new ForeignGateway and reuse that Lightbulb, bound to ${lightbulb.gateway}; ` +
              "move every old Veashi* record out of deployments/ together",
          ]
    );
  }

  // Only the home gateway is a placeholder (the zero address: no message can come from it), set by
  // 12-veashi-foreign-configure. Yaho, Yaru and the oracles are meant to stay as `initialize` sets them: the governor
  // can change them (changeYaho, changeYaru, setOracleReporter, setOracleEnabled), but step 3
  // (12-veashi-foreign-configure) reads them back against the SDK addresses, so a re-run of step 3 fails after any such
  // change. Step 2 reads back the HomeGateway's own Yaho, Yaru and oracles the same way.
  const foreign = p.addresses.foreign;
  const gateway = await deployUpgradable(hre.deployments, DEPLOYMENT_NAMES.foreignGateway, {
    contract: "ForeignGateway",
    proxyAlias: "UUPSProxy",
    from: deployer,
    args: [
      deployer, // governor
      p.keeper,
      p.homeChainId,
      ZeroAddress, // home gateway placeholder
      foreign.yaho,
      foreign.yaru,
      p.homeNativeRate,
      foreign.oracles.map((oracle) => ({ ...oracle, enabled: true })), // IDs 0..n-1 in order
      p.defaultOracleIds,
      p.defaultThreshold,
    ],
    log: true,
  });

  // Before the HomeGateway exists (step 2 sets its own, at most this one), and while the default selection set by
  // `initialize` meets it: changeMinThreshold refuses a minimum above the default threshold.
  assertNoProblems("ForeignGateway", await deployedGatewayVersionProblems("ForeignGateway", gateway.address, provider));
  const foreignGateway = ForeignGateway__factory.connect(gateway.address, await hre.ethers.getSigner(deployer));
  if ((await foreignGateway.minThreshold()) !== BigInt(p.minThreshold.foreign)) {
    await (await foreignGateway.changeMinThreshold(p.minThreshold.foreign)).wait();
    console.log("Veashi %s: changeMinThreshold(%s)", SCRIPT, p.minThreshold.foreign);
  }
  const minThreshold = await foreignGateway.minThreshold();
  assertNoProblems(
    "ForeignGateway",
    minThreshold === BigInt(p.minThreshold.foreign)
      ? []
      : [`ForeignGateway: minThreshold ${minThreshold}, expected ${p.minThreshold.foreign}`]
  );

  const lightbulb = await getContractOrDeploy(hre, DEPLOYMENT_NAMES.lightbulb, {
    contract: "GatewayLightbulb",
    from: deployer,
    args: [gateway.address, lightbulbExtraData(p), p.lightbulb.templateId, p.lightbulb.templateUri],
    log: true,
  });
  assertNoProblems(
    "GatewayLightbulb",
    lightbulbProblems(await readLightbulb(await lightbulb.getAddress(), provider), p, { gateway: gateway.address })
  );
};

deployVeashiForeignGateway.tags = [VEASHI_TAGS.foreign];
deployVeashiForeignGateway.skip = async ({ network }) => skipUnlessVeashiChain(network, "foreign", SCRIPT);

export default deployVeashiForeignGateway;
