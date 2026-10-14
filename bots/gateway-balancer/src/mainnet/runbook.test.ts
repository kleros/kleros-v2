import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { formatEther, parseEther, toFunctionSelector } from "viem";
import { describe, expect, it } from "vitest";
import {
  COST_PER_MESSAGE_WEI,
  ORACLE_BRIDGING_COST_WEI,
  REFERENCE_CASE_COST_ETH,
  REFILL,
  REPORTER_THRESHOLDS,
} from "./parameters";

/** RUNBOOK section 10 against the mainnet parameters and the recorded quotes ([O6]-[O8], [O10], [L1]-[L11]). */

const here = dirname(fileURLToPath(import.meta.url));
const botRoot = join(here, "..", "..");
const RUNBOOK = readFileSync(join(botRoot, "RUNBOOK.md"), "utf8");
const SECTION = RUNBOOK.slice(RUNBOOK.indexOf("## 10. Mainnet launch"));
const LIVE = JSON.parse(readFileSync(join(here, "fixtures", "live-quotes-2026-10-13.json"), "utf8")) as {
  legs: Record<string, Record<string, { wei: number }> & { balances: Record<string, number> }>;
};

const eth = (wei: bigint) => formatEther(wei);
const ROUTES = [
  ["base->arbitrum", "foreignToHome"],
  ["arbitrum->base", "homeToForeign"],
] as const;
const BRIDGES = ["ccip", "lz", "axelar"] as const;

/** The RUNBOOK's text with markdown emphasis removed and lines joined, for phrase checks across line breaks. */
const FLAT = SECTION.replace(/\*\*/g, "").replace(/\s+/g, " ");

describe("RUNBOOK section 10", () => {
  it("exists and is the last section", () => {
    expect(SECTION.startsWith("## 10. Mainnet launch")).toBe(true);
    expect(SECTION.slice(1)).not.toMatch(/^## /m);
  });

  it("states each oracle's bridging cost, their sum and the rule that derives them ([G3])", () => {
    for (const bridge of BRIDGES) expect(SECTION, bridge).toContain(`${eth(ORACLE_BRIDGING_COST_WEI[bridge])} ETH`);
    expect(FLAT).toContain("`bridgingCost` = the sum of both routes' `costPerMessage`");
    const total = BRIDGES.reduce((sum, b) => sum + ORACLE_BRIDGING_COST_WEI[b], 0n);
    expect(SECTION).toContain(`${eth(total)} ETH`);
    for (const bridge of BRIDGES) {
      for (const [, direction] of ROUTES) expect(SECTION).toContain(eth(COST_PER_MESSAGE_WEI[direction][bridge]));
    }
    for (let id = 0; id < 3; id++) {
      expect(SECTION).toContain(String(ORACLE_BRIDGING_COST_WEI[BRIDGES[id]])); // the read-back's wei values
    }
  });

  it("tables every route's cost and thresholds as the generated configuration has them ([O12])", () => {
    for (const [prefix, direction] of ROUTES) {
      for (const bridge of BRIDGES) {
        const t = REPORTER_THRESHOLDS[direction][bridge];
        const cost = COST_PER_MESSAGE_WEI[direction][bridge];
        const row = new RegExp(
          `\\| \`${prefix}:${bridge}\` +\\| ${eth(cost).replace(".", "\\.")} +\\| ${t.lowWaterMessages} +\\| ` +
            `${t.targetMessages} +\\| ${t.minTopUpMessages} +\\| ` +
            `${eth(cost * BigInt(t.lowWaterMessages)).replace(".", "\\.")} / ` +
            `${eth(cost * BigInt(t.targetMessages)).replace(".", "\\.")} +\\|`
        );
        expect(SECTION, `${prefix}:${bridge}`).toMatch(row);
      }
    }
    expect(FLAT).toContain("minTopUpMessages = ceil(0.0012 ETH / costPerMessage)");
  });

  it("has the corrected reporter checklist: CCIP without feeToken(), LayerZero gasLimit(), Axelar per [O8]", () => {
    expect(SECTION).not.toContain("fee()(uint128)");
    expect(SECTION).not.toMatch(/"feeToken\(\)\(address\)"/);
    expect(SECTION).toContain(`grep -oi 63${toFunctionSelector("feeToken()").slice(2)} | wc -l`);
    expect(SECTION).toContain('"CCIP_ROUTER()(address)"');
    expect(SECTION).toContain("getFee(uint64,(bytes,bytes,(address,uint256)[],address,bytes))(uint256)");
    expect(SECTION.match(/"gasLimit\(\)\(uint128\)" +# 100000/g)).toHaveLength(2);
    expect(SECTION.match(/"fee\(\)\(uint256\)" +# 20000000000000/g)).toHaveLength(2);
    expect(SECTION).toContain(String(LIVE.legs["8453->42161"].ccip.wei));
    expect(SECTION).toContain(String(LIVE.legs["42161->8453"].ccip.wei));
    expect(SECTION).toContain("Insufficient fee");
    expect(SECTION).toContain("addNativeGas");
    expect(FLAT).toContain("it does not raise what the reporter pays");
    expect(FLAT).toContain("only the reporter's owner (not us) can raise it");
  });

  it("explains case counts in hundreds with the ETH figures, never advising to lower lowWaterCases ([O6])", () => {
    const cost = parseEther(REFERENCE_CASE_COST_ETH);
    expect(FLAT).toContain("case counts are in hundreds because the mocked court costs about $0.001 a case");
    expect(FLAT).toContain(`lowWaterCases\` ${REFILL.lowWaterCases} (${eth(cost * BigInt(REFILL.lowWaterCases))} ETH)`);
    expect(FLAT).toContain(`targetCases\` ${REFILL.targetCases} (${eth(cost * BigInt(REFILL.targetCases))} ETH)`);
    expect(SECTION).toContain(`"${REFERENCE_CASE_COST_ETH}"`);
    expect(FLAT).not.toMatch(/lower[^.]*lowWaterCases/i);
    expect(FLAT).toContain("temporarily raise `refill.pairs.base-arbitrum.lowWaterCases`");
    expect(SECTION).toContain("# 390000000000"); // the ruler's arbitrationCost
    expect(SECTION).toContain("# 570390000000000"); // the ForeignGateway's: 0.00057 bridging + 3.9e11 juror fees
  });

  it("has the LI.FI launch gate before start ([O7], [L6])", () => {
    const block = SECTION.slice(SECTION.indexOf("### 10.12"), SECTION.indexOf("### 10.13"));
    expect(block.indexOf("lifi-probe")).toBeGreaterThan(0);
    expect(block.indexOf("lifi-probe")).toBeLessThan(block.indexOf("gateway-balancer-bot start"));
    const flat = block.replace(/\*\*/g, "").replace(/\s+/g, " ");
    expect(flat).toContain("LI.FI launch gate, before `start`");
    expect(flat).toContain(
      "steered (`allowBridges=layerswap,gasZipBridge&allowExchanges=okx`) to the allowlisted tools the calldata " +
        "guard decodes"
    );
    expect(flat).toContain("it cannot discover a new tool");
    expect(flat).toContain("decoding it in the guard (`src/lifi/calldata.ts`) first, then adding it");
    expect(flat).toContain("after review");
    expect(flat).toContain("never widen allowlists automatically");
    expect(flat).toContain(
      "expect `REJECTED` with okx's minimum-output violation (the guard's 1-wei minReturn check, decisions [L1]), " +
        "or `NO ROUTE`"
    );
    expect(flat).toContain(
      "a Base USDC → Arbitrum ETH `REJECTED` with an okx step is the case 10.4 describes, and a stop"
    );
  });

  it("no longer says the LI.FI allowlists stay empty, and names every shipped entry", () => {
    expect(FLAT).not.toMatch(/(tools|fee wallets)[^.]*stay empty/);
    expect(FLAT).toContain("no longer empty");
    expect(FLAT).toContain("tools `feeCollection`, `layerswap`, `gasZipBridge`, `okx`;");
    for (const entry of [
      "0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE",
      "0xCE40449B773a3E6E5e769ADb4e567179d4828cbd",
      "0x67d03631FE51B741C0C00c4E16eb662AC84381df",
      "0x57df6092665eb6058DE53939612413ff4B09114E",
      "0xC06ebbefD94032B85424D51906e2A335EFAe264B",
      "0x2Fc617E933a52713247CE25730f6695920B3befe",
    ]) {
      expect(SECTION, entry).toContain(entry);
    }
  });

  it("states the requested steering, why okx stays ([O13], [L1], [L14]) and leaves dropping it to the operator", () => {
    expect(FLAT).toContain("the bot requests `allowBridges=layerswap,gasZipBridge&allowExchanges=okx`");
    expect(FLAT).toContain("`okx` stays allowlisted per decisions [O13] and [L1], but nothing depends on it");
    expect(FLAT).toContain("with `allowExchanges=none` the same class returned LayerSwap (decisions [L14])");
    expect(FLAT).toContain("removing `okx` changes [O13]'s tool list and is the operator's decision");
    expect(FLAT).not.toContain("`okx` was removed");
    expect(FLAT).not.toContain("the operator's answer");
  });

  it("has the seeding step: amounts, the rule and the never-relay warning ([O5], [O13])", () => {
    const seed = 720_000_000_000_000n;
    const total = BRIDGES.reduce((sum, b) => sum + ORACLE_BRIDGING_COST_WEI[b], 0n);
    expect(SECTION).toContain(`VEASHI_SEED_AMOUNT_ETH=${eth(seed)}`);
    expect(SECTION).toContain(`juror credit ${eth(seed)} - ${eth(total)} = ${eth(seed - total)} ETH`);
    expect(SECTION).toContain("VEASHI_SEED_TOKEN=usdc VEASHI_SEED_AMOUNT_USDC=10");
    expect(SECTION).toContain("8.575 USDC (at least 5 USDC)");
    expect(FLAT).toContain("seed ≥ bridgingCost(default oracles) + economic minimum");
    expect(FLAT).toContain(`at least ${eth(total + parseEther(REFILL.economicMinimums.ETH))} ETH`);
    expect(FLAT).toContain("Never relay a seeded dispute");
    expect(FLAT).toContain("fail forever on Base (`onMessage` calls `rule` on the EOA)");
    expect(SECTION).toContain("scripts/veashi/seedJurorFees.ts");
  });

  it("makes the refill fire: seed first, fund below low water or raise lowWaterCases, and the USDC path ([L1])", () => {
    expect(FLAT).toContain("Seed first (step 2), then bring the HomeGateway's balance below low water");
    expect(FLAT).toContain("0.00005 ETH (about 128 cases)");
    expect(Number(parseEther("0.00005") / parseEther(REFERENCE_CASE_COST_ETH))).toBe(128);
    expect(FLAT).toContain("production funding goes to the 0.000234 ETH target");
    expect(FLAT).toContain(
      "Same-chain USDC→ETH conversion on Base is currently rejected by the guard's 1-wei minReturn check and deferred"
    );
    expect(FLAT).toContain("the USDC swapping test is the Base USDC→Arbitrum ETH refill through LayerSwap");
  });

  it("checks the Base reporters first, with the computed relayed-dispute count from the fixture ([L5], [L11])", () => {
    const cost = COST_PER_MESSAGE_WEI.foreignToHome.lz;
    const low = cost * BigInt(REPORTER_THRESHOLDS.foreignToHome.lz.lowWaterMessages);
    const quote = BigInt(LIVE.legs["8453->42161"].lz.wei);
    let balance = BigInt(LIVE.legs["8453->42161"].balances.lz);
    const messages = (wei: bigint) => (Number((wei * 1000n) / cost) / 1000).toFixed(2);
    expect(FLAT).toContain(`about ${messages(balance)} messages at ${eth(cost)} against a low water of 3`);
    const after: string[] = [];
    while (balance >= low) {
      balance -= quote;
      after.push(messages(balance));
    }
    expect(after).toEqual(["3.11", "2.47"]);
    const ordinal = ["first", "second", "third"][after.length - 1];
    expect(FLAT).toContain(`about ${after[0]} messages after the first relayed dispute`);
    expect(FLAT).toContain(`about ${after[1]} after the ${ordinal}, below low water`);
    const check = FLAT.indexOf("Check each Base reporter's balance against its `lowWaterMessages` first");
    expect(check).toBeGreaterThan(0);
    expect(check).toBeLessThan(FLAT.indexOf("Force a top-up on an Arbitrum route"));
  });

  it("gives the force-top-up recipe for an Arbitrum route with the pool figures ([O12], [O14])", () => {
    const total = BRIDGES.reduce((sum, b) => sum + ORACLE_BRIDGING_COST_WEI[b], 0n);
    expect(FLAT).toContain(`three credit ${eth(3n * total)} ETH`);
    for (const bridge of BRIDGES) {
      const t = REPORTER_THRESHOLDS.homeToForeign[bridge];
      const cost = COST_PER_MESSAGE_WEI.homeToForeign[bridge];
      expect(FLAT).toContain(`${t.minTopUpMessages} × ${eth(cost)} = ${eth(cost * BigInt(t.minTopUpMessages))} ETH`);
    }
    expect(FLAT).toContain("set the route's `lowWaterMessages` above `balance / costPerMessage`");
    expect(FLAT).toContain("`targetMessages` to `lowWaterMessages + minTopUpMessages`");
    expect(FLAT).toContain("`lowWaterMessages` 15, `targetMessages` 33");
    expect(FLAT).toContain("no other route of the pair is below its low water or has an open funding operation");
    expect(FLAT).toContain("Raising only `lowWaterMessages` defers");
    expect(FLAT).toContain("USDC-paid disputes credit the USDC bridging pool, not the native one");
  });

  it("names price-unavailable on Arbitrum ETH/USD as a known pause, with its real cause ([L7])", () => {
    expect(FLAT).toContain("A stale Arbitrum ETH/USD is dropped");
    expect(FLAT).toContain("`price-unavailable` needs both Chainlink ETH/USD feeds stale, or CoinGecko down");
    expect(FLAT).toContain("known intermittent pause of the test, not a bot fault");
  });

  it("gives the ruling cast send line without credentials, and when to use the UI instead ([O10])", () => {
    expect(SECTION).toContain(
      'cast send --rpc-url $ARBITRUM_RPC --ledger $R "executeRuling(uint256,uint256,bool,bool)" ' +
        "<homeDisputeID> 1 false false"
    );
    expect(SECTION).not.toMatch(/--private-key|--mnemonic|PRIVATE_KEY=0x/);
    expect(FLAT).toContain("Use the UI when the deployer's account is in a browser wallet");
    expect(FLAT).toContain("veashi-switch/README.md");
    expect(FLAT).toContain("mainnet.json");
  });
});

describe("README", () => {
  it("explains the case counts in thousands with the ETH figures ([O6])", () => {
    const readme = readFileSync(join(botRoot, "README.md"), "utf8").replace(/\s+/g, " ");
    expect(readme).toContain("case counts are in thousands");
    expect(readme).toContain("0.00000039 ETH");
    expect(readme).toContain("0.001014 ETH");
    expect(readme).toContain("0.00312 ETH");
  });
});
