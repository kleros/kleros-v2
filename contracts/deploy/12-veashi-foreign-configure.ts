import { getAddress } from "ethers";
import { HardhatRuntimeEnvironment } from "hardhat/types";
import { DeployFunction } from "hardhat-deploy/types";
import { ForeignGateway__factory, HomeGateway__factory } from "../typechain-types";
import {
  assertNoProblems,
  assertNoVeashiMock,
  counterpartDeployment,
  counterpartProvider,
  DEPLOYMENT_NAMES,
  deployedGatewayVersionProblems,
  deployerAddress,
  foreignProblems,
  lightbulbProblems,
  mirrorProblems,
  readForeignGateway,
  readHomeGateway,
  readLightbulb,
  skipUnlessVeashiChain,
  VEASHI_TAGS,
  veashiParameters,
} from "./utils/veashi";

// Veashi, step 3 of 3, on Base: point the ForeignGateway at the HomeGateway, set the juror fee of the Lightbulb's
// court, the bridging cost of every oracle, accept USDC at a non-zero rate, then read both gateways back (including
// minThreshold, home at most foreign, and the Lightbulb's arbitrationCost, which must not revert).
// Needs deployments/arbitrum/VeashiHomeGateway.json from step 2 and the arbitrum RPC (ARBITRUM_RPC) for the checks.
// Before any transaction it refuses a gateway whose version() is not the one steps 1 and 2 deploy (ForeignGateway 0.9.0,
// HomeGateway 0.9.3; a leftover 0.8.0 record would otherwise have the live one-step ForeignGateway repointed by
// changeHomeGateway) and a GatewayLightbulb not bound to this ForeignGateway with the parameters' court and template.
// Every call is made by the governor (the deployer) and skipped when the value is already set: re-running is safe.
// The USDC rate is the exception: the keeper (the bot) maintains it after launch, so the parameter is only its initial
// value, set while the rate is still 0; a re-run keeps whatever rate the gateway holds and only reports the difference.

const SCRIPT = "12-veashi-foreign-configure";

const configureVeashiForeignGateway: DeployFunction = async (hre: HardhatRuntimeEnvironment) => {
  const p = veashiParameters(hre, "foreign");
  await assertNoVeashiMock(hre, SCRIPT);
  // changeAcceptedFeeTokens reverts InvalidFeeToken for an address without code: refused here, before any transaction.
  if ((await hre.ethers.provider.getCode(p.usdc.address)) === "0x") {
    throw new Error(`Veashi: usdc.address ${p.usdc.address} has no code on ${hre.network.name}; it is not a token`);
  }
  const deployer = await deployerAddress(hre);
  console.log("Veashi %s: %s parameters, deployer %s", SCRIPT, p.set, deployer);
  const foreignDeployment = await hre.deployments.get(DEPLOYMENT_NAMES.foreignGateway);
  const homeDeployment = await counterpartDeployment(hre, "foreign", DEPLOYMENT_NAMES.homeGateway);
  // Before any transaction: both gateways are the versions steps 1 and 2 deploy, and the Lightbulb (fixed at
  // construction) is bound to this ForeignGateway with the parameters' court and template.
  const homeProvider = await counterpartProvider(hre, "foreign");
  assertNoProblems(
    "ForeignGateway",
    await deployedGatewayVersionProblems("ForeignGateway", foreignDeployment.address, hre.ethers.provider)
  );
  assertNoProblems(
    "HomeGateway",
    await deployedGatewayVersionProblems("HomeGateway", homeDeployment.address, homeProvider)
  );
  const lightbulb = await readLightbulb(
    (await hre.deployments.get(DEPLOYMENT_NAMES.lightbulb)).address,
    hre.ethers.provider
  );
  assertNoProblems("GatewayLightbulb", lightbulbProblems(lightbulb, p, { gateway: foreignDeployment.address }));
  const gateway = ForeignGateway__factory.connect(foreignDeployment.address, await hre.ethers.getSigner(deployer));
  const send = async (what: string, tx: Promise<{ wait: () => Promise<unknown> }>) => {
    await (await tx).wait();
    console.log("Veashi %s: %s", SCRIPT, what);
  };

  if (getAddress(await gateway.homeGateway()) !== getAddress(homeDeployment.address)) {
    await send(`changeHomeGateway(${homeDeployment.address})`, gateway.changeHomeGateway(homeDeployment.address));
  }
  // Required: a court without a mirrored juror fee reverts CourtNotSupported (no fallback to another court), so until
  // this is set the Lightbulb's createDispute reverts. The read-back checks its arbitrationCost.
  if ((await gateway.feeForJuror(p.court.id)) !== p.court.feeForJuror) {
    await send(
      `changeCourtJurorFee(${p.court.id}, ${p.court.feeForJuror})`,
      gateway.changeCourtJurorFee(p.court.id, p.court.feeForJuror)
    );
  }
  for (const oracle of p.oracles) {
    if ((await gateway.oracleBridgingCost(oracle.id)) !== oracle.bridgingCost) {
      await send(
        `setOracleBridgingCost(${oracle.id} ${oracle.bridge}, ${oracle.bridgingCost})`,
        gateway.setOracleBridgingCost(oracle.id, oracle.bridgingCost)
      );
    }
  }
  const usdc = await gateway.currencyRates(p.usdc.address);
  if (!usdc.feePaymentAccepted) {
    await send(
      `changeAcceptedFeeTokens(${p.usdc.address}, true)`,
      gateway.changeAcceptedFeeTokens(p.usdc.address, true)
    );
  }
  if (usdc.rateInEth === 0n) {
    await send(
      `changeCurrencyRates(${p.usdc.address}, ${p.usdc.rateInEth}, ${p.usdc.rateDecimals})`,
      gateway.changeCurrencyRates(p.usdc.address, p.usdc.rateInEth, p.usdc.rateDecimals)
    );
  } else if (usdc.rateInEth !== p.usdc.rateInEth || Number(usdc.rateDecimals) !== p.usdc.rateDecimals) {
    console.log(
      "Veashi %s: keeping the USDC rate %s/10^%s the gateway holds (keeper-maintained); the parameter %s/10^%s is the initial rate only",
      SCRIPT,
      usdc.rateInEth,
      usdc.rateDecimals,
      p.usdc.rateInEth,
      p.usdc.rateDecimals
    );
  }

  // Read-back on both chains: the ForeignGateway against the parameters, the HomeGateway against the ForeignGateway.
  const foreign = await readForeignGateway(gateway, p);
  assertNoProblems(
    "ForeignGateway",
    foreignProblems(foreign, p, {
      governor: deployer,
      homeGateway: homeDeployment.address,
    })
  );
  const homeGateway = HomeGateway__factory.connect(homeDeployment.address, homeProvider);
  assertNoProblems("gateway mirror", mirrorProblems(foreign, await readHomeGateway(homeGateway)));
  console.log("Veashi %s: ForeignGateway %s configured and read back; oracle lists mirror", SCRIPT, foreign.address);
};

configureVeashiForeignGateway.tags = [VEASHI_TAGS.foreignConfigure];
configureVeashiForeignGateway.skip = async ({ network }) => skipUnlessVeashiChain(network, "foreign", SCRIPT);

export default configureVeashiForeignGateway;
