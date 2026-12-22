import { HardhatRuntimeEnvironment } from "hardhat/types";
import { DeployFunction } from "hardhat-deploy/types";
import { ForeignGateway__factory, HomeGateway__factory } from "../typechain-types";
import { deployUpgradable } from "./utils/deployUpgradable";
import {
  assertCaseCost,
  assertNoProblems,
  assertNoVeashiMock,
  counterpartDeployment,
  counterpartProvider,
  DEPLOYMENT_NAMES,
  deployedGatewayVersionProblems,
  deployerAddress,
  deployOrReuseRuler,
  gatewayVersionProblems,
  homeProblems,
  readHomeGateway,
  setManualRuling,
  skipUnlessVeashiChain,
  VEASHI_TAGS,
  veashiParameters,
} from "./utils/veashi";

// Veashi, step 2 of 3, on Arbitrum: the mock arbitrator (KlerosCoreRuler), the HomeGateway proxy with the
// ForeignGateway's oracles mirrored, then the ruler's manual mode for the HomeGateway, from the deployer, in this run,
// then the HomeGateway's minThreshold and creationTimeout. Needs deployments/base/VeashiForeignGateway.json from step 1,
// a fresh one: the two-step gateways (ForeignGateway 0.9.0, HomeGateway 0.9.3) are never upgraded in place from 0.8.0
// proxies. Needs the base RPC (BASE_RPC) too: before any transaction it reads the ForeignGateway's version() and live
// minThreshold. A recorded 0.9.0 HomeGateway is accepted (same storage layout as 0.9.3), but this step cannot upgrade it
// in place: hardhat-deploy deploys the 0.9.3 implementation, then its upgradeToAndCall calls initialize again, which
// reverts, and the proxy is left as it was. The governor upgrades it to the recorded implementation by hand
// (upgradeToAndCall with empty data), then this step runs again; the read-back requires version() 0.9.3.

const SCRIPT = "11-veashi-home-gateway";

const deployVeashiHomeGateway: DeployFunction = async (hre: HardhatRuntimeEnvironment) => {
  const p = veashiParameters(hre, "home");
  await assertNoVeashiMock(hre, SCRIPT);
  const deployer = await deployerAddress(hre);
  console.log("Veashi %s: %s parameters, deployer %s", SCRIPT, p.set, deployer);
  const foreignGateway = await counterpartDeployment(hre, "home", DEPLOYMENT_NAMES.foreignGateway);

  // Before any transaction. The ForeignGateway on Base must be the one step 1 deploys (0.9.0), and its live
  // minThreshold at least the HomeGateway's parameter: a HomeGateway minimum above it makes the delivery of a dispute
  // relayed with a threshold in between revert. A recorded HomeGateway proxy, which deployUpgradable would upgrade in
  // place, must be a two-step gateway too.
  const foreignProvider = await counterpartProvider(hre, "home");
  assertNoProblems(
    "ForeignGateway",
    await deployedGatewayVersionProblems("ForeignGateway", foreignGateway.address, foreignProvider)
  );
  const foreignMinThreshold = await ForeignGateway__factory.connect(
    foreignGateway.address,
    foreignProvider
  ).minThreshold();
  assertNoProblems(
    "gateway mirror",
    BigInt(p.minThreshold.home) <= foreignMinThreshold
      ? []
      : [
          `ForeignGateway ${foreignGateway.address} has minThreshold ${foreignMinThreshold}, below minThreshold.home ` +
            `${p.minThreshold.home}: a dispute relayed with a threshold in between would never be delivered. Run ` +
            `step 1 (${VEASHI_TAGS.foreign}) first, or lower minThreshold.home`,
        ]
  );
  const recordedGateway = await hre.deployments.getOrNull(DEPLOYMENT_NAMES.homeGateway);
  if (recordedGateway) {
    assertNoProblems(
      "HomeGateway",
      await gatewayVersionProblems("HomeGateway", recordedGateway.address, hre.ethers.provider)
    );
  }

  const ruler = await deployOrReuseRuler(hre, p, deployer);
  await assertCaseCost(ruler, p);

  // Same oracle IDs in the same order as the ForeignGateway: oracle i's dispute-leg adapter on this chain is inbound,
  // its ruling-leg reporter here and adapter on Base are outbound.
  const home = p.addresses.home;
  const deployment = await deployUpgradable(hre.deployments, DEPLOYMENT_NAMES.homeGateway, {
    contract: "HomeGateway",
    proxyAlias: "UUPSProxy",
    from: deployer,
    args: [
      deployer, // governor
      await ruler.getAddress(),
      p.foreignChainId,
      foreignGateway.address,
      home.yaho,
      home.yaru,
      home.oracles,
    ],
    log: true,
  });

  assertNoProblems(
    "HomeGateway",
    await deployedGatewayVersionProblems("HomeGateway", deployment.address, hre.ethers.provider)
  );

  // The first caller of changeRulingModeToManual becomes the HomeGateway's ruler, and until it is set every
  // createReceivedDispute reverts RulingModeNotSet (a delivery is still recorded): done now, by the deployer, before
  // any other transaction of this run.
  await setManualRuling(ruler, deployment.address, deployer);

  // Each sent only when it differs: initialize leaves minThreshold at 0 and creationTimeout at 7 days. The
  // ForeignGateway's live minThreshold, which this one must not exceed, was checked above (and again by step 3's mirror
  // read-back).
  const gateway = HomeGateway__factory.connect(deployment.address, await hre.ethers.getSigner(deployer));
  if ((await gateway.minThreshold()) !== BigInt(p.minThreshold.home)) {
    await (await gateway.changeMinThreshold(p.minThreshold.home)).wait();
    console.log("Veashi %s: changeMinThreshold(%s)", SCRIPT, p.minThreshold.home);
  }
  if ((await gateway.creationTimeout()) !== p.creationTimeout) {
    await (await gateway.changeCreationTimeout(p.creationTimeout)).wait();
    console.log("Veashi %s: changeCreationTimeout(%s)", SCRIPT, p.creationTimeout);
  }

  const expected = {
    governor: deployer,
    arbitrator: await ruler.getAddress(),
    foreignGateway: foreignGateway.address,
  };
  assertNoProblems("HomeGateway", homeProblems(await readHomeGateway(gateway), p, expected));
  console.log(
    "Veashi %s: HomeGateway %s read back, ruler %s in manual mode",
    SCRIPT,
    deployment.address,
    expected.arbitrator
  );
};

deployVeashiHomeGateway.tags = [VEASHI_TAGS.home];
deployVeashiHomeGateway.skip = async ({ network }) => skipUnlessVeashiChain(network, "home", SCRIPT);

export default deployVeashiHomeGateway;
