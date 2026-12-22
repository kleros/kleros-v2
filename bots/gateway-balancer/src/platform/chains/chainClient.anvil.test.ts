/**
 * `ViemChainClient.getLogs` and `readContract` at a block against a real node and the compiled TestERC20; the error
 * paths every method shares (transport errors, revert markers, redaction) are in chainClient.test.ts.
 */
import {
  BaseError,
  createPublicClient,
  createWalletClient,
  encodeAbiParameters,
  encodeDeployData,
  encodeFunctionData,
  getAbiItem,
  getAddress,
  http,
  parseAbiItem,
  toEventSelector,
  type AbiEvent,
  type TransactionReceipt,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import bytecode from "../../contracts/bytecode.json";
import { homeGatewayAbi, testErc20Abi } from "../../contracts/abi";
import type { Address, Hex } from "../../domain";
import type { ChainLog } from "../../ports";
import { FakeChainClient } from "../../testing/fakeChain";
import { Redactor } from "../redact";
import { ANVIL_ACCOUNTS, startAnvil, type AnvilInstance } from "../testkit/anvil";
import { ViemChainClient } from "./chainClient";

const CHAIN_ID = 31337;
const ZERO: Address = "0x0000000000000000000000000000000000000000";
const governor = privateKeyToAccount(ANVIL_ACCOUNTS[0]!.privateKey);
const keeper = privateKeyToAccount(ANVIL_ACCOUNTS[1]!.privateKey);
const transferEvent = getAbiItem({ abi: testErc20Abi, name: "Transfer" }) as AbiEvent;
const disputeReceived = getAbiItem({ abi: homeGatewayAbi, name: "DisputeReceived" }) as AbiEvent;
/**
 * Runtime code that emits LOG2 with topic0 = calldata[0:32], topic1 = calldata[32:64] and data = calldata[64:], so
 * the test can have a real node emit any one-indexed-parameter event, such as the HomeGateway's DisputeReceived.
 */
const LOG2_EMITTER_RUNTIME: Hex = "0x60203560003536604090038060406000376000a200";
const EMITTER: Address = "0x00000000000000000000000000000000000000e1";
/** A configured secret that also appears in a log's string: results are never redacted, only error messages. */
const SECRET = "FAKEKEY0123456789abcdef";

type TransferArgs = { from: Address; to: Address; value: bigint };

let anvil: AnvilInstance;
let publicClient: ReturnType<typeof createPublicClient>;
let wallets: Map<Address, ReturnType<typeof createWalletClient>>;
let client: ViemChainClient;
let token: Address;
let otherToken: Address;
/** The receipts of every transaction that touched `token`, in order. */
const tokenReceipts: TransactionReceipt[] = [];
let mintBlock: bigint;
let firstTransferBlock: bigint;
let approvalBlock: bigint;
let sharedBlock: bigint;

async function receipt(hash: Hex): Promise<TransactionReceipt> {
  const mined = await publicClient.waitForTransactionReceipt({ hash, pollingInterval: 50 });
  expect(mined.status).toBe("success");
  return mined;
}

async function send(from: typeof governor, to: Address | null, data: Hex): Promise<Hex> {
  return wallets.get(from.address)!.sendTransaction({ account: from, chain: null, to, data });
}

function transferData(to: Address, value: bigint): Hex {
  return encodeFunctionData({ abi: testErc20Abi, functionName: "transfer", args: [to, value] });
}

async function deployToken(name: string): Promise<TransactionReceipt> {
  const data = encodeDeployData({ abi: testErc20Abi, bytecode: bytecode.testErc20 as Hex, args: [name, name] });
  return receipt(await send(governor, null, data));
}

/** The receipt's own view of the `event` logs `address` emitted: what getLogs must return for that transaction. */
function receiptLogs(mined: TransactionReceipt, address: Address, event: AbiEvent) {
  return mined.logs
    .filter((log) => getAddress(log.address) === getAddress(address) && log.topics[0] === toEventSelector(event))
    .map((log) => ({
      blockNumber: log.blockNumber,
      logIndex: log.logIndex,
      transactionHash: log.transactionHash,
      data: log.data,
      topics: log.topics,
    }));
}

const locator = (log: ChainLog<unknown>) => ({
  blockNumber: log.blockNumber,
  logIndex: log.logIndex,
  transactionHash: log.transactionHash,
  data: log.data,
  topics: log.topics,
});

async function failure(run: () => Promise<unknown>): Promise<Error> {
  return run().then(
    () => new Error("unexpectedly succeeded"),
    (error: unknown) => error as Error
  );
}

function expectPlainError(error: Error): void {
  expect(error.message).not.toBe("unexpectedly succeeded");
  expect(error).not.toBeInstanceOf(BaseError);
  expect((error as Error & { cause?: unknown }).cause).toBeUndefined();
  expect(error.message).not.toContain("revertData=");
  expect(error.message).not.toContain(anvil.url);
}

beforeAll(async () => {
  anvil = await startAnvil(CHAIN_ID);
  publicClient = createPublicClient({ transport: http(anvil.url), pollingInterval: 50 });
  wallets = new Map(
    [governor, keeper].map((account) => [account.address, createWalletClient({ account, transport: http(anvil.url) })])
  );
  client = new ViemChainClient(CHAIN_ID, http(anvil.url, { retryCount: 0 }), new Redactor([anvil.url, SECRET]).text);

  // Empty blocks first, so a read before the token existed is not only a read at block 0. Then block by block: the
  // mint (in the constructor), a second token, a transfer, an approval (not a Transfer).
  await anvil.rpc("anvil_mine", ["0x3"]);
  const deployed = await deployToken("TST");
  token = deployed.contractAddress!;
  mintBlock = deployed.blockNumber;
  tokenReceipts.push(deployed);
  otherToken = (await deployToken("OTH")).contractAddress!;
  const first = await receipt(await send(governor, token, transferData(keeper.address, 10n)));
  firstTransferBlock = first.blockNumber;
  tokenReceipts.push(first);
  const approval = await receipt(
    await send(
      governor,
      token,
      encodeFunctionData({ abi: testErc20Abi, functionName: "approve", args: [keeper.address, 99n] })
    )
  );
  approvalBlock = approval.blockNumber;

  // Three transactions of one sender in one block, the other token's in the middle: log indexes 0, 1 and 2.
  await anvil.rpc("evm_setAutomine", [false]);
  const hashes = [
    await send(governor, token, transferData(keeper.address, 1n)),
    await send(governor, otherToken, transferData(keeper.address, 4n)),
    await send(governor, token, transferData(keeper.address, 2n)),
  ];
  await anvil.rpc("evm_mine", []);
  await anvil.rpc("evm_setAutomine", [true]);
  const shared = await Promise.all(hashes.map(receipt));
  sharedBlock = shared[0]!.blockNumber;
  for (const mined of shared) expect(mined.blockNumber).toBe(sharedBlock);
  tokenReceipts.push(shared[0]!, shared[2]!);

  // A transfer back from the keeper, on its own block.
  tokenReceipts.push(await receipt(await send(keeper, token, transferData(governor.address, 5n))));
  await anvil.rpc("evm_mine", []);
});

afterAll(async () => {
  await anvil?.stop();
});

describe("ViemChainClient.getLogs against TestERC20", () => {
  it("returns every Transfer of one token, decoded, with the locator and raw fields its receipts show", async () => {
    const head = await client.getBlockNumber();
    const logs = await client.getLogs<TransferArgs>(token, transferEvent, 0n, head);
    expect(logs.map(locator)).toEqual(tokenReceipts.flatMap((mined) => receiptLogs(mined, token, transferEvent)));
    expect(logs.map((log) => [log.eventName, log.args])).toEqual([
      ["Transfer", { from: ZERO, to: governor.address, value: 1_000_000n * 10n ** 18n }],
      ["Transfer", { from: governor.address, to: keeper.address, value: 10n }],
      ["Transfer", { from: governor.address, to: keeper.address, value: 1n }],
      ["Transfer", { from: governor.address, to: keeper.address, value: 2n }],
      ["Transfer", { from: keeper.address, to: governor.address, value: 5n }],
    ]);
    // The other token's transfer and the approval are filtered out by address and by event.
    expect(logs.every((log) => log.args.value !== 4n)).toBe(true);
    const others = await client.getLogs<TransferArgs>(otherToken, transferEvent, 0n, head);
    expect(others.map((log) => log.args.value)).toEqual([1_000_000n * 10n ** 18n, 4n]);
  });

  it("treats both bounds as inclusive, so adjacent chunks return each log exactly once", async () => {
    const head = await client.getBlockNumber();
    const wide = await client.getLogs(token, transferEvent, 0n, head);
    for (const size of [1n, 2n, 3n]) {
      const chunked: ChainLog[] = [];
      for (let from = 0n; from <= head; from += size) {
        const to = from + size - 1n < head ? from + size - 1n : head;
        chunked.push(...(await client.getLogs(token, transferEvent, from, to)));
      }
      expect(chunked, `chunks of ${size}`).toEqual(wide);
    }
    expect((await client.getLogs(token, transferEvent, mintBlock, mintBlock)).map(locator)).toEqual(
      receiptLogs(tokenReceipts[0]!, token, transferEvent)
    );
    const shared = await client.getLogs<TransferArgs>(token, transferEvent, sharedBlock, sharedBlock);
    expect(shared.map((log) => [log.logIndex, log.args.value])).toEqual([
      [0, 1n],
      [2, 2n],
    ]);
    expect(await client.getLogs(token, transferEvent, approvalBlock, approvalBlock)).toEqual([]);
  });

  it("refuses a range past the head with a plain error", async () => {
    const head = await client.getBlockNumber();
    const error = await failure(() => client.getLogs(token, transferEvent, 0n, head + 100n));
    expectPlainError(error);
  });

  it("throws on a log that does not decode strictly as the event instead of dropping it", async () => {
    // Same signature and topic0, but with `value` indexed (ERC-721 style): TestERC20's logs have a topic fewer.
    const allIndexed = parseAbiItem(
      "event Transfer(address indexed from, address indexed to, uint256 indexed value)"
    ) as AbiEvent;
    const error = await failure(() => client.getLogs(token, allIndexed, mintBlock, mintBlock));
    expectPlainError(error);
    expect(error.message).toMatch(
      new RegExp(
        `^getLogs: the log at block ${mintBlock} index 0 \\(transaction ${tokenReceipts[0]!.transactionHash}\\) ` +
          "does not decode as Transfer: "
      )
    );
  });
});

describe("ViemChainClient.readContract at a block", () => {
  const balanceAt = (blockNumber?: bigint) =>
    client.readContract<bigint>({
      address: token,
      abi: testErc20Abi,
      functionName: "balanceOf",
      args: [keeper.address],
      ...(blockNumber === undefined ? {} : { blockNumber }),
    });

  it("reads the state at the given block, and at the latest one without it", async () => {
    expect(await balanceAt(mintBlock)).toBe(0n);
    expect(await balanceAt(firstTransferBlock)).toBe(10n);
    expect(await balanceAt(approvalBlock)).toBe(10n);
    expect(await balanceAt(sharedBlock)).toBe(13n);
    expect(await balanceAt()).toBe(8n);
  });

  it("fails with a plain error, no revert marker, before the contract existed and past the head", async () => {
    expect(mintBlock).toBe(4n);
    // Block 0 too: viem 2.24 drops a `blockNumber` of 0n and would read the latest balance instead.
    for (const blockNumber of [mintBlock - 1n, 0n]) {
      const error = await failure(() => balanceAt(blockNumber));
      expectPlainError(error);
      expect(error.message, `block ${blockNumber}`).toMatch(/returned no data \("0x"\)/);
    }
    expectPlainError(await failure(async () => balanceAt((await client.getBlockNumber()) + 100n)));
  });
});

describe("ViemChainClient.getLogs on the HomeGateway's DisputeReceived", () => {
  const message = {
    foreignArbitrable: getAddress("0x000000000000000000000000000000000000c0de"),
    foreignDisputeID: 7n,
    choices: 2n,
    extraData: "0x00000000000000000000000000000000000000000000000000000000000000010003" as Hex,
    externalDisputeID: 11n,
    templateId: 3n,
    templateUri: `https://ipfs.example.org/ipfs/Qm/template.json?key=${SECRET}`,
    oracleIDs: [0n, 1n, 2n],
    threshold: 2n,
  };
  const disputeHash: Hex = `0x${"ab".repeat(32)}`;
  const tuple = disputeReceived.inputs.find((input) => input.name === "_message")!;

  it("decodes the struct verbatim (templateUri unredacted), data its abi.encode, as the fake does", async () => {
    await anvil.rpc("anvil_setCode", [EMITTER, LOG2_EMITTER_RUNTIME]);
    const encoded = encodeAbiParameters([tuple], [message]);
    const calldata = `${toEventSelector(disputeReceived)}${disputeHash.slice(2)}${encoded.slice(2)}` as Hex;
    const mined = await receipt(await send(governor, EMITTER, calldata));

    const logs = await client.getLogs<{ _disputeHash: Hex; _message: typeof message }>(
      EMITTER,
      disputeReceived,
      mined.blockNumber,
      mined.blockNumber
    );
    expect(logs.map(locator)).toEqual(receiptLogs(mined, EMITTER, disputeReceived));
    expect(logs).toHaveLength(1);
    expect(logs[0]!.args).toEqual({ _disputeHash: disputeHash, _message: message });
    expect(logs[0]!.args._message.templateUri).toContain(
      `https://ipfs.example.org/ipfs/Qm/template.json?key=${SECRET}`
    );
    expect(logs[0]!.data).toBe(encoded);

    // The fake encodes and decodes the same log as the node and the real client.
    const fake = new FakeChainClient(CHAIN_ID);
    fake.blockNumber = mined.blockNumber;
    fake.emitLog(EMITTER, disputeReceived, { _disputeHash: disputeHash, _message: message });
    const [fakeLog] = await fake.getLogs(EMITTER, disputeReceived, mined.blockNumber, mined.blockNumber);
    expect({ args: fakeLog!.args, data: fakeLog!.data, topics: fakeLog!.topics }).toEqual({
      args: logs[0]!.args,
      data: logs[0]!.data,
      topics: logs[0]!.topics,
    });
  });
});
