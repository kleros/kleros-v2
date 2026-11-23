import fs from "fs";
import path from "path";
import { expect } from "chai";
import { ethers } from "hardhat";
import { Bridges } from "@kleros/veashi-sdk";
import { COST_MARGIN, COST_ROUNDING_WEI, MAINNET_DEFAULTS, USDC_PER_ETH } from "../../deploy/utils/veashi";
import { REPO_ROOT } from "./fixture";

/**
 * The mainnet bridging costs and court fee against the deployed reporters' quotes recorded on 2026-10-13
 * (decisions [G3], [O6], [O8], [L10]). The rule is recomputed here with its own arithmetic, never the parameters'.
 */

const LIVE_QUOTES = path.join(
  REPO_ROOT,
  "bots",
  "gateway-balancer",
  "src",
  "mainnet",
  "fixtures",
  "live-quotes-2026-10-13.json"
);
type Leg = Record<"ccip" | "lz" | "axelar", { wei: number }>;
const live = (): { legs: Record<"8453->42161" | "42161->8453", Leg> } =>
  JSON.parse(fs.readFileSync(LIVE_QUOTES, "utf8"));

/** One leg's quote x 3 / 2, rounded up to a multiple of 1e13 wei (0.00001 ETH). */
function costPerMessage(quote: number): bigint {
  const tenThousandth = 10n ** 13n;
  const raised = BigInt(quote) * 3n;
  return ((raised + 2n * tenThousandth - 1n) / (2n * tenThousandth)) * tenThousandth;
}

const KEYS = { [Bridges.CCIP]: "ccip", [Bridges.LZ]: "lz", [Bridges.AXELAR]: "axelar" } as const;

describe("Veashi mainnet parameters against the recorded live quotes", () => {
  it("keeps the margin at 3/2 and the rounding at 0.00001 ETH ([G3])", () => {
    expect(COST_MARGIN).to.deep.equal({ numerator: 3n, denominator: 2n });
    expect(COST_ROUNDING_WEI).to.equal(ethers.parseEther("0.00001"));
  });

  it("each oracle's bridgingCost is the sum of both legs' quote x 3/2 rounded up, and covers both quotes", () => {
    const { legs } = live();
    for (const oracle of MAINNET_DEFAULTS.oracles) {
      const key = KEYS[oracle.bridge];
      const [dispute, ruling] = [legs["8453->42161"][key].wei, legs["42161->8453"][key].wei];
      expect(oracle.bridgingCost, key).to.equal(costPerMessage(dispute) + costPerMessage(ruling));
      expect(oracle.bridgingCost >= BigInt(dispute) + BigInt(ruling), key).to.equal(true);
    }
  });

  it("pins the bridging costs of the decisions: CCIP 0.00017, LayerZero 0.00034, Axelar 0.00006 ETH", () => {
    expect(MAINNET_DEFAULTS.oracles.map((o) => [o.id, KEYS[o.bridge], o.bridgingCost])).to.deep.equal([
      [0, "ccip", ethers.parseEther("0.00017")],
      [1, "lz", ethers.parseEther("0.00034")],
      [2, "axelar", ethers.parseEther("0.00006")],
    ]);
    const total = MAINNET_DEFAULTS.oracles.reduce((sum, o) => sum + o.bridgingCost, 0n);
    expect(total).to.equal(ethers.parseEther("0.00057"));
  });

  it("prices the court at about $0.001: 1.3e11 wei per juror, 3 jurors in court 1", () => {
    const { court } = MAINNET_DEFAULTS;
    expect(court).to.deep.equal({ id: 1n, minJurors: 3n, feeForJuror: 130_000_000_000n });
    const caseCost = court.feeForJuror * court.minJurors;
    expect(caseCost).to.equal(ethers.parseEther("0.00000039"));
    // In micro-USDC at USDC_PER_ETH: 3.9e11 wei x 2500 = 975 micro-USDC.
    expect((caseCost * USDC_PER_ETH * 10n ** 6n) / 10n ** 18n).to.equal(975n);
  });
});
