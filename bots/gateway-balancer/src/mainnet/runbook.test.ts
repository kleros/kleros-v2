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

/** RUNBOOK section 10 against the mainnet parameters and the recorded quotes. */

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

  it("states each oracle's bridging cost, their sum and the rule that derives them", () => {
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

  it("tables every route's cost and thresholds as the generated configuration has them", () => {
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

  it("has the corrected reporter checklist: CCIP without feeToken(), LayerZero gasLimit(), Axelar fixed fee()", () => {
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

  it("explains case counts in hundreds with the ETH figures, never advising to lower lowWaterCases", () => {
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

  it("has the LI.FI launch gate before start", () => {
    const block = SECTION.slice(SECTION.indexOf("### 10.12"), SECTION.indexOf("### 10.13"));
    expect(block.indexOf("lifi-probe")).toBeGreaterThan(0);
    expect(block.indexOf("lifi-probe")).toBeLessThan(block.indexOf("gateway-balancer-bot start"));
    const flat = block.replace(/\*\*/g, "").replace(/\s+/g, " ");
    expect(flat).toContain("LI.FI launch gate, before `start`");
    expect(flat).toContain(
      "steered (`allowBridges=layerswap,gasZipBridge&allowExchanges=none`) to the allowlisted tools the calldata " +
        "guard decodes"
    );
    expect(flat).toContain("it cannot discover a new tool");
    expect(flat).toContain("decoding it in the guard (`src/lifi/calldata.ts`) first, then adding it");
    expect(flat).toContain("after review");
    expect(flat).toContain("never widen allowlists automatically");
    expect(flat).toContain("no exchange is allowlisted (`allowExchanges=none`), so expect `NO ROUTE`");
  });

  it("no longer says the LI.FI allowlists stay empty, and names every shipped entry", () => {
    expect(FLAT).not.toMatch(/(tools|fee wallets)[^.]*stay empty/);
    expect(FLAT).toContain("no longer empty");
    expect(FLAT).toContain("tools `feeCollection`, `layerswap`, `gasZipBridge`;");
    for (const entry of [
      "0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE",
      "0xCE40449B773a3E6E5e769ADb4e567179d4828cbd",
      "0xC06ebbefD94032B85424D51906e2A335EFAe264B",
      "0x2Fc617E933a52713247CE25730f6695920B3befe",
    ]) {
      expect(SECTION, entry).toContain(entry);
    }
    // The okx router and approval proxy were dropped with okx.
    expect(SECTION).not.toContain("0x67d03631FE51B741C0C00c4E16eb662AC84381df");
    expect(SECTION).not.toContain("0x57df6092665eb6058DE53939612413ff4B09114E");
  });

  it("states the requested steering, the live result that backs it and why okx was removed", () => {
    expect(FLAT).toContain("the bot requests `allowBridges=layerswap,gasZipBridge&allowExchanges=none`");
    expect(FLAT).toContain(
      "returning LayerSwap for Base USDC 5 and 8.6 → Arbitrum ETH and Base ETH 0.0034 → Arbitrum ETH"
    );
    expect(FLAT).toContain(
      "`okx` was removed: with `allowExchanges=okx` " +
        "the Base USDC 5 class routed through an okx swap plus GasZip, a step the guard always rejects"
    );
  });

  it("has the seeding step: amounts, the rule and the never-relay warning", () => {
    const seed = 720_000_000_000_000n;
    const total = BRIDGES.reduce((sum, b) => sum + ORACLE_BRIDGING_COST_WEI[b], 0n);
    expect(SECTION).toContain(`VEASHI_SEED_AMOUNT_ETH=${eth(seed)}`);
    expect(SECTION).toContain(`juror credit ${eth(seed)} - ${eth(total)} = ${eth(seed - total)} ETH`);
    expect(SECTION).toContain("VEASHI_SEED_TOKEN=usdc VEASHI_SEED_AMOUNT_USDC=10");
    expect(SECTION).toContain("8.575 USDC (at least 5 USDC)");
    expect(FLAT).toContain("seed ≥ bridgingCost(default oracles) + economic minimum");
    expect(FLAT).toContain(`at least ${eth(total + parseEther(REFILL.economicMinimums.ETH))} ETH`);
    expect(FLAT).toContain("Never relay a seeded dispute");
    // Two-step gateways: `onMessage` only records the ruling; `executeRuling` calls `rule`.
    expect(FLAT).toContain("`executeRuling` would revert forever on Base (it calls `rule` on the EOA)");
    expect(FLAT).not.toContain("`onMessage` calls `rule`");
    expect(SECTION).toContain("scripts/veashi/seedJurorFees.ts");
  });

  it("makes the refill fire: seed first, fund below low water or raise lowWaterCases, and the USDC path", () => {
    expect(FLAT).toContain("Seed first (step 2), then bring the HomeGateway's balance below low water");
    expect(FLAT).toContain("0.00005 ETH (about 128 cases)");
    expect(Number(parseEther("0.00005") / parseEther(REFERENCE_CASE_COST_ETH))).toBe(128);
    expect(FLAT).toContain("production funding goes to the 0.000234 ETH target");
    expect(FLAT).toContain(
      "Same-chain USDC→ETH conversion on Base is currently rejected by the guard's 1-wei minReturn check and deferred"
    );
    expect(FLAT).toContain("the USDC swapping test is the Base USDC→Arbitrum ETH refill through LayerSwap");
  });

  it("checks the Base reporters first, with the computed relayed-dispute count from the fixture", () => {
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

  it("gives the force-top-up recipe for an Arbitrum route with the pool figures", () => {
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

  it("names price-unavailable on Arbitrum ETH/USD as a known pause, with its real cause", () => {
    expect(FLAT).toContain("A stale Arbitrum ETH/USD is dropped");
    expect(FLAT).toContain("`price-unavailable` needs both Chainlink ETH/USD feeds stale, or CoinGecko down");
    expect(FLAT).toContain("known intermittent pause of the test, not a bot fault");
  });

  it("gives the ruling cast send line without credentials, and when to use the UI instead", () => {
    expect(SECTION).toContain(
      'cast send --rpc-url $ARBITRUM_RPC --ledger $R "executeRuling(uint256,uint256,bool,bool)" ' +
        "<homeDisputeID> 1 false false"
    );
    expect(SECTION).not.toMatch(/--private-key|--mnemonic|PRIVATE_KEY=0x/);
    expect(FLAT).toContain("Use the UI when the deployer's account is in a browser wallet");
    // The UI is in its own repository, not in this one.
    expect(FLAT).toContain("its own repository (`kleros/veashi-switch`)");
    expect(FLAT).toContain("The UI lives in its own repository, `kleros/veashi-switch`, not in this one");
    expect(FLAT).not.toContain("veashi-switch/README.md");
    expect(FLAT).toContain("mainnet.json");
  });
});

describe("RUNBOOK, the two-step gateways", () => {
  const flat = (text: string) => text.replace(/\*\*/g, "").replace(/\s+/g, " ");
  const between = (start: string, end: string) => {
    const from = RUNBOOK.indexOf(start);
    const to = RUNBOOK.indexOf(end, from + start.length);
    expect(from, start).toBeGreaterThanOrEqual(0);
    expect(to, end).toBeGreaterThan(from);
    return RUNBOOK.slice(from, to);
  };
  const read = (path: string) => readFileSync(join(botRoot, "src", path), "utf8");

  it("tables every dispute lane and refund reserve notification that needs the operator, as the code titles it", () => {
    const section8 = flat(between("## 8. When the bot asks for you", "## 9. "));
    const dispute = read("dispute/loop.ts");
    const refunds = read("refill/refunds.ts");
    const stems: [string, string][] = [
      ["is off: unsupported gateway version", dispute],
      ["Unknown dispute delivered to the", dispute],
      ["its unknown delivery is now relayed", dispute],
      ["the log scan missed its delivery", dispute],
      ["cannot be built", dispute],
      ["HomeGateway cannot pay for new disputes", dispute],
      ["are past their creation timeout, waiting for funds", dispute],
      ["is held (guard", dispute],
      ["are past their creation timeout, their creation failure held", dispute],
      ["parked: its creation failure could never verify", dispute],
      ["is past its creation timeout and cannot be failed yet", dispute],
      ["needs attention", dispute],
      ["keeps reverting", dispute],
      ["given up", dispute],
      ["is over its gas cap", dispute],
      ["refused before signing", dispute],
      ["cannot be concluded", dispute],
      ["is missing from the ForeignGateway", dispute],
      ["changed: the row starts over", dispute],
      ["released to the sweep", refunds],
      ["juror fees`", refunds],
      ["holds its sweep: ", refunds],
      ["unsupported gateway version", refunds],
      ["gateway version unreadable", refunds],
      ["the refund index is behind", refunds],
      ["the refund reserve cannot be read", refunds],
    ];
    for (const [stem, source] of stems) {
      expect(section8, stem).toContain(stem);
      expect(source, stem).toContain(stem.replace(/`$/, ""));
    }
    expect(section8).toContain("Owed refunds of <pair> exceed its <symbol> juror fees");
    expect(refunds).toContain("exceed its ${entry.asset.symbol} juror fees");
    expect(section8).toContain("contracts/scripts/veashi/seedJurorFees.ts");
  });

  it("configures the dispute and refund sections and says how to choose homeStartBlock", () => {
    const section3 = flat(between("## 3. Configuration", "## 4. "));
    expect(section3).toContain('`refund`: `{ "holdDays": 30 }`');
    expect(section3).toContain('"<pair>": { "enabled": true, "homeStartBlock": <block> }');
    expect(section3).toContain("`homeStartBlock` is the HomeGateway proxy's deployment block");
    expect(section3).toContain("Never pick a later block");
    expect(section3).toContain("the lane's probe is the refund reserve's index");
  });

  it("states the two-step deploy facts: the CourtNotSupported window, re-runs, fresh proxies, read-backs", () => {
    expect(FLAT).toContain("No mainnet redeploy is planned.");
    expect(FLAT).toContain("The generated file is for the two-step gateways of 10.5 and always enables the lane.");
    expect(FLAT).toContain("`arbitrationCost` and `createDispute` revert `CourtNotSupported`");
    expect(FLAT).not.toContain("charges nothing (no juror fee, no bridging cost)");
    expect(FLAT).not.toContain("revert `NotImplemented`");
    expect(FLAT).toContain(
      "a re-run sets every value the steps send back to `deploy/utils/veashi/parameters.ts`, `minThreshold` " +
        "(steps 1 and 2) and `creationTimeout` (step 2) included"
    );
    expect(FLAT).toContain(
      "The two-step gateways (ForeignGateway `0.9.0`, HomeGateway `0.9.3`) are never upgraded in place from the " +
        "one-step `0.8.0`"
    );
    expect(FLAT).toContain("(ForeignGateway `0.9.0`; HomeGateway `0.9.3`, or `0.9.0` in step 2)");
    expect(FLAT).toContain("so it may be upgraded in place, but not by step 2: hardhat-deploy deploys the `0.9.3`");
    expect(FLAT).toContain("Step 3 fails unless the ForeignGateway answers `0.9.0` and the HomeGateway `0.9.3`");
    expect(SECTION).toContain('$H "version()(string)"             # "0.9.3"');
    expect(FLAT).not.toContain("both gateways answer `0.9.0`");
    expect(FLAT).toContain("Never select `VeashiMock` with these tags");
    expect(FLAT).toContain("step 2 also reads the ForeignGateway through it (`version()` and `minThreshold`");
    expect(FLAT).toContain("its `arbitrationCost(<Lightbulb extraData>)` does not revert and equals the juror fees");
    expect(FLAT).toContain("the HomeGateway's `minThreshold` is at most the ForeignGateway's");
    for (const call of ['"version()(string)"', '"minThreshold()(uint256)"', '"creationTimeout()(uint256)"']) {
      expect(SECTION, call).toContain(call);
    }
    // The bot creates and executes; the executor only delivers.
    expect(FLAT).toContain("The delivery only records the dispute");
    expect(FLAT).toContain("then the bot creates it (`createReceivedDispute`, `dispute:base-arbitrum:home`)");
    expect(FLAT).toContain("then the bot executes the ruling (`executeRuling`, `dispute:base-arbitrum:foreign`)");
    expect(FLAT).not.toContain("the dispute leg reverts `InsufficientFunds` on Arbitrum");
  });

  // Each corrected sentence, and the old wording gone.
  const allFlat = flat(RUNBOOK);
  const readmeFlat = flat(readFileSync(join(botRoot, "README.md"), "utf8"));
  const disputeReadme = flat(read("dispute/README.md"));

  it("says the refill goes on only for the one-step 0.8.0 pair when a version turns the dispute lane off", () => {
    const section8 = flat(between("## 8. When the bot asks for you", "## 9. "));
    expect(section8).toContain("Both gateways `0.8.0` (the one-step pair): the refill goes on too");
    expect(section8).toContain(
      "Any other answer, a mixed `0.8.0`/`0.9.0` pair included: the refill also holds the pair's sweep"
    );
    expect(section8).toContain("disabling the lane does not release the sweep");
    expect(section8).toContain("Both `0.8.0`: none, the critical is expected");
    expect(section8).not.toContain("Refills, reporter funding and rate updates go on.");
    expect(disputeReadme).toContain("and so does the refill on the one-step `0.8.0` pair only");
    expect(disputeReadme).not.toContain("the refill and reporter lanes go on as before");
    expect(FLAT).toContain("there that critical is expected and needs no action");
    expect(FLAT).toContain("A mixed pair (one gateway `0.8.0`, the other not) holds the refill's sweep as well");
  });

  it("sends the creation failure only after a decoded revert, in every summary", () => {
    const rule =
      "with a decoded reason other than funds or a bot fault (no revert data, an RPC error or a refusal never qualifies)";
    expect(readmeFlat).toContain(`whose last create attempt still reverts ${rule}`);
    expect(FLAT).toContain(`whose last create still reverts ${rule}`);
    expect(readmeFlat).not.toContain("for any reason but funds or a bot fault");
    expect(allFlat).not.toContain("reverts for a reason other than funds or a bot fault");
    const section8 = flat(between("## 8. When the bot asks for you", "## 9. "));
    expect(section8).toContain("in attention nothing at all is sent for the dispute, not even a create");
    expect(section8).toContain(
      "c and d hold a failure the last create qualified for, a revert with a decoded reason other than funds"
    );
  });

  it("never says funding cannot fail a dispute: past its timeout anyone can", () => {
    for (const [name, text] of [
      ["RUNBOOK", allFlat],
      ["README", readmeFlat],
      ["dispute README", disputeReadme],
    ]) {
      expect(text, name).not.toMatch(/funding never fails a dispute|want of funds never fails a dispute/i);
    }
    expect(FLAT).toContain(
      "The bot never fails a dispute for want of funds, but `sendCreationFailure` is permissionless: past the " +
        "creation timeout anyone may fail a dispute still waiting, so fund the HomeGateway before then."
    );
    expect(FLAT).toContain("The refill reacts only when `referenceCaseCostEth` is set and the ForeignGateway has fees");
    const section8 = flat(between("## 8. When the bot asks for you", "## 9. "));
    expect(section8).toContain("past the creation timeout anyone else may fail a dispute still waiting");
    expect(section8).toContain("Fund the HomeGateway before the creation timeout");
    expect(section8).toContain("The refill tops it up only when the pair's `referenceCaseCostEth` is set");
    expect(section8).not.toContain("The refill tops the HomeGateway up.");
    expect(readmeFlat).toContain("past the timeout anyone else may send the failure");
  });

  it("gives changeYaho and changeYaru the gateways' own no-open-dispute condition (10.5, 10.9)", () => {
    const contracts = join(botRoot, "..", "..", "contracts", "src", "gateway");
    for (const gateway of ["HomeGateway.sol", "ForeignGateway.sol"]) {
      const source = readFileSync(join(contracts, gateway), "utf8");
      for (const setter of ["changeYaho", "changeYaru"]) {
        const at = source.indexOf(`function ${setter}(`);
        expect(at, `${gateway} ${setter}`).toBeGreaterThan(0);
        const natspec = source.slice(source.lastIndexOf("/// @dev", at), at);
        expect(natspec, `${gateway} ${setter}`).toContain(
          "Only call it when no dispute is open (not enforced on-chain)"
        );
      }
      expect(source, gateway).toContain("if (msg.sender != yaru) revert YaruOnly();");
    }
    expect(FLAT).toContain(
      "So call `changeYaho` and `changeYaru` only when no dispute is open on either gateway, none between its relay " +
        "on Base and the delivery of its ruling or creation failure back on Base"
    );
    expect(FLAT).toContain("a message the old Yaru still executes is rejected (`onMessage` reverts `YaruOnly`)");
    expect(FLAT).toContain("`changeYaho` and `changeYaru` only when no dispute is open, 10.9");
    expect(FLAT).toContain(
      "Each dispute keeps the oracle selection it was created with (a snapshot), but its messages"
    );
    expect(FLAT).not.toContain("Existing disputes keep the oracles they were created with");
  });

  it("refuses a later --home-start-block than the recorded receipt (10.12)", () => {
    expect(FLAT).toContain(
      "With a recorded receipt the flag may only move the start earlier: a later block is refused"
    );
  });
});

describe("README", () => {
  it("explains the case counts in hundreds with the ETH figures of the parameters", () => {
    const readme = readFileSync(join(botRoot, "README.md"), "utf8").replace(/\s+/g, " ");
    const cost = parseEther(REFERENCE_CASE_COST_ETH);
    expect(readme).toContain("case counts are in hundreds");
    expect(readme).toContain(`\`referenceCaseCostEth\` ${REFERENCE_CASE_COST_ETH} ETH`);
    expect(readme).toContain(
      `below ${REFILL.lowWaterCases} cases (${eth(cost * BigInt(REFILL.lowWaterCases))} ETH) up to ` +
        `${REFILL.targetCases} cases (${eth(cost * BigInt(REFILL.targetCases))} ETH)`
    );
    expect(readme).not.toMatch(/case counts are in thousands/);
  });
});
