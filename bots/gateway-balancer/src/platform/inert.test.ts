import { parseAbi, parseAbiItem } from "viem";
import { describe, expect, it } from "vitest";
import type { Address } from "../domain";
import { inertChainClient } from "./inert";

const HOLDER: Address = "0x00000000000000000000000000000000000000aa";

describe("inertChainClient", () => {
  it("refuses every method, the log and block reads included, with the method's name", async () => {
    const client = inertChainClient(8453);
    const abi = parseAbi(["function balanceOf(address) view returns (uint256)"]);
    const transfer = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");
    const calls: Array<[string, () => Promise<unknown>]> = [
      ["getBlockNumber", () => client.getBlockNumber()],
      ["getBlockTimestamp", () => client.getBlockTimestamp(5n)],
      ["getNativeBalance", () => client.getNativeBalance(HOLDER)],
      ["getErc20Balance", () => client.getErc20Balance(HOLDER, HOLDER)],
      ["getCode", () => client.getCode(HOLDER)],
      [
        "readContract",
        () => client.readContract({ address: HOLDER, abi, functionName: "balanceOf", args: [HOLDER], blockNumber: 5n }),
      ],
      ["getLogs", () => client.getLogs(HOLDER, transfer, 0n, 10n)],
      ["estimateGas", () => client.estimateGas({ chainId: 8453, to: HOLDER, value: 0n }, HOLDER)],
      ["getTransactionReceipt", () => client.getTransactionReceipt(`0x${"11".repeat(32)}`)],
      ["getTransaction", () => client.getTransaction(`0x${"11".repeat(32)}`)],
      ["getTransactionCount", () => client.getTransactionCount(HOLDER, "pending")],
    ];
    const methods = Object.keys(client).filter((key) => key !== "chainId");
    expect(calls.map(([name]) => name).sort()).toEqual(methods.sort());
    for (const [name, run] of calls) {
      await expect(run(), name).rejects.toThrow(`chain 8453: ${name} is not available in the read-only status command`);
    }
  });
});
