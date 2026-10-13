import { describe, expect, it } from "vitest";
import type { Address } from "../data";
import { rulingOffered, type RulerRead } from "./ruling";

const RULER = "0x9d3f6a1e2B7c4850D1e6F93A7B2c04E58f1a6d3B" as Address;
const OTHER = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266" as Address;
const known: RulerRead = { kind: "known", address: RULER };
const mainnet = { kind: "mainnet" } as const;
const devnet = { kind: "devnet" } as const;

describe("who is offered the ruling panel", () => {
  it("mainnet: only the connected account that is rulers(HomeGateway), compared without case", () => {
    expect(rulingOffered({ action: mainnet, account: RULER, ruler: known })).toBe(true);
    expect(rulingOffered({ action: mainnet, account: RULER.toLowerCase() as Address, ruler: known })).toBe(true);
    expect(rulingOffered({ action: mainnet, account: OTHER, ruler: known })).toBe(false);
  });
  it("mainnet: not to a disconnected account", () => {
    expect(rulingOffered({ action: mainnet, account: null, ruler: known })).toBe(false);
  });
  it("mainnet: fails closed while the ruler is unknown or its lookup failed", () => {
    expect(rulingOffered({ action: mainnet, account: RULER, ruler: { kind: "loading" } })).toBe(false);
    expect(rulingOffered({ action: mainnet, account: RULER, ruler: { kind: "failed" } })).toBe(false);
  });
  it("offers nothing without a ruling action", () => {
    expect(rulingOffered({ action: undefined, account: RULER, ruler: known })).toBe(false);
  });
  it("devnet: the local demo's panel is offered with the test wallet's action, as before", () => {
    expect(rulingOffered({ action: devnet, account: null, ruler: { kind: "loading" } })).toBe(true);
    expect(rulingOffered({ action: devnet, account: OTHER, ruler: { kind: "failed" } })).toBe(true);
  });
});
