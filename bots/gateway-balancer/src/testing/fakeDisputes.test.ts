import { concat, decodeFunctionData, keccak256 } from "viem";
import { describe, expect, it } from "vitest";
import { foreignGatewayAbi } from "../contracts/abi";
import { CREATE_RECEIVED_DISPUTE_SELECTOR, encodeDisputeMessage } from "../gateway/disputeMessage";
import { checkGatewayVersions } from "../gateway/versionGate";
import { EXAMPLE_ADDRESSES, EXAMPLE_CHAINS, FakeForeignDisputeGateway, FakeHomeDisputeGateway } from ".";
import { describeDisputeGatewayContract } from "./disputeGatewayContract";

function pair() {
  const foreign = new FakeForeignDisputeGateway(
    "eth-home",
    EXAMPLE_CHAINS.foreignEth,
    EXAMPLE_ADDRESSES.foreignGatewayEth
  );
  const home = new FakeHomeDisputeGateway(
    "eth-home",
    EXAMPLE_CHAINS.home,
    EXAMPLE_ADDRESSES.homeGatewayEth,
    BigInt(EXAMPLE_CHAINS.foreignEth),
    EXAMPLE_ADDRESSES.foreignGatewayEth
  );
  return { foreign, home };
}

describeDisputeGatewayContract("the fakes", () => {
  const { foreign, home } = pair();
  return {
    home,
    foreign,
    foreignHead: foreign.blockNumber,
    homeReads: () => home.reads.map((read) => read.blockNumber),
    foreignReads: () => foreign.reads.map((read) => read.blockNumber),
    seedForeign(foreignId, hash, dataId = foreignId) {
      const dispute = foreign.createDispute();
      foreign.disputes.delete(dispute.foreignId);
      foreign.disputes.set(foreignId, { ...dispute, foreignId, hash, data: { ...dispute.data, id: dataId } });
    },
  };
});

describe("the fake dispute gateways", () => {
  it("hash a relayed dispute alike on both sides, so the fake create passes the message checks", async () => {
    const { foreign, home } = pair();
    const dispute = foreign.createDispute({ templateUri: "https://example.org/t.json" });
    expect(dispute.foreignId).toBe(1n);
    const log = home.deliver(dispute.message, { blockNumber: 990n });
    expect(log.hash).toBe(dispute.hash);
    expect(log.message.data).toBe(encodeDisputeMessage(dispute.message));
    expect((await home.receivedDispute(dispute.hash)).messageHash).toBe(keccak256(log.message.data));

    const check = await home.createTx(dispute.hash, log.message.data);
    if (!check.ok) throw new Error(check.detail);
    expect(check.request.data).toBe(concat([CREATE_RECEIVED_DISPUTE_SELECTOR, log.message.data]));
    expect(check.message).toEqual(dispute.message);
  });

  it("refuses a redacted copy, a delivery to another ForeignGateway and an undelivered hash", async () => {
    const { foreign, home } = pair();
    const dispute = foreign.createDispute({ templateUri: "https://example.org/t.json" });
    const redacted = encodeDisputeMessage({ ...dispute.message, templateUri: "[redacted-url]" });
    const log = home.deliver(dispute.message, { data: redacted });
    expect(await home.createTx(dispute.hash, log.message.data)).toMatchObject({ ok: false, reason: "message-hash" });
    expect(await home.createTx(foreign.createDispute().hash, log.message.data)).toMatchObject({
      ok: false,
      reason: "not-received",
    });

    home.foreignGateway = EXAMPLE_ADDRESSES.foreignGatewayUsdc;
    const elsewhere = home.deliver(dispute.message);
    expect(elsewhere.hash).not.toBe(dispute.hash);
  });

  it("reads one dispute through its life: relayed, ruled or failed, executed, refund pending", async () => {
    const { foreign } = pair();
    const ruled = foreign.createDispute();
    const failed = foreign.createDispute();
    expect(await foreign.readDispute(3n)).toBeNull();
    foreign.receive(ruled.foreignId, { ruling: 1n });
    foreign.receive(failed.foreignId, { creationFailed: true });
    foreign.execute(ruled.foreignId);
    foreign.execute(failed.foreignId);
    expect(await foreign.readDispute(1n, 999n)).toMatchObject({
      data: { ruled: true },
      ruling: { ruling: 1n, creationFailed: false, executed: true },
      refundPending: false,
      blockNumber: 999n,
    });
    expect(await foreign.readDispute(2n)).toMatchObject({
      ruling: { creationFailed: true, executed: true },
      refundPending: true,
      blockNumber: 1000n,
    });
    expect(await foreign.disputeData(`0x${"1".repeat(64)}`)).toMatchObject({ id: 0n, relayed: false });
    expect(decodeFunctionData({ abi: foreignGatewayAbi, data: foreign.executeRulingTx(2n).data! })).toEqual({
      functionName: "executeRuling",
      args: [2n],
    });
  });

  it("serve logs by range and find one by locator", async () => {
    const { foreign, home } = pair();
    const first = home.deliver(foreign.createDispute().message, { blockNumber: 900n });
    const second = home.deliver(foreign.createDispute().message, { blockNumber: 900n });
    home.deliver(foreign.createDispute().message, { blockNumber: 950n });
    expect((await home.disputeReceivedLogs(900n, 949n)).map((l) => l.hash)).toEqual([first.hash, second.hash]);
    expect(second.message.logIndex).toBe(1);
    const { blockNumber, transactionHash, logIndex } = second.message;
    expect(await home.disputeReceivedLogAt(second.hash, { blockNumber, transactionHash, logIndex })).toEqual(second);
    expect(await home.disputeReceivedLogAt(first.hash, { blockNumber, transactionHash, logIndex })).toBeNull();
    await expect(home.disputeReceivedLogs(950n, 900n)).rejects.toThrow();
  });

  it("feed the version gate, failing reads included", async () => {
    const { foreign, home } = pair();
    const accepted = { home: ["0.9.3"], foreign: ["0.9.0"] };
    // The fakes answer as the gateways the bot is built against: HomeGateway 0.9.3, ForeignGateway 0.9.0.
    expect(await checkGatewayVersions(home, foreign, accepted)).toEqual({
      status: "supported",
      home: "0.9.3",
      foreign: "0.9.0",
    });
    foreign.versionValue = null;
    expect((await checkGatewayVersions(home, foreign, accepted)).status).toBe("unsupported");
    home.failReads = new Error("HTTP request failed");
    expect((await checkGatewayVersions(home, foreign, accepted)).status).toBe("unreadable");
  });
});
