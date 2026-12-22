import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { appConfigSchema } from "../config/schema";
import { exampleConfig, makeFakePorts } from "../testing";
import { acceptedGatewayVersions, disputeConfigSchema, pairDisputeConfigSchema } from "./config";
import { createDisputeLoops } from "./index";
import { createDisputeGateways } from "../gateway";
import { intervalResolver } from "../platform/app/scheduler";

const lane = (path: string) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8")) as unknown;

describe("dispute config", () => {
  it("parses an empty section to the defaults, with no pair serviced", () => {
    const defaults = {
      supportedGatewayVersions: ["0.9.0"],
      supportedHomeGatewayVersions: ["0.9.3"],
      versionRecheckMs: 3_600_000,
      pairs: {},
    };
    expect(disputeConfigSchema.parse(undefined)).toEqual(defaults);
    expect(disputeConfigSchema.parse({})).toEqual(defaults);
    expect(() => disputeConfigSchema.parse({ versionRecheckMs: 0 })).toThrow();
  });

  it("accepts 0.9.0 from both gateways and 0.9.3 from the HomeGateway only, by default", () => {
    expect(acceptedGatewayVersions(disputeConfigSchema.parse({}))).toEqual({
      home: ["0.9.0", "0.9.3"],
      foreign: ["0.9.0"],
    });
    // A file written before supportedHomeGatewayVersions existed loads unchanged; its list still holds for both.
    const older = disputeConfigSchema.parse({ supportedGatewayVersions: ["0.9.0", "0.9.2"] });
    expect(acceptedGatewayVersions(older)).toEqual({ home: ["0.9.0", "0.9.2", "0.9.3"], foreign: ["0.9.0", "0.9.2"] });
    const none = disputeConfigSchema.parse({ supportedHomeGatewayVersions: [] });
    expect(acceptedGatewayVersions(none)).toEqual({ home: ["0.9.0"], foreign: ["0.9.0"] });
    const repeated = { supportedGatewayVersions: ["0.9.3"], supportedHomeGatewayVersions: ["0.9.3"] };
    expect(acceptedGatewayVersions(disputeConfigSchema.parse(repeated))).toEqual({
      home: ["0.9.3"],
      foreign: ["0.9.3"],
    });
    expect(() => disputeConfigSchema.parse({ supportedHomeGatewayVersions: [""] })).toThrow();
  });

  it("fills every pair default", () => {
    expect(pairDisputeConfigSchema.parse({})).toEqual({
      enabled: false,
      logChunkBlocks: 10_000,
      maxProbePerTick: 25,
      maxReadsPerTick: 50,
      maxSubmitsPerTick: 1,
      stallAlertMs: 3_600_000,
      gasCaps: { createReceivedDispute: 3_000_000n, executeRuling: 1_000_000n, sendCreationFailure: 3_000_000n },
      executeRuling: { maxAttempts: 5, arbitrables: "any", recheckMs: 21_600_000 },
      creationFailure: { lightClientOracles: [], marginSeconds: 300 },
      backoff: { initialMs: 60_000, maxMs: 3_600_000, warnAfterAttempts: 3 },
    });
  });

  it("requires homeStartBlock on an enabled pair, and refuses unknown keys and inverted backoff", () => {
    expect(() => pairDisputeConfigSchema.parse({ enabled: true })).toThrow(/homeStartBlock/);
    expect(pairDisputeConfigSchema.parse({ enabled: true, homeStartBlock: 7 }).homeStartBlock).toBe(7);
    expect(() => pairDisputeConfigSchema.parse({ homeStartBlok: 7 })).toThrow();
    expect(() => pairDisputeConfigSchema.parse({ gasCaps: { createDispute: 1 } })).toThrow();
    expect(() => pairDisputeConfigSchema.parse({ backoff: { initialMs: 10, maxMs: 5 } })).toThrow(/initialMs/);
    expect(() => pairDisputeConfigSchema.parse({ executeRuling: { arbitrables: [] } })).toThrow();
    expect(() => pairDisputeConfigSchema.parse({ executeRuling: { arbitrables: ["0x12"] } })).toThrow();
    expect(() => disputeConfigSchema.parse({ supportedGatewayVersions: [] })).toThrow();
  });

  it("parses the lane's example-config.json and the dispute section of config/example.json, none enabled", () => {
    const example = disputeConfigSchema.parse(lane("./example-config.json"));
    expect(acceptedGatewayVersions(example)).toEqual(acceptedGatewayVersions(disputeConfigSchema.parse({})));
    expect(example.pairs["arc-arbitrum"]).toEqual(pairDisputeConfigSchema.parse({}));
    // No placeholder start block: enabling the example pair needs the HomeGateway's deployment block.
    const examplePair = (lane("./example-config.json") as { pairs: Record<string, object> }).pairs["arc-arbitrum"];
    expect(() => pairDisputeConfigSchema.parse({ ...examplePair, enabled: true })).toThrow(/homeStartBlock/);
    const app = appConfigSchema.parse(lane("../../config/example.json"));
    expect(Object.keys(app.dispute.pairs).sort()).toEqual(["arc-arbitrum", "base-arbitrum"]);
    expect(Object.values(app.dispute.pairs).some((pair) => pair.enabled)).toBe(false);
    // Each pair id of the lane example is a pair of the example topology.
    const ids = app.topology.pairs.map((pair) => pair.id);
    for (const id of Object.keys(example.pairs)) expect(ids).toContain(id);
  });

  it("is scheduled by platform.schedule.intervalsMs.dispute, or per loop id", () => {
    const interval = intervalResolver({ dispute: 30_000, "dispute:usdc-home:home": 10_000 }, 60_000);
    expect(interval("dispute:usdc-home:foreign")).toBe(30_000);
    expect(interval("dispute:usdc-home:home")).toBe(10_000);
    expect(intervalResolver({}, 60_000)("dispute:usdc-home:home")).toBe(60_000);
  });

  it("refuses a pair the topology does not have, and builds loops only for enabled pairs, with no chain I/O", () => {
    const unknown = makeFakePorts(exampleConfig({ dispute: { pairs: { nope: {} } } }));
    expect(() => createDisputeLoops(unknown, { gateways: createDisputeGateways(unknown) })).toThrow(
      "dispute.pairs: unknown pair nope"
    );
    const ports = makeFakePorts(
      exampleConfig({ dispute: { pairs: { "usdc-home": { enabled: true, homeStartBlock: 5 }, "eth-home": {} } } })
    );
    const chainCalls: string[] = [];
    for (const chain of ports.chains.values()) {
      chain.getBlockNumber = async () => {
        chainCalls.push("getBlockNumber");
        return 0n;
      };
    }
    const loops = createDisputeLoops(ports, { gateways: createDisputeGateways(ports) });
    expect(loops.map((loop) => loop.id)).toEqual(["dispute:usdc-home:foreign", "dispute:usdc-home:home"]);
    expect(chainCalls).toEqual([]);
  });
});
