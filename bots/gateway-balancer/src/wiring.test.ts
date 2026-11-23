import { describe, expect, it } from "vitest";
import { createDisputeLoops } from "./dispute";
import { classify, type ClassifyStates } from "./dispute/classify";
import { createDisputeGateways, createGatewayAdapters, createRefundReserve } from "./gateway";
import { ABORTED } from "./platform/executor/executor";
import { createRatesLoops, createPriceOracle } from "./rates";
import { ABORTED_PREFIX } from "./rates/loop";
import { createRefillLoops } from "./refill";
import { isAborted as refillIsAborted } from "./refill/loop";
import { createReporterLoops } from "./reporter";
import { isAborted as reporterIsAborted } from "./reporter/loop";
import { exampleConfig, FakePriceOracle, FakeRouteProvider, FakeTransfers, makeFakePorts } from "./testing";

/**
 * The composition root's contract: every lane factory returns loops with unique ids over the example
 * topology. Stubs return no loops, so this passes before any lane delivers and keeps passing after.
 */
describe("wiring", () => {
  it("builds loops with unique ids from every lane factory", () => {
    // Both pairs' dispute lanes on, so the dispute factory's loops are counted too (off by default: none).
    const dispute = {
      pairs: { "usdc-home": { enabled: true, homeStartBlock: 0 }, "eth-home": { enabled: true, homeStartBlock: 0 } },
    };
    const ports = makeFakePorts(exampleConfig({ dispute }));
    const priceOracle = new FakePriceOracle();
    const routeProvider = new FakeRouteProvider();
    const transfers = new FakeTransfers();
    const gateways = createGatewayAdapters(ports);
    const disputeGateways = createDisputeGateways(ports);
    const refundReserve = createRefundReserve(ports, { gateways: disputeGateways });
    const loops = [
      ...createRefillLoops(ports, { gateways, transfers, priceOracle, refundReserve }),
      ...createReporterLoops(ports, { gateways, transfers, routeProvider }),
      ...createRatesLoops(ports, { priceOracle }),
      ...createDisputeLoops(ports, { gateways: disputeGateways }),
    ];
    const ids = loops.map((loop) => loop.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(id).toMatch(/^(refill|reporter|rate|dispute):/);
    expect(ids.filter((id) => id.startsWith("dispute:"))).toHaveLength(4);
  });

  it("builds no dispute loop for a pair that is not enabled", () => {
    const ports = makeFakePorts();
    expect(createDisputeLoops(ports, { gateways: createDisputeGateways(ports) })).toEqual([]);
  });

  it("exposes a price oracle that answers for every base symbol", async () => {
    const oracle = createPriceOracle(makeFakePorts());
    const result = await oracle.price("ETH");
    expect(["price", "unavailable"]).toContain(result.kind);
  });
});

/**
 * The `aborted:` contract in one run ([L70]): the executor's marker on every `failed` submit that never signed, as
 * the executor writes it, is what each lane's matcher reads as "retry, not a contract rejection".
 */
describe("the aborted: contract between the executor and the loops", () => {
  const executorForms = [
    `${ABORTED} shutdown requested before signing revertData=none`,
    `${ABORTED} the wait budget expired before signing revertData=none`,
    `${ABORTED} HTTP request failed revertData=none`,
    `${ABORTED} interrupted before signing revertData=none`,
    `${ABORTED} chain 999 is not configured; interrupted before signing revertData=none`,
  ];
  const rejections = [
    "execution reverted revertData=0x08c379a0",
    "chain 999 is not configured revertData=none",
    "reserve short on chain 8453 revertData=none",
  ];

  it("every lane matcher accepts the executor's forms and rejects a contract or chain rejection", () => {
    expect(ABORTED_PREFIX).toBe(ABORTED);
    for (const form of executorForms) {
      expect(form).toMatch(/^aborted: .* revertData=none$/);
      expect(form.startsWith(ABORTED_PREFIX)).toBe(true);
      expect(refillIsAborted(form)).toBe(true);
      expect(reporterIsAborted(form)).toBe(true);
    }
    for (const rejection of rejections) {
      expect(rejection.startsWith(ABORTED_PREFIX)).toBe(false);
      expect(refillIsAborted(rejection)).toBe(false);
      expect(reporterIsAborted(rejection)).toBe(false);
    }
  });

  it("the dispute lane's classifier reads each form as a refusal to retry, and a rejection as no refusal", () => {
    // A dispute received, not created, ruled and not executed: nothing in the state decides the outcome.
    const states: Pick<ClassifyStates, "create" | "execute"> = {
      create: {
        home: { receivedAt: 1_700_000_000n, created: false, creationFailed: false },
        messageVerified: true,
        pastDeadline: true,
      },
      execute: { foreign: { ruled: true, executed: false } },
    };
    const failed = (error: string) => ({ kind: "submitted" as const, outcome: { status: "failed" as const, error } });
    for (const call of ["create", "execute"] as const) {
      for (const form of executorForms) {
        expect(classify(call, failed(form), states[call])).toMatchObject({
          class: "aborted",
          action: "retry",
          qualifiesForFailure: false,
        });
      }
      for (const rejection of rejections) {
        expect(["aborted", "gas-reserve", "gas-cap"]).not.toContain(
          classify(call, failed(rejection), states[call]).class
        );
      }
    }
  });
});
