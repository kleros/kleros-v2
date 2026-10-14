// The mainnet-mode build (its own Playwright project, served from dist-mainnet): Base to Arbitrum One with real chain
// names, no local-demo wording anywhere, the browser wallet as the only wallet, and no request leaving the page.
import { expect, test, type Page } from "@playwright/test";
import { encodeFunctionData, type Address, type Hex } from "viem";
import { rulerAbi } from "../src/data/abi";
import { addRequest, costFor } from "../src/data/fakeMainnet";
import { attachScreenshot, goToStep, oraclesSection, paySection, quoteReady, routeSection } from "./helpers";
import { expectMainnetText, expectNoLocalWords, expectNothingLeft, fixtureJson, serveMainnet } from "./mainnetHelpers";

test("[scenario:mainnet-shell] the route reads Base to Arbitrum One, no local-demo words, only the browser wallet", async ({
  page,
}, testInfo) => {
  const m = await serveMainnet(page, fixtureJson("mainnet.json"));
  await page.goto("/");
  await expect(page.getByTestId("route")).toHaveText("Base → Arbitrum One");
  await expect(page).toHaveTitle("Kleros · Gateway Lightbulb");
  expect(await page.locator('meta[name="description"]').getAttribute("content")).toMatch(/Base and Arbitrum One/);

  // Step 1: the route cards with real chain names, the real-funds badge, and the browser wallet as the one wallet action.
  await expect(page.getByTestId("step-count")).toHaveText("Step 1 of 3");
  await expect(page.getByTestId("chain-from")).toHaveText("Request from: Base");
  await expect(page.getByTestId("chain-to")).toHaveText("Court on: Arbitrum One");
  await expect(page.getByTestId("real-funds-badge")).toContainText("Real funds");
  await expect(page.getByTestId("local-badge")).toHaveCount(0);
  const route = routeSection(page);
  await expect(route.getByRole("button", { name: "Connect wallet" })).toBeVisible();
  await expect(route.getByRole("button", { name: /test wallet/i })).toHaveCount(0);
  const walletButtons = await route.locator('[data-testid="wallet"] button').allTextContents();
  expect(walletButtons.map((t) => t.trim())).toEqual(["Connect wallet"]);
  await expectMainnetText(page, "Request step 1");

  // Step 2 and 3, reached with Continue and no wallet: the oracles by their static names, the quote from the RPC.
  await goToStep(page, 2);
  await expect(oraclesSection(page)).toBeVisible();
  for (const name of ["CCIP", "LayerZero", "Axelar"]) await expect(oraclesSection(page)).toContainText(name);
  await expectMainnetText(page, "Request step 2");
  await goToStep(page, 3);
  await quoteReady(page);
  await expect(page.getByTestId("cost-total")).toHaveText(/0\.00057039 ETH/);
  await expect(paySection(page)).toContainText("paid in ETH");
  await expectMainnetText(page, "Request step 3");

  // The help dialog, with the mainnet words.
  await page.getByRole("button", { name: "How it works" }).click();
  const dialog = page.getByRole("dialog", { name: "How a switch request works" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId("help-stages").locator("li")).toHaveCount(4);
  await expect(dialog).toContainText("Hashi executor");
  await expect(dialog).toContainText("real funds");
  await expectMainnetText(page, "the How it works dialog");
  await attachScreenshot(page, testInfo, "mainnet-shell");
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();

  // Track: the plain not-found state reads the chains with bounded log ranges, and says nothing local either.
  await page.goto("/track/1");
  await expect(page.getByTestId("route")).toHaveText("Base → Arbitrum One");
  await expect(page.getByText("There is no request with this ID on Base.")).toBeVisible();
  await expectMainnetText(page, "Track");

  expect(m.rpc.foreign.length).toBeGreaterThan(0);
  // Base's logs come from its log RPC only: mainnet.base.org refuses eth_getLogs
  expect(m.rpc.baseLogs).toContain("eth_getLogs");
  expect(m.rpc.foreign).not.toContain("eth_getLogs");
  expectNothingLeft(m, "mainnet-shell");
});

test("[scenario:mainnet-no-wallet] with no injected wallet: a plain connect state, the cost is quoted, send is disabled with the reason", async ({
  page,
}, testInfo) => {
  const m = await serveMainnet(page, fixtureJson("mainnet.json"));
  await page.addInitScript(() => {
    delete (window as unknown as { ethereum?: unknown }).ethereum;
  });
  await page.goto("/");
  expect(await page.evaluate(() => "ethereum" in window)).toBe(false);
  const state = page.getByTestId("wallet-state");
  await expect(state).toHaveText("Connect a wallet to send. The route and fees are visible without one.");
  await expect(page.getByTestId("account-control")).toHaveText("Not connected");

  await routeSection(page).getByRole("button", { name: "Connect wallet" }).click();
  await expect(routeSection(page).getByRole("alert")).toHaveText(
    "No browser wallet found. Install a browser wallet to connect."
  );
  await expectMainnetText(page, "no wallet, step 1");

  await goToStep(page, 3);
  await quoteReady(page);
  await expect(page.getByTestId("cost-total")).toHaveText(/0\.00057039 ETH/);
  await expect(page.getByTestId("send")).toBeDisabled();
  await expect(page.getByTestId("pay-gate")).toHaveText(
    "Connect a wallet to send. The route and fees are visible without one."
  );
  await expectMainnetText(page, "no wallet, step 3");
  await attachScreenshot(page, testInfo, "mainnet-no-wallet");

  // The cost came from the recorded RPC fixtures: the gateway on Base answered the quote's reads.
  expect(m.rpc.foreign).toContain("eth_call");
  expectNothingLeft(m, "mainnet-no-wallet");
});

test("[scenario:mainnet-config-error] an unusable mainnet.json shows a plain error naming the file and field, and makes no RPC request", async ({
  page,
}, testInfo) => {
  const cases: [string, unknown | null, RegExp][] = [
    [
      "a non-allowlisted RPC URL",
      fixtureJson("mainnet.invalid-rpc.json"),
      /mainnet\.json is not usable: "foreign\.rpcUrl" \(https:\/\/rpc\.ankr\.com\/base\) is not on the allowlist/,
    ],
    [
      "a missing deployment address",
      fixtureJson("mainnet.missing-address.json"),
      /mainnet\.json is not usable: "addresses\.home\.KlerosCoreRuler" is missing/,
    ],
    ["a missing file", null, /mainnet\.json is missing/],
  ];
  for (const [label, config, message] of cases) {
    const m = await serveMainnet(page, config);
    await page.goto("/");
    const error = page.getByTestId("setup-error");
    await expect(error, label).toBeVisible();
    await expect(page.getByTestId("setup-error-reason"), label).toHaveText(message);
    await expect(page.getByRole("heading", { level: 1 }), label).toHaveText("Mainnet configuration unavailable");
    // instead of the request page: no steps, no wallet, no quote
    await expect(page.getByTestId("step-count")).toHaveCount(0);
    await expect(page.getByTestId("continue")).toHaveCount(0);
    await expectNoLocalWords(page, `config error: ${label}`);
    expect(m.rpc.foreign.length + m.rpc.home.length, `${label}: no RPC request`).toBe(0);
    expect(m.external, `${label}: no request left this machine`).toEqual([]);
    expectNothingLeft(m, label);
    await page.unrouteAll({ behavior: "ignoreErrors" });
  }
  await attachScreenshot(page, testInfo, "mainnet-config-error");
});

// Not policy scenarios: the ruling panel of the Track page against an injected wallet that lives in the page (a stub
// provider: it records the transactions it is asked to send and sends nothing anywhere).
const RULER = "0x9d3f6a1e2B7c4850D1e6F93A7B2c04E58f1a6d3B" as Address;
const SOMEONE = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266" as Address;
const SENT_HASH = `0x${"ab".repeat(32)}` as Hex;

async function injectWallet(page: Page, account: Address) {
  await page.addInitScript((address) => {
    let chain = "0x2105"; // Base
    const listeners: Record<string, ((...args: unknown[]) => void)[]> = {};
    const sent: unknown[] = [];
    (window as unknown as { __sent: unknown[] }).__sent = sent;
    (window as unknown as { ethereum: unknown }).ethereum = {
      isMetaMask: true,
      request: async ({ method, params }: { method: string; params?: unknown[] }) => {
        switch (method) {
          case "eth_requestAccounts":
          case "eth_accounts":
            return [address];
          case "eth_chainId":
            return chain;
          case "wallet_switchEthereumChain":
            chain = (params![0] as { chainId: string }).chainId;
            for (const f of listeners.chainChanged ?? []) f(chain);
            return null;
          case "eth_sendTransaction":
            sent.push({ ...(params![0] as object), chain });
            return `0x${"ab".repeat(32)}`;
          default:
            throw Object.assign(new Error(`${method} is not supported by the test wallet stub`), { code: 4200 });
        }
      },
      on: (event: string, f: (...args: unknown[]) => void) => void (listeners[event] ??= []).push(f),
      removeListener: (event: string, f: (...args: unknown[]) => void) => {
        listeners[event] = (listeners[event] ?? []).filter((x) => x !== f);
      },
    };
  }, account);
}

/** A request at the court (dispute leg executed, HomeGateway received it as #17), not ruled yet. */
async function requestAtCourt(m: Awaited<ReturnType<typeof serveMainnet>>) {
  const { world } = m;
  world.ruler.value = RULER;
  addRequest(world, {
    disputeId: 5n,
    owner: SOMEONE,
    oracleIds: [0, 1, 2],
    threshold: 2,
    requestTx: `0x${"a1".repeat(32)}`,
    requestBlock: world.foreign.head - 500n,
    messageId: 99n,
    disputeHash: `0x${"d1".repeat(32)}`,
    reported: [0, 1],
    feesForJurors: 390_000_000_000n,
    feesForBridging: costFor([0n, 1n, 2n]) - 390_000_000_000n,
    received: { homeDisputeId: 17n, executedTx: `0x${"e1".repeat(32)}` },
  });
  world.home.addReceipt(SENT_HASH, {
    blockNumber: world.home.head,
    logs: [],
    from: RULER,
    to: world.env.addresses.home.KlerosCoreRuler,
  });
}

async function openTrack(page: Page, id: string) {
  await page.getByRole("link", { name: "Track", exact: true }).click();
  await page.getByLabel("Request ID").fill(id);
  await page.getByRole("button", { name: "Open", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/track/${id}$`));
  await expect(page.getByTestId("track-title")).toContainText(`Request #${id}`);
}

test("mainnet ruling: the ruler is offered the panel, the wallet goes to Arbitrum One and executeRuling is sent with exact arguments", async ({
  page,
}) => {
  const m = await serveMainnet(page, fixtureJson("mainnet.json"));
  await requestAtCourt(m);
  await injectWallet(page, RULER);
  await page.goto("/");
  await routeSection(page).getByRole("button", { name: "Connect wallet" }).click();
  await expect(page.getByTestId("wallet-state")).toHaveText("Wallet on Base");
  await openTrack(page, "5");

  const now = page.getByTestId("now");
  await expect(now).toContainText("Your turn: give the court's ruling");
  const panel = page.getByTestId("ruling-panel");
  await expect(panel).toContainText("Court ruler");
  await expect(panel).toContainText("switches your wallet to Arbitrum One");
  await expect(page.getByTestId("local-demo-label")).toHaveCount(0);
  await expectMainnetText(page, "Track at the court, as the ruler");
  expect(await page.evaluate(() => (window as unknown as { __sent: unknown[] }).__sent)).toEqual([]); // nothing sent yet

  await page.getByRole("button", { name: "Decide On" }).click();
  await expect(now).toContainText("Decision submitted. Waiting for return delivery…");
  const sent = (await page.evaluate(
    () => (window as unknown as { __sent: Record<string, string>[] }).__sent
  )) as Record<string, string>[];
  expect(sent).toHaveLength(1);
  expect(sent[0].chain).toBe("0xa4b1"); // Arbitrum One: the wallet was switched from Base first
  expect(sent[0].to.toLowerCase()).toBe(m.world.env.addresses.home.KlerosCoreRuler.toLowerCase());
  expect(sent[0].from.toLowerCase()).toBe(RULER.toLowerCase());
  expect(sent[0].data).toBe(
    encodeFunctionData({ abi: rulerAbi, functionName: "executeRuling", args: [17n, 1n, false, false] })
  );
  expectNothingLeft(m, "mainnet ruling");
});

test("mainnet ruling: another account and a disconnected visitor see the waiting state with no controls", async ({
  page,
}) => {
  const m = await serveMainnet(page, fixtureJson("mainnet.json"));
  await requestAtCourt(m);
  await injectWallet(page, SOMEONE);
  // not connected yet
  await page.goto("/track/5");
  const now = page.getByTestId("now");
  await expect(now).toContainText("Your request is in court");
  await expect(page.getByRole("button", { name: /Decide (On|Off)/ })).toHaveCount(0);
  // connected as an account that is not the ruler
  await page.goto("/");
  await routeSection(page).getByRole("button", { name: "Connect wallet" }).click();
  await expect(page.getByTestId("wallet-state")).toHaveText("Wallet on Base");
  await openTrack(page, "5");
  await expect(now).toContainText("Your request is in court");
  await expect(now).toContainText("The court's ruler decides");
  await expect(page.getByTestId("ruling-panel")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Decide (On|Off)/ })).toHaveCount(0);
  await expectMainnetText(page, "Track at the court, as another account");
  expect(await page.evaluate(() => (window as unknown as { __sent: unknown[] }).__sent)).toEqual([]);
  // the ruler was read from the court's chain
  expect(m.rpc.home).toContain("eth_call");
  expectNothingLeft(m, "mainnet ruling, not the ruler");
});
