import fs from "fs";
import os from "os";
import path from "path";
import { expect } from "chai";
import hre, { deployments, ethers } from "hardhat";
import { DeployFunction } from "hardhat-deploy/types";
import { Network } from "hardhat/types";
import deployVeashiForeignGateway from "../../deploy/10-veashi-foreign-gateway";
import deployVeashiHomeGateway from "../../deploy/11-veashi-home-gateway";
import configureVeashiForeignGateway from "../../deploy/12-veashi-foreign-configure";
import {
  assertNoVeashiMock,
  counterpartDeployment,
  DEFAULT_CREATION_TIMEOUT,
  DEPLOYMENT_NAMES,
  FOREIGN_GATEWAY_VERSION,
  HOME_GATEWAY_VERSION,
  KEEPER_ENV,
  lightbulbExtraData,
  MAINNET_DEFAULTS,
  mainnetParameters,
  MIN_CREATION_TIMEOUT,
  parameterProblems,
  readHomeGateway,
  resolveKeeper,
  standInParameters,
  SUPPORTED_GATEWAY_VERSIONS,
  VEASHI_MOCK_MARKERS,
  VEASHI_TAGS,
} from "../../deploy/utils/veashi";
import {
  ForeignGateway__factory,
  GatewayLightbulb__factory,
  HomeGateway__factory,
  KlerosCoreRuler__factory,
} from "../../typechain-types";
import { ALL_TAGS, installStandIn, isolate, REPO_ROOT, runTags, syntheticHre } from "./fixture";

const SCRIPTS: Array<[string, DeployFunction, "base" | "arbitrum"]> = [
  ["10-veashi-foreign-gateway", deployVeashiForeignGateway, "base"],
  ["11-veashi-home-gateway", deployVeashiHomeGateway, "arbitrum"],
  ["12-veashi-foreign-configure", configureVeashiForeignGateway, "base"],
];
const CHAIN_IDS = { base: 8453, arbitrum: 42161 } as const;
const VALID_KEEPER = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed"; // EIP-55 example

const network = (name: string, chainId: number, live = true) =>
  ({
    ...hre.network,
    name,
    live,
    config: { ...hre.network.config, chainId },
  }) as unknown as Network;

interface StorageVariable {
  label: string;
  slot: string;
  offset: number;
  type: string;
}
interface StorageType {
  encoding: string;
  label: string;
  numberOfBytes: string;
  key?: string;
  value?: string;
  base?: string;
  members?: StorageVariable[];
}
/** solc's `storageLayout` output: each entry also names its AST id and contract, each type id holds AST ids. */
interface SolcStorageLayout {
  storage: StorageVariable[];
  types: Record<string, StorageType> | null;
}

/** A storage layout without the AST ids, which change with every source edit: what an upgrade in place must keep. */
function withoutAstIds(layout: SolcStorageLayout) {
  const id = (type: string) => type.replace(/(t_(?:struct|contract|enum|userDefinedValueType)\([^()]*\))\d+/g, "$1");
  const variable = ({ label, slot, offset, type }: StorageVariable) => ({ label, slot, offset, type: id(type) });
  const types: Record<string, StorageType> = {};
  for (const [typeId, { key, value, base, members, ...rest }] of Object.entries(layout.types ?? {})) {
    types[id(typeId)] = {
      ...rest,
      ...(key === undefined ? {} : { key: id(key) }),
      ...(value === undefined ? {} : { value: id(value) }),
      ...(base === undefined ? {} : { base: id(base) }),
      ...(members === undefined ? {} : { members: members.map(variable) }),
    };
  }
  return { storage: layout.storage.map(variable), types };
}

/** The SDK's route files, read directly: an oracle independent of the getters the parameters call. */
const sdkRoute = (source: number, destination: number): Record<string, string> =>
  JSON.parse(
    fs.readFileSync(
      path.join(
        REPO_ROOT,
        "node_modules",
        "@kleros",
        "veashi-sdk",
        "dist",
        "addresses",
        `${source}-${destination}.json`
      ),
      "utf8"
    )
  );

describe("Veashi deploy scripts: guards", function () {
  this.timeout(120_000);
  isolate();

  describe("keeper on a live network", () => {
    const cases: Array<[string, string | undefined, RegExp]> = [
      ["missing", undefined, /VEASHI_KEEPER_ADDRESS is not set/],
      ["malformed", "0x1234", /VEASHI_KEEPER_ADDRESS is not a valid address/],
      ["bad checksum", "0x00000000000000000000000000000000000b07B0", /VEASHI_KEEPER_ADDRESS is not a valid address/],
      ["zero", ethers.ZeroAddress, /VEASHI_KEEPER_ADDRESS is the zero address/],
    ];
    for (const [script, deploy, chain] of SCRIPTS) {
      for (const [label, value, error] of cases) {
        it(`${script} refuses a ${label} keeper on a live ${chain} before any deployment or transaction`, async () => {
          if (value === undefined) delete process.env[KEEPER_ENV];
          else process.env[KEEPER_ENV] = value;
          const [deployer] = await ethers.getSigners();
          const nonce = await ethers.provider.getTransactionCount(deployer.address);
          const block = await ethers.provider.getBlockNumber();
          const recorded = Object.keys(await deployments.all());
          const { hre: live, spies } = syntheticHre(hre, chain, CHAIN_IDS[chain]);
          expect(await deploy.skip!(live)).to.equal(false); // it is the script's own chain
          await expect(deploy(live)).to.be.rejectedWith(error);
          expect(spies.calls).to.deep.equal([]);
          expect(await ethers.provider.getTransactionCount(deployer.address)).to.equal(nonce);
          expect(await ethers.provider.getBlockNumber()).to.equal(block);
          expect(Object.keys(await deployments.all())).to.deep.equal(recorded);
        });
      }
    }

    it("accepts a valid keeper and uses the stand-in only on the in-process hardhat network", () => {
      expect(resolveKeeper({ [KEEPER_ENV]: VALID_KEEPER })).to.equal(VALID_KEEPER);
      expect(resolveKeeper({ [KEEPER_ENV]: VALID_KEEPER.toLowerCase() })).to.equal(VALID_KEEPER);
      expect(() => resolveKeeper({})).to.throw(/is not set/);
      expect(resolveKeeper({}, VALID_KEEPER)).to.equal(VALID_KEEPER);
      expect(() => resolveKeeper({ [KEEPER_ENV]: "0xzz" }, VALID_KEEPER)).to.throw(/not a valid address/);
    });
  });

  describe("the other chain's deploy output on a live network", () => {
    const FOREIGN = "0x237FeF06261e45F39192f81B84F86e7Fb9d7Fedd";
    let dir: string;
    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "veashi-deployments-"));
    });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
    /** A live Arbitrum whose deployments folder is a temporary directory, never contracts/deployments. */
    const liveArbitrum = () => {
      const synthetic = syntheticHre(hre, "arbitrum", CHAIN_IDS.arbitrum);
      const config = { ...hre.config, paths: { ...hre.config.paths, deployments: dir } };
      Object.defineProperty(synthetic.hre, "config", { value: config });
      return synthetic;
    };

    it("reads deployments/base/<name>.json by path, checks its chain id and names a missing file", async () => {
      const { hre: live } = liveArbitrum();
      const file = path.join(dir, "base", "VeashiForeignGateway.json");
      await expect(counterpartDeployment(live, "home", "VeashiForeignGateway")).to.be.rejectedWith(file);
      fs.mkdirSync(path.join(dir, "base"));
      fs.writeFileSync(file, JSON.stringify({ address: FOREIGN }));
      fs.writeFileSync(path.join(dir, "base", ".chainId"), "8453");
      expect((await counterpartDeployment(live, "home", "VeashiForeignGateway")).address).to.equal(FOREIGN);
      fs.writeFileSync(path.join(dir, "base", ".chainId"), "84532");
      await expect(counterpartDeployment(live, "home", "VeashiForeignGateway")).to.be.rejectedWith(
        /does not record chain 8453/
      );
    });

    it("the home script refuses before any transaction when the Base deploy output is missing", async () => {
      process.env[KEEPER_ENV] = VALID_KEEPER;
      const [deployer] = await ethers.getSigners();
      const nonce = await ethers.provider.getTransactionCount(deployer.address);
      const { hre: live, spies } = liveArbitrum();
      await expect(deployVeashiHomeGateway(live)).to.be.rejectedWith(/VeashiForeignGateway\.json does not exist/);
      expect(spies.calls).to.deep.equal([]);
      expect(await ethers.provider.getTransactionCount(deployer.address)).to.equal(nonce);
    });
  });

  describe("mainnet parameters", () => {
    it("resolve every Yaho, Yaru, reporter and adapter to the SDK's 8453 <-> 42161 addresses", () => {
      const p = mainnetParameters({ [KEEPER_ENV]: VALID_KEEPER });
      expect([p.set, p.foreignChainId, p.homeChainId, p.keeper]).to.deep.equal(["mainnet", 8453, 42161, VALID_KEEPER]);
      const baseToArbitrum = sdkRoute(8453, 42161); // Yaho and reporters on Base, Yaru and adapters on Arbitrum
      const arbitrumToBase = sdkRoute(42161, 8453); // Yaho and reporters on Arbitrum, Yaru and adapters on Base
      expect(p.oracles.map((o) => o.bridge)).to.deep.equal(["ccip", "lz", "axelar"]);
      expect(p.addresses.foreign.yaho).to.equal(baseToArbitrum.yaho);
      expect(p.addresses.foreign.yaru).to.equal(arbitrumToBase.yaru);
      expect(p.addresses.home.yaho).to.equal(arbitrumToBase.yaho);
      expect(p.addresses.home.yaru).to.equal(baseToArbitrum.yaru);
      p.oracles.forEach(({ bridge }, id) => {
        expect(p.addresses.foreign.oracles[id], `foreign ${bridge}`).to.deep.equal({
          outboundReporter: baseToArbitrum[`${bridge}Reporter`],
          outboundAdapter: baseToArbitrum[`${bridge}Adapter`],
          inboundAdapter: arbitrumToBase[`${bridge}Adapter`],
        });
        expect(p.addresses.home.oracles[id], `home ${bridge}`).to.deep.equal({
          outboundReporter: arbitrumToBase[`${bridge}Reporter`],
          outboundAdapter: arbitrumToBase[`${bridge}Adapter`],
          inboundAdapter: baseToArbitrum[`${bridge}Adapter`],
        });
      });
      expect(parameterProblems(p)).to.deep.equal([]);
    });

    it("keep the defaults: CCIP 0, LayerZero 1, Axelar 2, selection [0,1,2], threshold 2", () => {
      expect(MAINNET_DEFAULTS.oracles.map((o) => o.id)).to.deep.equal([0, 1, 2]);
      expect(MAINNET_DEFAULTS.defaultOracleIds).to.deep.equal([0, 1, 2]);
      expect(MAINNET_DEFAULTS.defaultThreshold).to.equal(2);
      expect(MAINNET_DEFAULTS.ruler.kind).to.equal("deploy");
      for (const oracle of MAINNET_DEFAULTS.oracles) expect(oracle.bridgingCost > 0n).to.equal(true);
      expect(MAINNET_DEFAULTS.court.feeForJuror > 0n && MAINNET_DEFAULTS.usdc.rateInEth > 0n).to.equal(true);
    });

    it("keep minThreshold 2 on both gateways and leave creationTimeout at the HomeGateway's 7 days", () => {
      expect(MAINNET_DEFAULTS.minThreshold).to.deep.equal({ foreign: 2, home: 2 });
      expect(MAINNET_DEFAULTS.creationTimeout).to.equal(undefined);
      expect(DEFAULT_CREATION_TIMEOUT).to.equal(604_800n);
      const p = mainnetParameters({ [KEEPER_ENV]: VALID_KEEPER });
      expect([p.minThreshold, p.creationTimeout]).to.deep.equal([{ foreign: 2, home: 2 }, DEFAULT_CREATION_TIMEOUT]);
      const custom = mainnetParameters(
        { [KEEPER_ENV]: VALID_KEEPER },
        { ...MAINNET_DEFAULTS, creationTimeout: 86_400n }
      );
      expect(custom.creationTimeout).to.equal(86_400n);
    });
  });

  describe("parameter validation", () => {
    const invalid: Array<[string, Partial<typeof MAINNET_DEFAULTS>, RegExp]> = [
      [
        "a duplicate oracle ID",
        {
          oracles: [
            MAINNET_DEFAULTS.oracles[0],
            { ...MAINNET_DEFAULTS.oracles[1], id: 0 },
            MAINNET_DEFAULTS.oracles[2],
          ],
        },
        /duplicate oracle ID/,
      ],
      ["an unknown default oracle ID", { defaultOracleIds: [0, 1, 3] }, /defaultOracleIds: unknown oracle ID 3/],
      ["a duplicate default oracle ID", { defaultOracleIds: [0, 1, 1] }, /defaultOracleIds: duplicate oracle ID 1/],
      ["a zero threshold", { defaultThreshold: 0 }, /defaultThreshold 0 is outside 1\.\.3/],
      [
        "a threshold above the selection",
        { defaultOracleIds: [0, 2], defaultThreshold: 3 },
        /defaultThreshold 3 is outside 1\.\.2/,
      ],
      [
        "a zero bridging cost",
        {
          oracles: MAINNET_DEFAULTS.oracles.map((o) => ({
            ...o,
            bridgingCost: o.id === 1 ? 0n : o.bridgingCost,
          })),
        },
        /oracles\[1\]: bridgingCost must be non-zero/,
      ],
      [
        "a zero juror fee",
        { court: { ...MAINNET_DEFAULTS.court, feeForJuror: 0n } },
        /court.feeForJuror must be non-zero/,
      ],
      ["a zero USDC rate", { usdc: { ...MAINNET_DEFAULTS.usdc, rateInEth: 0n } }, /usdc.rateInEth/],
      ["another homeNativeRate", { homeNativeRate: 2n * 10n ** 18n }, /homeNativeRate must be 1e18/],
      [
        "a home minThreshold above the foreign one",
        { minThreshold: { foreign: 1, home: 2 } },
        /minThreshold.home 2 is above minThreshold.foreign 1/,
      ],
      [
        "a foreign minThreshold above the default threshold",
        { minThreshold: { foreign: 3, home: 2 } },
        /minThreshold.foreign 3 is above defaultThreshold 2/,
      ],
      [
        "a minThreshold above a lowered default threshold",
        { defaultThreshold: 1, minThreshold: { foreign: 2, home: 1 } },
        /minThreshold.foreign 2 is above defaultThreshold 1/,
      ],
      [
        "a negative minThreshold",
        { minThreshold: { foreign: 2, home: -1 } },
        /minThreshold.home -1 is not an integer >= 0/,
      ],
      [
        "a fractional minThreshold",
        { minThreshold: { foreign: 1.5, home: 1 } },
        /minThreshold.foreign 1.5 is not an integer >= 0/,
      ],
      ["a zero creationTimeout", { creationTimeout: 0n }, /creationTimeout must be non-zero/],
      [
        "a creationTimeout under a day (a units slip: 7 for 7 days)",
        { creationTimeout: 7n },
        /creationTimeout 7 s is below 86400 s \(1 day\): it is in seconds/,
      ],
      [
        "a creationTimeout one second under a day",
        { creationTimeout: MIN_CREATION_TIMEOUT - 1n },
        /creationTimeout 86399 s is below 86400 s/,
      ],
    ];
    it("accepts a creationTimeout of exactly one day", async () => {
      expect(MIN_CREATION_TIMEOUT).to.equal(86_400n);
      await installStandIn({ creationTimeout: MIN_CREATION_TIMEOUT });
      expect(parameterProblems(standInParameters())).to.deep.equal([]);
    });

    for (const [label, overrides, error] of invalid) {
      it(`rejects ${label} before any transaction`, async () => {
        await installStandIn(overrides);
        expect(() => standInParameters()).to.throw(error);
        const [deployer] = await ethers.getSigners();
        const nonce = await ethers.provider.getTransactionCount(deployer.address);
        for (const [, deploy] of SCRIPTS) await expect(deploy(hre)).to.be.rejectedWith(error);
        expect(await ethers.provider.getTransactionCount(deployer.address)).to.equal(nonce);
      });
    }
  });

  describe("chains", () => {
    const others: Array<[string, number, boolean]> = [
      ["mainnet", 1, true],
      ["arbitrumSepolia", 421614, true],
      ["sepolia", 11155111, true],
      ["gnosischain", 100, true],
      ["localhost", 31337, false],
    ];
    for (const [script, deploy, chain] of SCRIPTS) {
      it(`${script} skips on every chain but ${chain} and the in-process hardhat network`, async () => {
        const other = chain === "base" ? "arbitrum" : "base";
        expect(
          await deploy.skip!({
            network: network(chain, CHAIN_IDS[chain]),
          } as any)
        ).to.equal(false);
        expect(await deploy.skip!({ network: hre.network } as any)).to.equal(false);
        expect(
          await deploy.skip!({
            network: network(other, CHAIN_IDS[other]),
          } as any)
        ).to.equal(true);
        for (const [name, chainId, live] of others) {
          expect(
            await deploy.skip!({
              network: network(name, chainId, live),
            } as any),
            name
          ).to.equal(true);
        }
      });
    }
  });

  describe("tag isolation from the other deploy scripts", () => {
    const deployDir = path.join(__dirname, "..", "..", "deploy");
    const VEASHI = SCRIPTS.map(([script]) => `${script}.ts`);
    type Script = {
      file: string;
      tags: string[];
      dependencies: string[];
      skip?: DeployFunction["skip"];
    };
    const scripts = (): Script[] =>
      fs
        .readdirSync(deployDir)
        .filter((file) => file.endsWith(".ts"))
        .map((file) => {
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          const loaded = require(path.join(deployDir, file));
          const func = loaded.default ?? loaded;
          return {
            file,
            tags: [func.tags ?? []].flat(),
            dependencies: func.dependencies ?? [],
            skip: func.skip,
          };
        });
    /** hardhat-deploy's selection: scripts carrying a requested tag, plus their dependency closure. */
    const selected = (all: Script[], tags: string[]): Script[] => {
      const chosen = new Set<Script>();
      const add = (script: Script) => {
        if (chosen.has(script)) return;
        chosen.add(script);
        for (const dependency of script.dependencies) all.filter((s) => s.tags.includes(dependency)).forEach(add);
      };
      all.filter((s) => s.tags.some((t) => tags.includes(t))).forEach(add);
      return [...chosen];
    };

    it("each Veashi script carries only its own tag and depends on no tag", () => {
      const byFile = Object.fromEntries(scripts().map((s) => [s.file, s]));
      expect(byFile["10-veashi-foreign-gateway.ts"]).to.include({
        file: "10-veashi-foreign-gateway.ts",
      });
      expect(byFile["10-veashi-foreign-gateway.ts"].tags).to.deep.equal([VEASHI_TAGS.foreign]);
      expect(byFile["11-veashi-home-gateway.ts"].tags).to.deep.equal([VEASHI_TAGS.home]);
      expect(byFile["12-veashi-foreign-configure.ts"].tags).to.deep.equal([VEASHI_TAGS.foreignConfigure]);
      for (const file of VEASHI) expect(byFile[file].dependencies).to.deep.equal([]);
    });

    it("a stale script's tag never selects a Veashi script, on Base or Arbitrum", async () => {
      const all = scripts();
      const stale = all.filter((s) => !VEASHI.includes(s.file) && s.tags.length > 0);
      // The Vea-era gateway scripts (01-foreign-gateway-on-*, 02-home-gateway-to-*, 03-vea-mock) are gone (#2604):
      // what remains is the arbitration scripts and 03-veashi-mock, which deploys under the same names as 10-12.
      expect(stale.map((s) => s.file)).to.include.members([
        "00-home-chain-arbitration.ts",
        "00-home-chain-arbitration-ruler.ts",
        "03-veashi-mock.ts",
      ]);
      for (const script of stale) {
        for (const tag of script.tags) {
          expect(Object.values(VEASHI_TAGS)).to.not.include(tag);
          const files = selected(all, [tag]).map((s) => s.file);
          expect(
            files.filter((f) => VEASHI.includes(f)),
            `tag ${tag}`
          ).to.deep.equal([]);
        }
      }
    });

    it("a Veashi tag never selects a stale script, and its script stays skipped on the other chain", async () => {
      const all = scripts();
      for (const [file, tag, chain] of [
        ["10-veashi-foreign-gateway.ts", VEASHI_TAGS.foreign, "base"],
        ["11-veashi-home-gateway.ts", VEASHI_TAGS.home, "arbitrum"],
        ["12-veashi-foreign-configure.ts", VEASHI_TAGS.foreignConfigure, "base"],
      ] as const) {
        const chosen = selected(all, [tag]);
        expect(chosen.map((s) => s.file)).to.deep.equal([file]);
        const other = chain === "base" ? "arbitrum" : "base";
        expect(
          await chosen[0].skip!({
            network: network(other, CHAIN_IDS[other]),
          } as any)
        ).to.equal(true);
      }
    });

    it("running the stale ArbitrationRuler tag deploys no Veashi contract, and the Veashi tags deploy nothing else", async () => {
      await runTags(["ArbitrationRuler"]);
      const staleNames = Object.keys(await deployments.all());
      expect(staleNames).to.include("KlerosCoreRuler");
      expect(staleNames.filter((name) => name.startsWith("Veashi"))).to.deep.equal([]);

      await installStandIn();
      await runTags([VEASHI_TAGS.foreign, VEASHI_TAGS.home, VEASHI_TAGS.foreignConfigure]);
      const added = Object.keys(await deployments.all()).filter((name) => !staleNames.includes(name));
      expect(added.length).to.be.greaterThan(0);
      for (const name of added) expect(name, name).to.match(/^Veashi/);
      // The dedicated ruler is not the stale one.
      const [veashiRuler, staleRuler] = [
        await deployments.get("VeashiKlerosCoreRuler"),
        await deployments.get("KlerosCoreRuler"),
      ];
      expect(veashiRuler.address).to.not.equal(staleRuler.address);
    });
  });

  describe("03-veashi-mock in the same in-process run", () => {
    /** hardhat-deploy's memory outlives the EVM revert: forget the markers a test left. */
    const forgetMarkers = async () => {
      for (const name of VEASHI_MOCK_MARKERS) {
        if (await deployments.getOrNull(name)) await deployments.delete(name);
      }
    };
    afterEach(forgetMarkers);

    it("a run that selects VeashiMock and the Veashi tags fails at step 1, before it touches 03's contracts", async () => {
      await installStandIn();
      await expect(runTags(["VeashiMock", ...ALL_TAGS])).to.be.rejectedWith(
        /10-veashi-foreign-gateway refused: the deployments hold Hashi from 03-veashi-mock \(tag VeashiMock\)/
      );
      // 03 deployed its gateway under the Veashi name; step 1 neither adopted nor configured it.
      const [deployer] = await ethers.getSigners();
      const mock = ForeignGateway__factory.connect(
        (await deployments.get(DEPLOYMENT_NAMES.foreignGateway)).address,
        ethers.provider
      );
      expect(await mock.keeper()).to.equal(deployer.address); // 03's keeper, not the stand-in's
      expect(await mock.minThreshold()).to.equal(0n);
      expect(await deployments.getOrNull(DEPLOYMENT_NAMES.ruler)).to.not.exist;
    });

    for (const marker of VEASHI_MOCK_MARKERS) {
      it(`steps 1 to 3 each refuse before any transaction when the deployments hold ${marker}`, async () => {
        await forgetMarkers();
        await installStandIn();
        standInParameters(); // valid: the refusal below is the marker's
        await deployments.save(marker, { address: ethers.Wallet.createRandom().address, abi: [] });
        const [deployer] = await ethers.getSigners();
        for (const [script, deploy] of SCRIPTS) {
          const nonce = await ethers.provider.getTransactionCount(deployer.address);
          await expect(deploy(hre), script).to.be.rejectedWith(
            new RegExp(`${script} refused: the deployments hold ${marker} from 03-veashi-mock`)
          );
          expect(await ethers.provider.getTransactionCount(deployer.address), script).to.equal(nonce);
        }
      });
    }

    it("is checked on the in-process hardhat network only, where 03-veashi-mock runs", async () => {
      await deployments.save("Hashi", { address: ethers.Wallet.createRandom().address, abi: [] });
      await expect(assertNoVeashiMock(hre, "x")).to.be.rejectedWith(/x refused: the deployments hold Hashi/);
      for (const [name, chainId] of [
        ["base", CHAIN_IDS.base],
        ["arbitrum", CHAIN_IDS.arbitrum],
      ] as const) {
        await assertNoVeashiMock({ network: network(name, chainId), deployments }, "x"); // resolves
      }
    });
  });

  describe("records left from an earlier deploy (fresh proxies, a reused Lightbulb)", () => {
    const { foreignGateway: FG, homeGateway: HG, lightbulb: LB } = DEPLOYMENT_NAMES;
    const STEP = Object.fromEntries(SCRIPTS.map(([script, deploy]) => [script, deploy]));

    /** Each refusal comes before any transaction: the deployer's nonce does not move. */
    const refuses = async (script: string, error: RegExp, label = script) => {
      const [deployer] = await ethers.getSigners();
      const nonce = await ethers.provider.getTransactionCount(deployer.address);
      await expect(STEP[script](hre), label).to.be.rejectedWith(error);
      expect(await ethers.provider.getTransactionCount(deployer.address), label).to.equal(nonce);
    };
    /** Points a hardhat-deploy record at another address (in memory only), keeping the rest of it. */
    const repoint = async (name: string, address: string) =>
      deployments.save(name, { ...(await deployments.get(name)), address });
    /** The deployed ruler: a KlerosCoreRuler answers version() "0.8.0", like the live one-step gateways. */
    const oldVersionContract = async () => {
      const address = (await deployments.get(DEPLOYMENT_NAMES.ruler)).address;
      expect(await KlerosCoreRuler__factory.connect(address, ethers.provider).version()).to.equal("0.8.0");
      return address;
    };
    /**
     * A 0.8.0 gateway's records: the proxy record at `address`, and an implementation that is not this one (forgotten
     * here), so deployUpgradable would start with deploying the new implementation. Returns the undo.
     */
    const oldGatewayRecords = async (name: string, address: string) => {
      const [proxy, implementation] = [await deployments.get(name), await deployments.get(`${name}_Implementation`)];
      await repoint(name, address);
      await deployments.delete(`${name}_Implementation`);
      return async () => {
        await deployments.save(name, proxy);
        await deployments.save(`${name}_Implementation`, implementation);
      };
    };
    /**
     * Makes the recorded HomeGateway answer `version()` `version` (five characters, as "0.9.3"): its implementation's
     * code with the version string replaced, the storage, functions and proxy as deployed. Returns the undo. The
     * storage is this build's: the layout test below compares it with the real 0.9.0 HomeGateway's.
     */
    const homeGatewayAnswering = async (version: string) => {
      const implementation = (await deployments.get(`${HG}_Implementation`)).address;
      const code = await ethers.provider.getCode(implementation);
      const [from, to] = [HOME_GATEWAY_VERSION, version].map((text) =>
        ethers.hexlify(ethers.toUtf8Bytes(text)).slice(2)
      );
      expect(code.split(from)).to.have.lengthOf(2); // the version string occurs once in the code
      await hre.network.provider.send("hardhat_setCode", [implementation, code.replace(from, to)]);
      const proxy = HomeGateway__factory.connect((await deployments.get(HG)).address, ethers.provider);
      expect(await proxy.version()).to.equal(version);
      return () => hre.network.provider.send("hardhat_setCode", [implementation, code]);
    };

    it("the scripts deploy the ForeignGateway 0.9.0 and the HomeGateway 0.9.3; a recorded HomeGateway may be 0.9.0", async () => {
      expect(FOREIGN_GATEWAY_VERSION).to.equal("0.9.0");
      expect(HOME_GATEWAY_VERSION).to.equal("0.9.3");
      expect(SUPPORTED_GATEWAY_VERSIONS).to.deep.equal({
        ForeignGateway: ["0.9.0"],
        HomeGateway: ["0.9.0", "0.9.3"],
      });
      await installStandIn();
      await runTags(ALL_TAGS);
      const [foreign, home] = [(await deployments.get(FG)).address, (await deployments.get(HG)).address];
      expect(await ForeignGateway__factory.connect(foreign, ethers.provider).version()).to.equal(
        FOREIGN_GATEWAY_VERSION
      );
      expect(await HomeGateway__factory.connect(home, ethers.provider).version()).to.equal(HOME_GATEWAY_VERSION);
    });

    it("keeps the storage layout of the 0.9.0 HomeGateway, so a recorded 0.9.0 proxy may be upgraded in place", async () => {
      const buildInfo = await hre.artifacts.getBuildInfo("src/gateway/HomeGateway.sol:HomeGateway");
      const compiled = buildInfo!.output.contracts["src/gateway/HomeGateway.sol"].HomeGateway as unknown as {
        storageLayout: SolcStorageLayout;
      };
      const current = withoutAstIds(compiled.storageLayout);
      // The layout of the 0.9.0 sources, as solc reported it.
      const earlier = JSON.parse(
        fs.readFileSync(path.join(__dirname, "home-gateway-0.9.0-storage.json"), "utf8")
      ) as ReturnType<typeof withoutAstIds>;
      expect(earlier.storage).to.have.lengthOf(15);
      // Every 0.9.0 variable keeps its slot, offset and type (a new one may only follow them), and every type it uses
      // keeps its description, struct members included.
      expect(current.storage.slice(0, earlier.storage.length)).to.deep.equal(earlier.storage);
      for (const [id, type] of Object.entries(earlier.types)) expect(current.types[id], id).to.deep.equal(type);
    });

    it("steps 1 to 3 each refuse before any transaction a ForeignGateway record that is not a two-step gateway", async () => {
      await installStandIn();
      await runTags(ALL_TAGS);
      const old = await oldVersionContract();
      let undo = await oldGatewayRecords(FG, old);
      for (const [script] of SCRIPTS) {
        await refuses(
          script,
          new RegExp(`ForeignGateway ${old} is version 0.8.0, expected 0.9.0: a gateway of another version is never`)
        );
      }
      await undo();
      // A version no ForeignGateway answers: the HomeGateway's 0.9.3.
      const home = (await deployments.get(HG)).address;
      undo = await oldGatewayRecords(FG, home);
      for (const [script] of SCRIPTS) {
        await refuses(
          script,
          new RegExp(`ForeignGateway ${home} is version 0.9.3, expected 0.9.0: a gateway of another version is never`)
        );
      }
      await undo();
      // The HomeGateway answering 0.9.0, a version a ForeignGateway answers: it is still no ForeignGateway.
      const restore = await homeGatewayAnswering("0.9.0");
      undo = await oldGatewayRecords(FG, home);
      for (const [script] of SCRIPTS) {
        await refuses(
          script,
          new RegExp(
            `ForeignGateway ${home} answers version\\(\\) 0\\.9\\.0 but not homeChainID\\(\\): it is no Foreign`
          )
        );
      }
      await undo();
      await restore();
      const empty = ethers.Wallet.createRandom().address; // fails closed: no code, so no version()
      undo = await oldGatewayRecords(FG, empty);
      for (const [script] of SCRIPTS) await refuses(script, new RegExp(`ForeignGateway ${empty} has no code`));

      await undo();
      for (const [, deploy] of SCRIPTS) await deploy(hre); // the real records pass every step again
    });

    it("steps 2 and 3 each refuse before any transaction a HomeGateway record that is not a two-step gateway", async () => {
      await installStandIn();
      await runTags(ALL_TAGS);
      const real = (await deployments.get(HG)).address;
      const old = await oldVersionContract();
      const undo = await oldGatewayRecords(HG, old);
      for (const script of ["11-veashi-home-gateway", "12-veashi-foreign-configure"]) {
        await refuses(
          script,
          new RegExp(
            `HomeGateway ${old} is version 0.8.0, expected 0.9.0 or 0.9.3: a gateway of another version is never`
          )
        );
      }
      // Step 3 never repointed the ForeignGateway at it.
      const foreign = ForeignGateway__factory.connect((await deployments.get(FG)).address, ethers.provider);
      expect(await foreign.homeGateway()).to.equal(real);
      await undo();

      // The ForeignGateway answers 0.9.0, a version accepted from a recorded HomeGateway: refused as no HomeGateway,
      // so no upgrade in place is ever proposed for it.
      const foreignAddress = await foreign.getAddress();
      const undoForeign = await oldGatewayRecords(HG, foreignAddress);
      for (const script of ["11-veashi-home-gateway", "12-veashi-foreign-configure"]) {
        await refuses(
          script,
          new RegExp(
            `HomeGateway ${foreignAddress} answers version\\(\\) 0\\.9\\.0 but not foreignChainID\\(\\): it is no Home`
          )
        );
      }
      expect(await foreign.homeGateway()).to.equal(real);
      await undoForeign();

      // A version that is neither: the interim 0.9.2.
      const restore = await homeGatewayAnswering("0.9.2");
      for (const script of ["11-veashi-home-gateway", "12-veashi-foreign-configure"]) {
        await refuses(
          script,
          new RegExp(
            `HomeGateway ${real} is version 0.9.2, expected 0.9.0 or 0.9.3: a gateway of another version is never`
          )
        );
      }
      await restore();
      await STEP["11-veashi-home-gateway"](hre);
      await STEP["12-veashi-foreign-configure"](hre);
    });

    it("step 2 accepts a recorded 0.9.0 HomeGateway, cannot upgrade it, and passes once the governor has", async () => {
      await installStandIn();
      await runTags(ALL_TAGS);
      const [deployer] = await ethers.getSigners();
      const home = HomeGateway__factory.connect((await deployments.get(HG)).address, deployer);
      const earlier = (await deployments.get(`${HG}_Implementation`)).address;
      // The records of a 0.9.0 build: the proxy and its recorded implementation answer 0.9.0.
      await homeGatewayAnswering("0.9.0");
      expect(await HomeGateway__factory.connect(earlier, ethers.provider).version()).to.equal("0.9.0");
      const stored = await readHomeGateway(home);
      const notUpgraded = new RegExp(
        `HomeGateway ${home.target} is version 0.9.0, expected 0.9.3: its proxy still runs an earlier implementation` +
          `[^]*Run step 2 \\(${VEASHI_TAGS.home}\\) of this build until the ${HG}_Implementation record answers ` +
          `version\\(\\) 0\\.9\\.3[^]*the governor then calls upgradeToAndCall\\(<that address>, 0x\\) on this proxy`
      );
      // Step 3 needs the HomeGateway step 2 leaves: refused before any transaction. The recorded implementation is
      // still the 0.9.0 one, which the governor's upgrade would not change, so the text names step 2 first.
      await refuses("12-veashi-foreign-configure", notUpgraded);
      // A 0.9.0 build's implementation is not this build's, so deployUpgradable deploys this one.
      await deployments.delete(`${HG}_Implementation`);

      // Step 2 passes the version check, deploys the 0.9.3 implementation, and hardhat-deploy's
      // upgradeToAndCall(implementation, initialize(...)) reverts FailedDelegateCall: initialize runs once per proxy.
      const nonce = await ethers.provider.getTransactionCount(deployer.address);
      await expect(STEP["11-veashi-home-gateway"](hre)).to.be.rejectedWith(
        new RegExp(home.interface.getError("FailedDelegateCall")!.selector)
      );
      expect(await ethers.provider.getTransactionCount(deployer.address)).to.equal(nonce + 1); // the implementation
      expect(await home.version()).to.equal("0.9.0");
      expect(await readHomeGateway(home)).to.deep.equal(stored);
      const implementation = (await deployments.get(`${HG}_Implementation`)).address;
      expect(implementation).to.not.equal(earlier);
      expect(await HomeGateway__factory.connect(implementation, ethers.provider).version()).to.equal("0.9.3");
      // Run again, hardhat-deploy records the proxy as upgraded with no transaction: the read-back refuses it.
      await refuses("11-veashi-home-gateway", notUpgraded);

      // The governor upgrades it in place to the recorded implementation, with no call: the storage is kept.
      await (await home.upgradeToAndCall(implementation, "0x")).wait();
      expect(await home.version()).to.equal(HOME_GATEWAY_VERSION);
      expect(await readHomeGateway(home)).to.deep.equal(stored);
      await STEP["11-veashi-home-gateway"](hre);
      await STEP["12-veashi-foreign-configure"](hre);
    });

    it("step 1 refuses before any transaction a Lightbulb record that outlives the ForeignGateway records", async () => {
      await installStandIn();
      await runTags([VEASHI_TAGS.foreign]);
      const lightbulb = (await deployments.get(LB)).address;
      const foreign = (await deployments.get(FG)).address;
      // The operator moved the gateway records (proxy, implementation) out of deployments/, not the Lightbulb's.
      const gatewayRecords = Object.keys(await deployments.all()).filter((name) => name.startsWith(FG));
      expect(gatewayRecords).to.include(FG);
      for (const name of gatewayRecords) await deployments.delete(name);
      await refuses(
        "10-veashi-foreign-gateway",
        new RegExp(
          `${LB} ${lightbulb} is recorded but ${FG} is not: this run would deploy a new ForeignGateway and reuse ` +
            `that Lightbulb, bound to ${foreign}`
        )
      );
    });

    it("steps 1 and 3 each refuse before any transaction a Lightbulb record bound to another gateway, court or template", async () => {
      await installStandIn();
      await runTags(ALL_TAGS);
      const p = standInParameters();
      const [deployer] = await ethers.getSigners();
      const real = (await deployments.get(LB)).address;
      const foreign = (await deployments.get(FG)).address;
      const factory = new GatewayLightbulb__factory(deployer);
      const elsewhere = ethers.Wallet.createRandom().address;
      const otherCourt = ethers.AbiCoder.defaultAbiCoder().encode(["uint256", "uint256"], [2n, p.court.minJurors]);
      const cases: Array<[string, [string, string, bigint, string], RegExp]> = [
        [
          "another gateway (an earlier deploy's)",
          [elsewhere, lightbulbExtraData(p), p.lightbulb.templateId, p.lightbulb.templateUri],
          new RegExp(`: gateway ${elsewhere}, expected the ForeignGateway ${foreign} \\(an earlier deploy's Lightbulb`),
        ],
        [
          "another court",
          [foreign, otherCourt, p.lightbulb.templateId, p.lightbulb.templateUri],
          new RegExp(`: arbitratorExtraData ${otherCourt}, expected ${lightbulbExtraData(p)} \\(court 1, 3 jurors\\)`),
        ],
        [
          "another template",
          [foreign, lightbulbExtraData(p), 7n, "ipfs://another"],
          /: templateId 7, expected 0\n {2}- GatewayLightbulb 0x[0-9a-fA-F]{40}: templateUri "ipfs:\/\/another", expected ""/,
        ],
      ];
      for (const [label, args, error] of cases) {
        const other = await factory.deploy(...args);
        await other.waitForDeployment();
        await repoint(LB, await other.getAddress());
        for (const script of ["10-veashi-foreign-gateway", "12-veashi-foreign-configure"]) {
          const full = new RegExp(`Veashi read-back failed \\(GatewayLightbulb\\):[^]*${error.source}`);
          await refuses(script, full, `${script}, ${label}`);
        }
      }
      const empty = ethers.Wallet.createRandom().address;
      await repoint(LB, empty);
      await refuses("10-veashi-foreign-gateway", new RegExp(`GatewayLightbulb ${empty} has no code`));
      await refuses("12-veashi-foreign-configure", new RegExp(`GatewayLightbulb ${empty} has no code`));

      await repoint(LB, real);
      await STEP["10-veashi-foreign-gateway"](hre);
      await STEP["12-veashi-foreign-configure"](hre);
    });
  });
});
