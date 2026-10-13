// Mainnet mode must not say anything that assumes the local demo ([O9], [O11]): every string the mode can show, from the
// copy tables, the route, wallet, status, preview and circuit models and every error and failure text.
import { BaseError, HttpRequestError } from "viem";
import { describe, expect, it } from "vitest";
import type { Oracle, OracleReport, RequestStage, StageTx, SwitchRequest } from "../data";
import { allErrorsAbi } from "../data/abi";
import { describeRevert, describeError as describeDataError, type DecodedRevert } from "../data/errors";
import { requestModel, previewModel, NODE_TITLES, PREVIEW_NODE_TITLES } from "./circuitModel";
import { FORBIDDEN_TEXT, MAINNET_FORBIDDEN_TEXT, modeCopy, type ModeCopy } from "./copy";
import { describeError, plainError, sendFailure } from "./errors";
import { chainNames, routeConfig, walletGate, walletTexts } from "./route";
import {
  logEntries,
  nowModel,
  pausedModel,
  RETURN_DELIVERY_BODY,
  RETURN_DELIVERY_NEXT,
  STAGE_LABEL,
  txName,
} from "./trackModel";

const MAINNET =
  /\blocal\b|devnet|\bdemo\b|test wallet|anvil|yarn|no explorer|sent to a public network|falls back to a public network/i;
const chains = {
  foreign: { key: "foreign" as const, id: 8453, name: "Base", rpcUrl: "https://mainnet.base.org", explorerTxUrl: null },
  home: {
    key: "home" as const,
    id: 42161,
    name: "Arbitrum One",
    rpcUrl: "https://arb1.arbitrum.io/rpc",
    explorerTxUrl: null,
  },
};
const route = routeConfig(chains, "mainnet");
const names = chainNames(route);
const oracles: Oracle[] = ["CCIP", "LayerZero", "Axelar"].map((name, id) => ({
  id,
  name,
  via: `${name} reporter and adapter`,
  enabled: true,
  bridgingCostWei: 1n,
}));
const OWNER = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
const tx = (stage: StageTx["stage"], n: number): StageTx => ({
  stage,
  chain: stage === "submitted" || stage === "switched" ? "foreign" : "home",
  label: "requestSwitch",
  hash: `0x${n.toString(16).padStart(64, "0")}`,
});
const STAGES: RequestStage[] = [
  "submitted",
  "dispute-relaying",
  "dispute-received",
  "ruled",
  "ruling-relaying",
  "switched",
  "failed",
];

function req(stage: RequestStage, reported: number): SwitchRequest {
  const past = (s: RequestStage[]) => s.includes(stage);
  const report = (leg: OracleReport["leg"]): OracleReport[] =>
    [0, 1, 2].map((oracleId) => ({ oracleId, leg, status: oracleId < reported ? "reported" : "pending" }));
  return {
    disputeId: 7n,
    homeDisputeId: past(["dispute-received", "ruled", "ruling-relaying", "switched"]) ? 3n : null,
    owner: OWNER,
    selection: { oracleIds: [0, 1, 2], threshold: 2 },
    paid: { token: "native", amount: 1n },
    stage,
    ruling: past(["ruled", "ruling-relaying", "switched"]) ? 1 : 0,
    reports: [...report("dispute"), ...report("ruling")],
    txs: [tx("submitted", 1)],
    error:
      stage === "failed"
        ? "The court side of this deployment lacks ETH to open the case. The operator needs to fund it.\nThe HomeGateway on Arbitrum One needs 0.1 ETH and holds 0 ETH; the case is created as soon as it is funded."
        : null,
    updatedAt: 0,
  };
}

/** Every value of an object tree that is a string, calling the functions with the chain names. */
function strings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (typeof value === "function")
    strings(
      (value as (n: unknown) => unknown).length === 0
        ? (value as () => unknown)()
        : (value as (n: unknown) => unknown)(names),
      out
    );
  else if (Array.isArray(value)) value.forEach((v) => strings(v, out));
  else if (value && typeof value === "object") Object.values(value).forEach((v) => strings(v, out));
  return out;
}

function allMainnetText(): { source: string; text: string }[] {
  const out: { source: string; text: string }[] = [];
  const add = (source: string, ...texts: (string | null | undefined)[]) => {
    for (const text of texts) if (text) out.push({ source, text });
  };
  // the copy tables: help stages, terms and note, intro and every other table entry
  const copy: ModeCopy = modeCopy("mainnet");
  for (const text of strings(copy)) add("modeCopy", text);
  for (const h of copy.helpStages) add("help stages", h.lead, h.rest);
  for (const t of copy.helpTerms) add("help terms", t.term, t.text);
  // route: labels and the pill; the wallet gate in every state
  add("route", route.fromLabel, route.toLabel, route.pill);
  for (const status of ["disconnected", "connecting", "connected", "wrong-chain"] as const) {
    for (const networkUp of [true, false])
      add(
        `gate ${status}`,
        walletGate({ networkUp, status, chainId: status === "wrong-chain" ? 1 : 8453, route }).message
      );
  }
  // wallet strings: the strip, the account menu and the connect errors
  for (const text of strings(
    Object.fromEntries(
      Object.entries(walletTexts("mainnet", route)).map(([k, v]) => [
        k,
        typeof v === "function" ? [v(true), v(false)] : v,
      ])
    )
  ))
    add("wallet", text);
  // models
  for (const text of [
    ...Object.values(STAGE_LABEL),
    ...Object.values(NODE_TITLES),
    ...Object.values(PREVIEW_NODE_TITLES),
    RETURN_DELIVERY_BODY.mainnet,
    RETURN_DELIVERY_NEXT.mainnet,
  ])
    add("titles", text);
  for (const stage of STAGES) {
    for (const reported of [0, 1, 2, 3]) {
      const r = req(stage, reported);
      for (const canSimulate of [true, false]) {
        const n = nowModel(r, oracles, names, { canSimulate, mode: "mainnet", bulb: { kind: "known", on: true } });
        add(`now ${stage}/${reported}`, n.title, n.body, n.statusText, n.next, n.counts);
      }
      for (const e of logEntries(r, oracles, names, "mainnet")) {
        add(`log ${stage}`, e.title);
        add(`tech ${stage}`, e.tech); // technical details: they may name contracts
      }
      const m = requestModel(r, oracles, names, { kind: "known", on: true });
      add(
        `circuit ${stage}`,
        ...m.bulbLabel,
        m.dispute.caption,
        m.ruling.caption,
        ...Object.values(m.sub),
        ...Object.values(m.titles)
      );
      add("tx", txName(tx("ruled", 1)));
      if (stage === "failed") {
        const p = pausedModel(r, names, "mainnet");
        add("paused", p.title, p.lastStep, p.message, p.operatorAction, p.warning);
        add("tech paused", p.detail);
      }
    }
  }
  for (const bulb of [
    { kind: "loading" },
    { kind: "failed" },
    { kind: "disconnected" },
    { kind: "known", on: false },
  ] as const) {
    const m = previewModel(oracles, [0, 1], 2, bulb, names);
    add("preview", ...m.bulbLabel, m.dispute.caption, ...Object.values(m.sub), ...Object.values(m.titles));
    const wait = requestModel(req("switched", 2), oracles, names, bulb);
    add("circuit bulb", ...wait.bulbLabel);
  }
  add("preview", ...previewModel(oracles, [], 1, { kind: "disconnected" }, names).bulbLabel);
  // errors: every custom error's sentence, wallet and network failures, and the failure panel
  const args = (name: string): readonly unknown[] =>
    (allErrorsAbi.find((i) => i.name === name) as unknown as { inputs: { type: string }[] }).inputs.map((i) =>
      i.type === "string" ? "CCIP" : 1n
    );
  for (const item of allErrorsAbi) {
    const revert: DecodedRevert = { errorName: item.name, args: args(item.name) };
    add(`revert ${item.name}`, describeRevert(revert, { mode: "mainnet", homeChainName: "Arbitrum One" }));
    add(
      `revert ${item.name} (error)`,
      describeDataError({ data: revert }, { mode: "mainnet", homeChainName: "Arbitrum One" })
    );
  }
  add("revert ThresholdNotMet()", describeRevert({ errorName: "ThresholdNotMet", args: [] }, { mode: "mainnet" }));
  const unreachable = new HttpRequestError({ url: "https://mainnet.base.org", status: 429 });
  add(
    "http error",
    describeDataError(unreachable, { mode: "mainnet" }),
    describeDataError(new BaseError("short"), { mode: "mainnet" })
  );
  for (const e of [
    new Error("Cancelled before sending.\nSimulation reverted: InsufficientPayment"),
    new Error("Transaction failed: network gas may have been used.\nReverted with InvalidThreshold"),
    new Error("User rejected the request."),
    new Error("Something odd\nwith detail"),
    new Error("InsufficientPayment"),
    new Error("insufficient allowance"),
    new Error("exceeds balance"),
    new Error("Connector not connected"),
    new Error("Failed to fetch"),
  ]) {
    for (const action of ["request", "approve"] as const) {
      const f = sendFailure(e, action, "mainnet");
      add("failure", f.title, f.message, f.advice);
    }
    const d = describeError(e, "mainnet");
    add("describeError", d.text);
    add("plainError", plainError(e, "mainnet"));
  }
  return out;
}

describe("mainnet-mode copy", () => {
  const all = allMainnetText();

  it("collects a substantial set of strings from every source", () => {
    expect(all.length).toBeGreaterThan(300);
    const sources = new Set(all.map((a) => a.source.split(" ")[0]));
    for (const s of [
      "modeCopy",
      "help",
      "route",
      "gate",
      "wallet",
      "now",
      "log",
      "circuit",
      "preview",
      "revert",
      "failure",
      "describeError",
      "paused",
      "http",
    ]) {
      expect(sources, `a source named ${s}`).toContain(s);
    }
  });

  it("matches none of /\\blocal\\b|devnet|\\bdemo\\b|test wallet|anvil|yarn|no explorer|sent to a public network|falls back to a public network/i", () => {
    const bad = all.filter((a) => MAINNET.test(a.text)).map((a) => `${a.source}: ${a.text}`);
    expect(bad).toEqual([]);
    expect(MAINNET_FORBIDDEN_TEXT[0].source).toBe(MAINNET.source);
  });

  it("also keeps to the default-view rules of the devnet copy (technical details and revert details may name contracts)", () => {
    const defaultView = all.filter((a) => !/^(tech|revert|failure|describeError|http|plainError)/.test(a.source));
    for (const { source, text } of defaultView)
      for (const re of FORBIDDEN_TEXT) expect(text, `${source}: "${text}" vs ${re}`).not.toMatch(re);
  });

  it("says the app runs on Base and Arbitrum One with real funds, and names the executor, not the bot", () => {
    const copy = modeCopy("mainnet");
    expect(copy.helpNote).toMatch(/Base and Arbitrum One.*real funds/);
    expect(route.pill).toBe("Base → Arbitrum One");
    expect(all.map((a) => a.text).join("\n")).toMatch(/Hashi executor/);
    expect(
      all.filter((a) => /\bbot\b|\brelayer\b|relay service/i.test(a.text)).map((a) => `${a.source}: ${a.text}`)
    ).toEqual([]);
  });

  it("says when a leg's hashes are stored but not executed yet, naming the executor", () => {
    const n = nowModel(req("dispute-relaying", 2), oracles, names, { canSimulate: false, mode: "mainnet" });
    expect(n.statusText).toBe("Stored, not executed yet");
    expect(`${n.title} ${n.body} ${n.next}`).toMatch(/Hashi executor/);
    expect(n.counts).toBe("2 reported · 2 required");
    const back = nowModel(req("ruling-relaying", 2), oracles, names, { canSimulate: false, mode: "mainnet" });
    expect(back.statusText).toBe("Stored, not executed yet");
    // fewer reports than the threshold: still reporting
    expect(
      nowModel(req("dispute-relaying", 1), oracles, names, { canSimulate: false, mode: "mainnet" }).statusText
    ).toBe("In progress");
    // the devnet never says it: its relayer executes at once
    expect(
      nowModel(req("dispute-relaying", 2), oracles, names, { canSimulate: false, mode: "devnet" }).statusText
    ).toBe("In progress");
  });

  it("asks for the ruling only from the viewer who may give it, and in mainnet words", () => {
    const asked = nowModel(req("dispute-received", 2), oracles, names, { canSimulate: true, mode: "mainnet" });
    expect(asked.title).toBe("Your turn: give the court's ruling");
    expect(asked.action).toBe("simulate");
    const waiting = nowModel(req("dispute-received", 2), oracles, names, { canSimulate: false, mode: "mainnet" });
    expect(waiting.action).toBeNull();
    expect(waiting.title).toMatch(/Your request is in court/);
  });

  it("keeps the devnet's own copy unchanged", () => {
    const dev = modeCopy("devnet");
    expect(dev.intro).toBe("Send a request through two local chains, then simulate the court's decision on Track.");
    expect(dev.routeBadge.title).toBe("Local devnet only");
    expect(
      routeConfig(
        { foreign: { ...chains.foreign, name: "Base-like" }, home: { ...chains.home, name: "Arbitrum-like" } },
        "devnet"
      ).pill
    ).toBe("Local · Base-like → Arbitrum-like");
    expect(walletTexts("devnet", routeConfig(chains, "devnet")).testWallet?.button).toBe("Use test wallet");
    expect(walletTexts("mainnet", route).testWallet).toBeNull();
  });
});
