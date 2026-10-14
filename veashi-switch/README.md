# Veashi switch UI

`@kleros/veashi-switch` is a Vite + React + wagmi/viem app that drives the `GatewayLightbulb` test arbitrable across the
Veashi gateways: it quotes a request, sends it paid in ETH or USDC, follows the dispute and ruling legs through Hashi
and shows the bulb switching. It has two modes. The mode is a **build-time constant** (`import.meta.env.MODE`), never
chosen by which file happens to exist:

| Build                              | Config file it loads | Wallets                     | Chains                               |
| ---------------------------------- | -------------------- | --------------------------- | ------------------------------------ |
| `vite build` (default, **devnet**) | `/devnet.json`       | browser wallet, test wallet | two local anvil chains               |
| `vite build --mode mainnet`        | `/mainnet.json`      | browser wallet only         | Base (8453) and Arbitrum One (42161) |

A bundle never falls back to the other mode's file, and the build removes the other mode's file from its output.
The app never deploys anything and never holds a key. **Mainnet mode spends real funds**: every transaction is signed
in your own browser wallet.

## Devnet (local, nothing leaves the machine)

```bash
yarn workspace @kleros/veashi-switch devnet          # two anvils, deploy, relayer, writes public/devnet.json
yarn workspace @kleros/veashi-switch dev             # http://127.0.0.1:5173
yarn workspace @kleros/veashi-switch devnet:smoke    # the whole flow through the data module (starts and stops its own devnet)
bash veashi-switch/scripts/devnet.sh stop            # stops the processes the devnet started
```

## Mainnet test (Base foreign, Arbitrum One home)

The operator deploys the Veashi gateways with the repository's deploy scripts first; that writes
`contracts/deployments/base/{VeashiForeignGateway,VeashiGatewayLightbulb}.json` and
`contracts/deployments/arbitrum/{VeashiHomeGateway,VeashiKlerosCoreRuler}.json`. Then, from the repository root:

1. **Generate `mainnet.json`** from that deploy output (reads files only, no network, no key):

   ```bash
   yarn workspace @kleros/veashi-switch mainnet:config
   # writes veashi-switch/public/mainnet.json (gitignored)
   ```

   It takes the four addresses and each deployment's `receipt.blockNumber`, the SDK's Yaho and Yaru for Base and
   Arbitrum One, the Base USDC and the two public RPCs. Options: `--deployments <dir>` (default
   `../contracts/deployments`, or `VEASHI_DEPLOYMENTS_DIR`) and `--out <file>` (default `public/mainnet.json`, or
   `VEASHI_MAINNET_OUT`). A missing deployment JSON is refused, naming the file.

2. **Build the mainnet UI** into `dist-mainnet/` (never into `dist/`, which the devnet critique server serves):

   ```bash
   yarn workspace @kleros/veashi-switch build:mainnet
   ```

   Generate `mainnet.json` before building: the build copies it into the bundle. Regenerating it later means
   rebuilding, or copying the new file over `dist-mainnet/mainnet.json`.

3. **Serve it locally** and open <http://127.0.0.1:4173> with a browser wallet (MetaMask, Rabby, ...):

   ```bash
   yarn workspace @kleros/veashi-switch preview:mainnet
   ```

What the mainnet mode does:

- The configuration is checked at startup: the app shows an error naming `mainnet.json` and the field instead of the
  request page when an address or deploy block is missing, a chain id is wrong, an RPC URL is off the allowlist
  (`https://mainnet.base.org` for Base, `https://arb1.arbitrum.io/rpc` for Arbitrum One, each tied to its chain) or
  `testWallet` is true. There is no test wallet and no mock connector in this mode.
- **Base logs.** Since Base lowered the limits of its free endpoint (2026-10-08), `mainnet.base.org` answers every
  `eth_getLogs` with HTTP 429 "request limit reached". The Base log queries alone therefore go to Tenderly's public
  gateway, `https://base.gateway.tenderly.co` (hard-coded as `MAINNET_BASE_LOGS` in `src/data/env.ts`, not in
  `mainnet.json`), which serves logs from any block in ranges of at most 1,000 blocks. Every other Base read (calls,
  receipts, blocks, the quote) stays on `mainnet.base.org`. publicnode was not usable: it refuses receipts and logs
  older than about 10,000 blocks without a token.
- **Payment.** ETH, or USDC: the app approves the Lightbulb for exactly the quoted cost (never more, never unbounded),
  then calls `requestSwitchWithToken`, which pulls exactly the cost. If the cost rises after the approval (the keeper
  moved the rate), send turns off and a new exact approval is offered. Send also stays off while a quote is stale.
- **Ruling.** The court is the mock `KlerosCoreRuler`. The Track page offers "Decide On/Off" only to the connected
  account that equals `KlerosCoreRuler.rulers(HomeGateway)` (nothing is offered while that lookup is unknown or failed),
  switches the wallet to Arbitrum One when you click, and calls `executeRuling(homeDisputeId, ruling, false, false)`.
  Everyone else sees the waiting-for-the-ruling state with no controls.
- **Delivery.** The app runs no relayer. The external Hashi executor delivers messages once enough oracles stored their
  hashes; Track says when a leg's hashes are stored but not executed yet.
- **Oracles** are named by id: 0 CCIP, 1 LayerZero, 2 Axelar (the deployed reporters have no `name()`).
- Transaction hashes link to Basescan and Arbiscan. The app polls no faster than every 4 s and never retries a failed
  read on its own (viem's automatic retries are off): the next poll or a Retry button is the retry.

### Public RPC throttling (HTTP 429)

The public RPCs throttle `eth_getLogs` and bursts of calls. **HTTP 429 from them is a known limit of this test**, not an
application bug: the Track page may stall, show "could not read this request" or errors while the RPC cools down, and a
retry a little later works. Using a private RPC (Alchemy, Infura, ...) requires changing the parser's allowlist in code
(`MAINNET_CHAINS` in `src/data/env.ts`): this app neither widens the allowlist nor takes credentials.

How the app keeps the load down: every log query starts at the deployment block of its chain (never block 0), walks
ranges of at most 10,000 blocks (1,000 on Base's log RPC) and is incremental: a query caches its matches and the last
block scanned, and a later call asks only for the blocks added since. The cache lives **in memory only**, so a reload
scans again from the deployment block. That costs one `eth_getLogs` per range per log query:

| Chain        | Blocks per day | `eth_getLogs` per log query, per day since the deployment |
| ------------ | -------------- | --------------------------------------------------------- |
| Arbitrum One | about 345,600  | about 35                                                  |
| Base         | about 43,200   | about 44 (1,000-block ranges on Tenderly)                 |

A Track page opened _d_ days after the deployment therefore sends about 35·_d_ calls per Arbitrum log query (and about
44·_d_ per Base one, about 0.45 s each) on first load, and again on every reload, for each of the several queries a
request needs. A few days into the test this reaches the public RPCs' limits. **Keep one Track tab open instead of
reloading it** (the page keeps polling and only requests new blocks), and wait a minute after a 429 before retrying.

## Tests and checks

```bash
yarn workspace @kleros/veashi-switch check-types
yarn workspace @kleros/veashi-switch test            # vitest, includes the mainnet configuration script's test
yarn workspace @kleros/veashi-switch build
yarn workspace @kleros/veashi-switch devnet:smoke    # needs Foundry (anvil, forge) in PATH
yarn workspace @kleros/veashi-switch playwright test # devnet project and mainnet project, one run
```

No check reaches a public RPC or API: unit tests inject the transport, and the mainnet Playwright project serves
`/mainnet.json` from `e2e/fixtures/`, answers the three RPC hosts with hand-built JSON-RPC responses (built from the
ABIs and the recorded deploy fixture in `scripts/fixtures/deployments/`; `mainnet.base.org` refuses `eth_getLogs` with
HTTP 429, as it does live) and fails if any request leaves the page.
