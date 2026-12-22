# Gateway balancer bot: operator runbook

How to take the bot from a checkout to a running instance, what must be true before it is allowed to move funds, and
what to do when it asks for you. The README documents the design and every configuration field; the lane READMEs
(`src/refill`, `src/lifi`, `src/reporter`, `src/rates`, `src/dispute`) document their sections and notifications.
This file is the checklist.

The bot has never run against a live chain. Its first deployment is the mainnet launch on the Veashi gateways (Base
foreign, Arbitrum home): section 10, "Mainnet launch", takes it from the gateway deploy to the first ruling. Sections
1 to 9 apply there too.

## 1. What the bot needs from outside

Nothing in this list is the bot's own code. Until each item exists, the bot can start, read and report, but not move
funds.

| Item                                                                                                                                                                                                                                                                                                                                                                                         | Owner                       | Where it goes                                        |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- | ---------------------------------------------------- |
| The two-step HomeGateway (`version()` `0.9.3`; a `0.9.0` one is still accepted) and ForeignGateway (`0.9.0`) deployed on each chain, with the bot's EOA as the ForeignGateway's `keeper`: `availableFees(token)`, `withdrawFees(token, jurorFeeAmount, bridgingFeeAmount)`, the HomeGateway's `receive()` and the dispute calls (ABIs in `src/contracts/abi.ts`, exported from `contracts/`) | contracts team              | `topology.pairs[].homeGateway` / `foreignGateway`    |
| A Hashi executor (`Yaru.executeMessages`) for both directions of every pair: the bot never executes a Hashi message, so nothing is delivered without it                                                                                                                                                                                                                                      | you (the vea `relayer-cli`) | outside the bot (10.7)                               |
| Each pair's reporter addresses and how a reporter is funded (`nativeTransfer` today)                                                                                                                                                                                                                                                                                                         | contracts team              | `topology.routes[]`                                  |
| The chains: ids, confirmations, explorer URLs, native symbol and decimals (Arc's USDC is 18 decimals natively, 6 in LI.FI)                                                                                                                                                                                                                                                                   | you                         | `topology.chains[]`, `lifi.nativeTokens`             |
| One RPC URL per chain, one EOA key, the Slack webhook                                                                                                                                                                                                                                                                                                                                        | you                         | the environment (`.env.example`)                     |
| A gas float of the native token on every chain for that EOA (section 5)                                                                                                                                                                                                                                                                                                                      | you                         | the EOA's balance                                    |
| Executable LI.FI quotes for every route class, and the tools, targets, spenders and fee wallet you approve                                                                                                                                                                                                                                                                                   | you + LI.FI                 | `lifi.allowed*`, `lifi.feeRecipients`, `lifi.limits` |
| Verified price feeds (Chainlink addresses and heartbeats, CoinGecko key) and the disagreement thresholds                                                                                                                                                                                                                                                                                     | you                         | `rates.providers[]`, `rates.maxSpreadBps`            |
| The economics: reference case cost, reporter cost per message, low-water and target levels, economic minimums                                                                                                                                                                                                                                                                                | you                         | `refill.*`, `reporter.*`                             |

LI.FI quotes and bridges mainnet routes. If the testnet chains you pick have no LI.FI coverage (check with `lifi-probe`
against a testnet configuration), the testnet run exercises the contract side only: refill claims, deposits, reporter
funding and rate updates. The transfer legs then need a small-budget mainnet run before an
unattended mainnet start.

## 2. Install and check

From the repository root:

```sh
yarn install
yarn workspace @kleros/gateway-balancer-bot check-types
yarn workspace @kleros/gateway-balancer-bot check-style
PATH=$HOME/.foundry/bin:$PATH yarn workspace @kleros/gateway-balancer-bot test   # needs anvil on PATH
```

Node 22.13 or newer (`node:sqlite`). Every test uses fakes or a local anvil; none reaches a network.

## 3. Configuration

One JSON file, `config/config.json` by default (`GATEWAY_BALANCER_CONFIG` names another). Build it from the examples;
they are not one file on purpose, because the lane examples record mainnet observations (LI.FI's Arc chain id 5042,
mainnet feed addresses) that do not belong in a testnet topology.

1. Copy `config/example.json`. Replace every zero address and placeholder chain id; `example.json` keeps the Arc
   testnet id until the mainnet id is verified.
2. `platform`: start from `{}` (every default is spelled out in `config/platform.example.json`). Set
   `gas.minimumReserveWei` per chain (section 5) and, when the native token is not ETH, `gas.defaultMinimumReserveWei`.
   Enable Slack under `notifications.providers.slack`. Leave `health.host` on loopback unless the port is published
   behind your own proxy (`health.allowNonLoopback`).
3. `refill`: copy `src/refill/example-config.json`. A pair without `referenceCaseCostEth` never refills: its loop only
   records observations. That is the intended first state.
4. `lifi`: copy `src/lifi/example-config.json`, then edit it for your chains. With `"lifi": {}` every quote is rejected
   (nothing is approved by default). `feeRecipients` ships empty and must stay empty until LI.FI confirms its fee
   wallet per chain (see section 4). `limits` must name every source asset. (The generated mainnet configuration of
   section 10 ships reviewed allowlists instead, each entry justified by a recorded quote: 10.4.)
5. `reporter`: copy `src/reporter/example-config.json` (its `reporter` object is the section). Every route needs a
   `costPerMessage`; a route without one is suspended with a critical notification.
6. `rates`: copy `src/rates/example-config.json`. Verify each Chainlink feed address and heartbeat on data.chain.link
   for your chains and set `freshnessSeconds` to the heartbeat plus a margin.
7. `refund`: `{ "holdDays": 30 }` (`config/example.json`; the default). An owed refund is held back from the refill's
   sweep for that many whole days after the bot first saw it owed, then released to it (`src/refill/README.md`).
8. `dispute`: copy `src/dispute/example-config.json` (every default, pairs disabled). A pair on the two-step gateways
   (`version()`: ForeignGateway `0.9.0`, HomeGateway `0.9.3` or `0.9.0`) needs its lane: without it the bot neither
   creates nor executes the pair's disputes, and the refill sweeps nothing for the pair once its first dispute exists
   (the lane's probe is the refund reserve's index).
   Enable it with `"<pair>": { "enabled": true, "homeStartBlock": <block> }`; the other fields keep their defaults.
   `homeStartBlock` is the HomeGateway proxy's deployment block on the home chain (`receipt.blockNumber` of its
   hardhat-deploy record, or the explorer). Never pick a later block: the `DisputeReceived` logs before it are lost
   and the bot never creates those disputes (`no-message`). An earlier block only costs scan time (`logChunkBlocks`
   per `getLogs` call). It is read until the first scan records the `home-log` cursor in the journal, which replaces
   it: changing it later does nothing. In a hand-written file, leave a pair on the one-step `0.8.0` gateways disabled:
   enabled, its lane stays off with an unsupported-version critical. The generated mainnet file always enables it
   (10.12): on the one-step pair that critical is expected and needs no action (section 8).

The load refuses an invalid file and names the JSON path. Run it without secrets to check the file:

```sh
GATEWAY_BALANCER_CONFIG=config/config.json yarn workspace @kleros/gateway-balancer-bot status
```

`status` needs no key or RPC variable; a missing journal prints an empty status.

## 4. Launch gates

The launch gates, in the order they can be closed. Every gate is operator work; none is closed by a test.

| #   | Gate                                                                                 | How to check                                                                                                                                                                                                                                                                        |
| --- | ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Final gateway and reporter addresses and ABIs                                        | Compare `src/contracts/abi.ts` (generated by `yarn workspace @kleros/gateway-balancer-bot export-contracts` from the contract artifacts) with the deployed gateways: the ForeignGateway answers `version()` `0.9.0` and the HomeGateway `0.9.3`, same selectors and argument order. |
| 2   | Reporter funding method and native-token representation per chain, Arc in particular | One manual native transfer to each reporter and to the HomeGateway's `receive()`; `refill.depositMethod` accepts only `nativeTransfer`.                                                                                                                                             |
| 3   | Executable LI.FI quotes for every route class                                        | `BALANCER_ADDRESS=0x… yarn workspace @kleros/gateway-balancer-bot lifi-probe` exits 0 with every class `APPROVED`; it reads no key and never signs.                                                                                                                                 |
| 4   | Approved bridges, spenders, contracts, fee wallet                                    | Every address the probe prints (tools, targets, spenders, swap contracts, LayerSwap depositories, fee recipient) is verified with LI.FI and added to the allowlists.                                                                                                                |
| 5   | Price feeds and thresholds                                                           | `status` shows a `price:*` observation per symbol from `rates.minSources` providers within `rates.maxSpreadBps`.                                                                                                                                                                    |
| 6   | Reporter cost per message, trigger and target                                        | Set from a measured message; `status` shows `reporter:*` balances against the thresholds.                                                                                                                                                                                           |
| 7   | Reference case cost and economic minimums                                            | `refill.referenceCaseCostEth` set per pair; `status` shows `capacity:*` per pair.                                                                                                                                                                                                   |
| 8   | Fee caps, per-transfer and daily limits, slippage baseline                           | `lifi.limits`, `lifi.maxFeeBps`, `lifi.maxQuotedFeeBps`, `lifi.maxLossBps` reviewed against the probe's quotes.                                                                                                                                                                     |
| 9   | Polling cadence, retry limits, confirmations, escalation                             | `platform.schedule`, `platform.executor`, `topology.chains[].confirmations`, `lifi.*Ticks`/`*Seconds` reviewed; Slack receives a test notification.                                                                                                                                 |
| 10  | Operator gas float and minimum reserve                                               | Section 5 done on every chain; `status` shows `gas:<chainId>` with `low: false`.                                                                                                                                                                                                    |
| 11  | The mainnet test budget and first transfers approved                                 | Explicit written approval; the first transfers are watched live (section 7).                                                                                                                                                                                                        |

Two more items, closed by the first real run:

- The real delivery path: a bridge delivery is credited up to the quote's estimate and the
  balance delta is a warning, never a gate. Watch the first deliveries against the ledger.
- Fee recipients: the recorded quotes paid `0xC06e…264B`; that is an observation. Confirm the
  wallet with LI.FI before adding it.

## 5. The gas float

The EOA pays gas from its own native balance on every chain. The bot never tops up gas from fee funds and never
counts a top-up as fee funds: every amount the EOA holds for the gateways is a ledger holding, and the executor refuses
a transaction when `balance - holdings - in-flight value` cannot pay it (`gas-reserve:` critical).

Per chain, before start:

1. Fund the EOA with the native token: at least `gas.minimumReserveWei` plus a few transactions' gas at peak fees. On
   an OP-stack chain (Base) the reserve also covers the L1 data fee, which the executor reads from the GasPriceOracle.
2. Set `gas.minimumReserveWei[<chainId>]` so that a `gas-low` warning arrives well before a refusal.
3. After start, `status` shows `gas:<chainId>`: balance, ledger-held, in-flight, reserve, minimum, `low`.

Accepted v1 risk (README, "gas float"): money that has arrived on a chain but is not yet credited looks like operator
gas for a bounded window. Treat a `gas-low` warning as a request to top up, never as permission to spend fee funds.

## 6. Running it

### Docker (recommended)

From `bots/gateway-balancer`:

```sh
cp .env.example .env && chmod 600 .env             # fill in BALANCER_PRIVATE_KEY, the RPC URLs, SLACK_WEBHOOK_URL
docker compose build
docker compose run --rm gateway-balancer reconcile  # ownership, recovery, reconciliation, then exit
docker compose up -d
docker compose logs -f gateway-balancer
docker compose run --rm gateway-balancer status
```

The journal is the named volume `journal`; the configuration is bind-mounted read-only. The image runs the bot as the
`node` user with `tsx src/main.ts`, the same command as `yarn start`. `stop_grace_period` is 75 s, above
`schedule.stopTimeoutMs`; raise both together if you raise `executor.waitMs`.

### Without Docker

```sh
set -a; . ./.env; set +a
yarn workspace @kleros/gateway-balancer-bot reconcile
yarn workspace @kleros/gateway-balancer-bot start
```

Run it under a supervisor that sends `SIGTERM` and waits at least `schedule.stopTimeoutMs` before `SIGKILL`.

### One instance

The journal's `owner` row refuses a second `start` while the first heartbeats, and is taken over once the heartbeat is
older than `ownership.staleAfterMs`. Never run two instances against one journal on purpose; never copy a journal to
a second host and start there.

## 7. First transfers (watched)

Start with every lane disabled from moving funds (no `referenceCaseCostEth`, `lifi.limits` tiny, reporter targets at
their current balances) and raise one knob at a time:

1. `reconcile`, then `start`. `status` is `ok`, every chain's `gas:*` is `low: false`, prices and rates are observed.
2. Rates first: the rates loop writes the ForeignGateway currency rate. Watch one update confirm; it is the smallest
   transaction.
3. Reporter next, on a same-unit route (Base ETH for a Base reporter): claim, withdraw, fund. Watch the ledger
   (`holdings` in `status`) return to zero for the route.
4. One cross-asset or cross-chain transfer with `lifi.limits` at the test budget. Follow the operation in `status`
   through `quote`, `approve`, `send`, `bridging`, `unwrap`, `completed`; compare the `transfer-delta` observation
   with the explorer.
5. Refill last: set `referenceCaseCostEth` for one pair and watch a withdrawal, a bridge and a deposit.

Each step raises its own notifications; if any operation reaches `attention`, stop raising knobs and resolve it
(section 8) before continuing.

## 8. When the bot asks for you

Each notification names its action; the README ("Operator actions") and the lane READMEs have the detail. The ones
that stop the bot's own progress:

| Notification                                                                       | What it means                                                                             | What to do                                                                                                                                                                              |
| ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Out of operator gas on <chain>` (critical)                                        | The executor refused to sign; nothing was sent.                                           | Send native token to the EOA. The loop retries on its next tick.                                                                                                                        |
| `Transaction stuck on <chain> at nonce <n>`                                        | Unconfirmed past `executor.stuckAfterMs`; later submits on that chain wait.               | README, "Stuck transaction procedure": wait out the fee spike or cancel at that nonce with a 0-value self-transfer from the EOA.                                                        |
| `Operation <id> needs attention` (critical)                                        | A transaction is `unknown` or `replaced`, or a transfer step could not finish.            | Check the hashes on the explorer, then close the operation with the corrections that match the chain (below). The bot never retries it by itself.                                       |
| `LI.FI continuation swap abandoned: intermediate token left in the EOA` (critical) | A bridged intermediate token sits on the destination chain and the bot could not swap it. | Swap it by hand from the EOA, then close the transfer as `completed` with `--debit` of the token and `--credit` of what the swap gave (below). Resuming the operation does not swap it. |
| `Ledger holds more <asset> than the EOA on <chain>` (critical)                     | Funds left the EOA without the ledger (a hand transaction, a hand swap).                  | Find the transaction; debit the scope that lost them with `close-operation` or `correct-ledger` (below). Native: the chain is blocked until fixed.                                      |
| `<asset> in the EOA that no scope holds on <chain>` (warning)                      | Tokens arrived that no scope holds, with no operation open.                               | Credit them to the operation they belong to with `correct-ledger`, or move them out by hand.                                                                                            |
| `Balancer instance lost journal ownership`                                         | Another instance took the journal.                                                        | Stop the extra instance; start one.                                                                                                                                                     |
| `Low gas reserve on <chain>` (warning)                                             | Below `gas.minimumReserveWei`.                                                            | Top up before it becomes a refusal.                                                                                                                                                     |
| `Loop <id> keeps failing` (critical, repeated while it lasts)                      | Every tick failed or threw for `schedule.failingAfterMs`: the loop does none of its work. | Read its `loop tick failed` log lines: most often the chain's RPC (URL, key, rate limit, node), else a journal that refuses writes. `Loop <id> recovered` (info) ends it.               |
| `Chain head of <chain> stopped at block <n>` (critical)                            | No higher block for `gas.frozenHeadAfterMs`: the loops on that chain read a frozen state. | Compare with an explorer; point the chain's RPC variable at a healthy node and restart. `Chain head of <chain> moves again` (info) ends it.                                             |

The last two, and a dispute lane's scan or probe that keeps failing (below), are liveness problems: until they
clear, `/healthz` answers 503 and lists them under `liveness` (`loop:<id>`, `head:<chainId>`, `dispute:<pair>:scan`,
`dispute:<pair>:probe`), so `docker ps` shows the container `unhealthy`. Docker restarts nothing for that; a restart
is needed only to apply a new RPC variable or setting, and each clears itself at the loop's next good tick, the next
higher block or the read's next success. An operation in attention, or disputes that stopped moving, keep `/healthz`
at 200 with `status` `attention`: a restart would not fix them.

**Dispute lane and refund reserve** (two-step gateways). `src/dispute/README.md` and `src/refill/README.md` list every
notification; these need you:

| Notification                                                                                                                                                                                         | What it means                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | What to do                                                                                                                                                                                                                                                                                                                                           |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `The dispute lane of <pair> is off: unsupported gateway version` (critical)                                                                                                                          | A gateway's `version()` is not accepted from it (`dispute.supportedGatewayVersions`, and for the HomeGateway also `dispute.supportedHomeGatewayVersions`): the pair's two dispute loops stop until the next start (one critical, not repeated across restarts while the answers stay the same). Reporter funding and rate updates go on. Both gateways `0.8.0` (the one-step pair): the refill goes on too, as that pair owes no refunds. Any other answer, a mixed `0.8.0`/`0.9.0` pair included: the refill also holds the pair's sweep (`Refill <pair> holds its sweep: unsupported gateway version`, below), whether the lane is enabled or not. | Both `0.8.0`: none, the critical is expected (a generated mainnet file always enables the lane, 10.12; a hand-written one may set `dispute.pairs.<pair>.enabled` to false). Any other answer: point the pair at two-step gateways (fresh proxies) or back at the one-step `0.8.0` pair, then restart; disabling the lane does not release the sweep. |
| `The DisputeReceived log scan of <pair> keeps failing`, `The dispute probe of <pair> keeps failing` (critical, repeated while it lasts)                                                              | Every try of the pair's home `DisputeReceived` scan, or of its foreign probe, failed for `schedule.failingAfterMs`: no new message is stored, or no new dispute found, so nothing new is created or executed, though the loop's ticks may not fail. `/healthz` answers 503 (`dispute:<pair>:scan`, `dispute:<pair>:probe`).                                                                                                                                                                                                                                                                                                                          | Read the last error in the critical. Scan: a provider that caps `eth_getLogs` below `dispute.pairs.<pair>.logChunkBlocks` refuses every chunk, often without saying so: lower it to the cap and restart; else check the home RPC. Probe: check the foreign RPC. `… works again` (info) ends it.                                                      |
| `Disputes of <pair> have stopped moving` (warning, again when a dispute joins the list, else daily)                                                                                                  | Disputes delivered on the home chain and neither created nor failed `dispute.pairs.<pair>.stallAlertMs` after their delivery, or ruled and not executed that long after the bot first saw the ruling, whatever the cause. `status` lists them under `dispute:<pair>` `stalled` (with each one's `lastError`) and shows `attention`. Parked disputes and arbitrables off `executeRuling.arbitrables` are left out.                                                                                                                                                                                                                                    | The class after each stage names the cause: `rpc-error` (the RPC fails `eth_estimateGas`: fix or replace it), `pending` (README, "Stuck transaction procedure"), `attention` (close the operation, below), `no-message` (the scan's critical; `homeStartBlock`), `insufficient-funds` (fund the HomeGateway). Anyone can still act by hand.          |
| `Unknown dispute delivered to the <pair> HomeGateway` (critical)                                                                                                                                     | A `DisputeReceived` passed the oracle threshold for a dispute the ForeignGateway has not relayed. The bot does not create it; anyone else can, with the HomeGateway's funds.                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Investigate the dispute leg's oracles (adapters and reporters); mute or replace the faulty ones. When `Dispute #<id> of <pair>: its unknown delivery is now relayed` follows, compare the delivered message with the arbitrable's `relayDispute`.                                                                                                    |
| `Dispute #<id> of <pair>: the log scan missed its delivery` (warning)                                                                                                                                | The HomeGateway shows the dispute delivered, but the `DisputeReceived` scan passed its block without reading the log: the home RPC answered `getLogs` short of the range with no error (a load-balanced provider whose `getLogs` backend lags the one that answered the head). The bot moves the scan back to the first home block of the delivery's time and reads it again, at most once per dispute every `backoff.maxMs`, then creates the dispute as usual.                                                                                                                                                                                     | Check the home RPC: use a provider, or one pinned backend, whose `eth_getLogs` fails rather than answering short of the range. Until then a delivery can be found late, by up to `backoff.maxMs` per miss.                                                                                                                                           |
| `Dispute #<id> of <pair> parked: <call> cannot be built` (critical)                                                                                                                                  | The stored message fails the checks against the HomeGateway, or the create reverts `UnexpectedMessage`: a bot bug. The bot never sends the creation failure for it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Compare the stored message with the `DisputeReceived` log; anyone can still create the dispute by hand.                                                                                                                                                                                                                                              |
| `The <pair> HomeGateway cannot pay for new disputes` (warning), then `Disputes of <pair> are past their creation timeout, waiting for funds` (critical, daily)                                       | `createReceivedDispute` reverts `InsufficientFunds`. The bot retries every tick with no time limit and never fails a dispute for want of funds; the refill aims at what the waiting disputes need. But `sendCreationFailure` is permissionless: past the creation timeout anyone else may fail a dispute still waiting, and the critical comes only then.                                                                                                                                                                                                                                                                                            | Fund the HomeGateway before the creation timeout: a plain transfer to its `receive()`. The refill tops it up only when the pair's `referenceCaseCostEth` is set and the ForeignGateway has fees to sweep (section 7 starts without it); otherwise fund it by hand at the warning. At the critical, fund it now.                                      |
| `The creation failure of dispute #<id> of <pair> is held (guard a)` (or `c`, `d`; warning), then `Disputes of <pair> are past their creation timeout, their creation failure held` (critical, daily) | Past the creation timeout a guard holds `sendCreationFailure`. a: a create operation of the dispute is open or in attention (in attention nothing at all is sent for the dispute, not even a create). c and d hold a failure the last create qualified for, a revert with a decoded reason other than funds or a bot fault. c: a home reporter route of the dispute's oracles is not ready. d: the ForeignGateway does not show the dispute relayed.                                                                                                                                                                                                 | a: settle the create's transaction and close its operation (below). c: fix the route's funding (the reporter lane's notifications say why). d: compare the foreign RPC with an explorer.                                                                                                                                                             |
| `Dispute #<id> of <pair> parked: its creation failure could never verify` (critical)                                                                                                                 | Guard b: too few of the dispute's oracles have a home reporter (or are listed light clients) to reach its threshold, so the failure could never be verified on the foreign chain. Read again every `executeRuling.recheckMs`, the create first.                                                                                                                                                                                                                                                                                                                                                                                                      | Give the muted oracles a home reporter (`setOracleReporter` on the HomeGateway), or list a light-client oracle in `dispute.pairs.<pair>.creationFailure.lightClientOracles`. Anyone can still create the dispute.                                                                                                                                    |
| `Dispute #<id> of <pair> is past its creation timeout and cannot be failed yet` (critical)                                                                                                           | The last create's outcome proves nothing (no revert data, an RPC error, a refusal before signing, a gas cap), and the bot fails a dispute only on a decoded revert.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Check that the home RPC returns revert data, the EOA's gas, the gas caps and the stored message. Anyone can still create or fail the dispute by hand.                                                                                                                                                                                                |
| `<call> for dispute #<id> of <pair> needs attention` (warning)                                                                                                                                       | The call's transaction was replaced or its outcome is unknown. The bot sends nothing more for that dispute until the operation is closed, and keeps reading its state.                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Check the transaction on the explorer, then close the operation (below).                                                                                                                                                                                                                                                                             |
| `<call> for dispute #<id> of <pair> keeps reverting` (warning)                                                                                                                                       | `backoff.warnAfterAttempts` reverting creates, or creation failures, of one dispute. Retried with backoff.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | A create: check the arbitrator (court, ruling mode) and the dispute's extra data. A failure: check the HomeGateway's Yaho and the home reporters of the dispute's oracles.                                                                                                                                                                           |
| `executeRuling for dispute #<id> of <pair> given up` (warning)                                                                                                                                       | The arbitrable reverted `executeRuling.maxAttempts` times. Read again every `executeRuling.recheckMs` in case someone else executes it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Check the arbitrable; anyone can call `executeRuling` once it accepts the ruling.                                                                                                                                                                                                                                                                    |
| `<call> for dispute #<id> of <pair> is over its gas cap`, `… refused before signing`, `… cannot be concluded` (warnings)                                                                             | Not sent: the call's estimate is over `dispute.pairs.<pair>.gasCaps.<call>`; or the executor refused before signing (`gas-reserve:`, `aborted:`); or the RPC's answers contradict the outcome. Each is tried again.                                                                                                                                                                                                                                                                                                                                                                                                                                  | Raise the gas cap if the cost is expected; fund the EOA after a `gas-reserve:` refusal; compare the RPC with an explorer.                                                                                                                                                                                                                            |
| `Dispute #<id> of <pair> is missing from the ForeignGateway`, `Dispute #<id> of <pair> changed: the row starts over`, `… changed while its operation needs attention` (warnings)                     | A reorg deeper than the confirmations, or an RPC answering from another chain. A changed ID's row is reset to the new dispute; while its operation is in attention, only once that operation is closed (below).                                                                                                                                                                                                                                                                                                                                                                                                                                      | Check the foreign RPC and the ForeignGateway address.                                                                                                                                                                                                                                                                                                |
| `Owed refunds of <pair> exceed its <symbol> juror fees` (critical, daily)                                                                                                                            | The refunds the ForeignGateway owes and the bot still holds back exceed its juror fees: some `claimRefund` reverts `InsufficientFees`, and the refill sweeps none of these fees.                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Add juror fees: an overpaid dispute that is never relayed adds them (`contracts/scripts/veashi/seedJurorFees.ts`).                                                                                                                                                                                                                                   |
| `Refill <pair> holds its sweep: <reason>` (warning)                                                                                                                                                  | The refund reserve cannot be counted, so the refill sweeps nothing for the pair (an open operation's claim, and its withdrawal while nothing is submitted for it, wait; submitted withdrawals, transfers and deposits go on). Reasons: `the refund index is behind`, `unsupported gateway version`, `gateway version unreadable`, `the refund reserve cannot be read`. Raised only for a pair that can sweep.                                                                                                                                                                                                                                        | Index behind: enable `dispute.pairs.<pair>` (with `homeStartBlock`), or, when it is on, check its `dispute:<pair>:foreign` loop. A version: point the pair at two-step gateways or at the one-step `0.8.0` pair. A version or the reserve unreadable: check the pair's RPCs (block-tagged `eth_call` at the head and a few blocks back).             |
| `Refund of dispute #<id> of <pair> released to the sweep` (info)                                                                                                                                     | `refund.holdDays` passed since the bot first saw the refund owed: the refill may now sweep it, and the refund's `claimRefund` then reverts until new fees arrive.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | None, unless the refund must stay payable: have the arbitrable claim it before the next sweep.                                                                                                                                                                                                                                                       |

**Closing an operation in attention.** With the bot stopped (both commands take journal ownership like `reconcile`):

1. Decide from the explorer what moved. Make sure nothing of the operation can still land: a pending transaction at
   a free nonce must be cancelled first (README, "Stuck transaction procedure").
2. Compare with what `status` shows under `holdings` for the operation's scopes. Each difference is one correction,
   `<scope>@<chainId>:<asset>[:eoa|in-transit]=<amount in wei>`, on one of the operation's own scopes:
   `--credit` for funds the chain shows and the ledger lacks, `--debit` for the opposite.
3. Close it:

```sh
yarn workspace @kleros/gateway-balancer-bot close-operation <id> --as failed \
  --credit "arbitration:base-arbitrum@8453:native=1500000000000000" --note "withdrawal 0x… executed, credit was lost"
```

Use `--as completed` when the funds moved as planned, and no correction when the ledger already matches. The command
validates every correction before writing any (a debit never exceeds its holding), releases the operation's open
withdrawal claims, and prints the record, the corrections, the released claims, what the scopes now hold, any child
operation left open and a parent still in `attention` (close a transfer first, then its refill or funding operation).
Then `reconcile` and `start`. On the next `gas.intervalMs` the ledger audit compares the ledger with the chain again:
`status` shows `ledger:*` with `state: "ok"` when it matches. In Docker: `docker compose stop`,
`docker compose run --rm gateway-balancer close-operation …`, `docker compose start`.

A dispute call's operation (`dispute-creation`, `ruling-execution`, `creation-failure`) holds no funds and the lane
writes no ledger entry for it: close it `--as completed` when its transaction landed, else `--as failed`, with no
correction. The lane then services the dispute from its chain state again.

**A released continuation token swapped by hand.** The transfer is in `attention` with the token at `eoa` (or
`in-transit`) under its scope. After the hand swap, close it as `completed` with `--debit` of the token and `--credit`
of the native amount the swap delivered, on the same scope.

**A correction after the close.** When the audit raises `ledger-over` or `ledger-untracked` later (a transaction that
landed after its operation was closed), apply the correction to that closed operation:

```sh
yarn workspace @kleros/gateway-balancer-bot correct-ledger <id> --credit "<spec>" --note "0x… landed in block …"
```

**Notifications after a crash.** A dedup key recorded right before a crash can suppress the next occurrence for the
rest of `notifications.dedupWindowSeconds`. After any restart, read `status` rather than waiting for a notification.

## 9. Backups, upgrades, keys

- **Journal.** SQLite in WAL mode. Back it up with the bot stopped, or online with
  `sqlite3 data/journal.sqlite ".backup 'journal-$(date +%F).sqlite'"`. Never restore a backup over a journal that has
  since signed transactions: the nonces and idempotency keys would be reused.
- **Upgrade.** `docker compose build`, `docker compose run --rm gateway-balancer reconcile` with the new image, then
  `up -d`. Reconciliation on start resolves every non-final transaction before any loop ticks.
- **Key rotation.** Keep the journal: the ledger's holdings belong to scopes, not to a key, and a fresh journal would
  lose every one of them (the moved fee funds would look like operator gas). Stop the bot with no open operation and
  no non-final transaction (`status`: `operations.open` and `transactions` empty). Move every amount the ledger lists
  at `eoa`, per chain and asset, and the gas float from the old EOA to the new one by hand. Start the bot with the new
  key on the same journal; the ledger audit then checks the new EOA against the ledger on its first run, and a
  `ledger-over` critical means something was not moved.
- **Secrets.** `.env` is read by compose only, `chmod 600`, never in the image. Rotating an RPC URL or the webhook is
  a restart; nothing is persisted from them (they are redacted from logs and the journal).

## 10. Mainnet launch

From nothing deployed to the first ruling on the Veashi gateways: ForeignGateway on Base (8453), HomeGateway on
Arbitrum One (42161), the mock arbitrator (a KlerosCoreRuler in manual mode) on Arbitrum, and the already-deployed,
pre-audit reporters and adapters of `@kleros/veashi-sdk` 0.1.0. Everything below is operator work on live chains; the
repository's tests only ran these scripts on the in-process hardhat network.

No mainnet redeploy is planned. The live Veashi gateways are the one-step `0.8.0` ones, and nothing here touches them:
the scripts below deploy the two-step gateways (ForeignGateway `0.9.0`, HomeGateway `0.9.3`), always on fresh proxies
(10.5), for when a deploy is decided.

Run each step in order and stop at the first failure. Commands run from the repository root unless they `cd`.

### 10.1 Launch prerequisites

- **A Hashi executor for both directions.** The bot does not execute Hashi messages and nothing
  arrives without an external executor: the vea `relayer-cli` Hashi executor, running for **8453→42161** (disputes,
  Base to Arbitrum) and **42161→8453** (rulings and creation failures, Arbitrum to Base). See 10.7. No executor, no
  launch.
- **The bot's dispute lane** (`dispute.pairs.base-arbitrum`, enabled by the generated configuration, 10.12). A
  delivery only records a dispute on the HomeGateway; the bot then makes the three gateway calls nobody else is paid
  to make: `createReceivedDispute` on Arbitrum (paid from the HomeGateway's balance), `executeRuling` on Base once the
  ruling is delivered, and `sendCreationFailure` on Arbitrum for a dispute past the HomeGateway's `creationTimeout`
  whose last create still reverts with a decoded reason other than funds or a bot fault (no revert data, an RPC error
  or a refusal never qualifies). The executor only delivers; anyone may make these calls too.
- The deployer key (`PRIVATE_KEY`) funded with ETH on Base and Arbitrum for the deploy transactions.
- The bot's EOA (`BALANCER_PRIVATE_KEY`); its address is the ForeignGateway keeper (`VEASHI_KEEPER_ADDRESS`):
  `withdrawFees` always pays the keeper, and the bot refuses a withdrawal when it is not the keeper.
- The pre-deploy checklist (10.3) answered with the expected values on all six reporters.

### 10.2 Environment variables (names only; never commit or paste their values)

| Variable                           | Used by                        | What                                                                                                                                                            |
| ---------------------------------- | ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PRIVATE_KEY`                      | contracts deploy (both chains) | The deployer: governor of every deployed contract and the HomeGateway's ruler on the KlerosCoreRuler.                                                           |
| `VEASHI_KEEPER_ADDRESS`            | contracts deploy (all 3 steps) | The bot's EOA address. The scripts refuse a live network before any transaction when it is missing, malformed (bad checksum included) or zero.                  |
| `BASE_RPC`                         | contracts deploy               | Base RPC URL (default: Infura with `INFURA_API_KEY`); step 2 also reads the ForeignGateway through it (`version()` and `minThreshold`, before any transaction). |
| `ARBITRUM_RPC`                     | contracts deploy               | Arbitrum RPC URL (default: Infura with `INFURA_API_KEY`); step 3 also reads the HomeGateway through it.                                                         |
| `INFURA_API_KEY`                   | contracts deploy               | Only when `BASE_RPC`/`ARBITRUM_RPC` are unset.                                                                                                                  |
| `MAINNET_RPC`                      | contracts deploy (step 2)      | Ethereum L1 RPC URL: `arbitrum`'s companion network, queried on every Arbitrum deploy. Unset, it is Infura's with `INFURA_API_KEY`.                             |
| `ETHERSCAN_API_KEY`                | contracts verify               | Etherscan v2 key, verifies on Basescan and Arbiscan.                                                                                                            |
| `BALANCER_PRIVATE_KEY`             | bot                            | The bot's EOA key.                                                                                                                                              |
| `BASE_RPC_URL`, `ARBITRUM_RPC_URL` | bot                            | The bot's RPC URLs (`topology.chains[].rpcUrlEnv`).                                                                                                             |
| `COINGECKO_API_KEY`                | bot                            | CoinGecko key, the second price family (`rates.providers[].apiKeyEnv`). Not in `.env.example`: add the line.                                                    |
| `GATEWAY_BALANCER_CONFIG`          | bot                            | `config/mainnet.json`.                                                                                                                                          |
| `SLACK_WEBHOOK_URL`                | bot                            | When Slack is enabled.                                                                                                                                          |

### 10.3 Read-only pre-deploy checklist (`cast call`)

Run before deploying anything. Only `eth_call`s: nothing is signed. The reporters are those of the SDK
getters (`yarn workspace @kleros/gateway-balancer-bot exec tsx src/mainnet/cli.ts --check --foreign-gateway
0x2222222222222222222222222222222222222223 --home-gateway 0x3333333333333333333333333333333333333334` prints them
without deploy output; the two gateway values there are dummies). SDK 0.1.0 resolves them to:

| Route                   | Bridge    | Reporter (chain)                                        | Its adapter on the other chain               |
| ----------------------- | --------- | ------------------------------------------------------- | -------------------------------------------- |
| `base->arbitrum:ccip`   | CCIP      | `0xDb364bDCbE89319A28dbaaD7B2225767316f845e` (Base)     | `0x55d6eE3D0ebbB82D58E7437FC905Fc19229Be424` |
| `base->arbitrum:lz`     | LayerZero | `0xafc2b3026d2D3eD1Fbfeb045AC69C1EF3fcfb8f7` (Base)     | `0xfFA5A8A87b81b7087039a6Df4A71d819db66fE54` |
| `base->arbitrum:axelar` | Axelar    | `0xB589ADAb067Fae921fAFdc1e8b724Bd798FD71B1` (Base)     | `0x8E217460313B3841BD712219D3907D189ED52993` |
| `arbitrum->base:ccip`   | CCIP      | `0xA6243C9DDf54de341De4D30F6955bdF50dE8e488` (Arbitrum) | `0xE8A05651c3C8a9fE1C8F07D4A4Bf9D225D7Ab6b3` |
| `arbitrum->base:lz`     | LayerZero | `0x40126673C226c4dc4329332E761993e0d7215cA4` (Arbitrum) | `0x9a8b9BE75F5811989a47b7b3749EAC3D95bbDD80` |
| `arbitrum->base:axelar` | Axelar    | `0x36fed3b8eaeB87ab8Bc7dB90FA394fD7a1279CfB` (Arbitrum) | `0xc8763f92fCf64b37dB9eC840406E22D01BBe0A29` |

The deployed reporters are an **older build** than the SDK's 0.1.0 sources: the CCIP reporters have no `feeToken()`
(they always pay native fees through their router) and the LayerZero reporters expose `gasLimit()`, not `fee()`. The
calls below are for that build; the live answers recorded on 2026-10-13
(`src/mainnet/fixtures/live-quotes-2026-10-13.json`) are in the comments.

```sh
B=$BASE_RPC; A=$ARBITRUM_RPC
# CCIP: no feeToken() on the deployed build. The call reverts, and the code holds no PUSH4 of its selector 0x647846a5
# (count 0); fees are native, quoted by the reporter's router. Then the counterpart chain's selector.
cast code --rpc-url $B 0xDb364bDCbE89319A28dbaaD7B2225767316f845e | grep -oi 63647846a5 | wc -l             # 0
cast code --rpc-url $A 0xA6243C9DDf54de341De4D30F6955bdF50dE8e488 | grep -oi 63647846a5 | wc -l             # 0
cast call --rpc-url $B 0xDb364bDCbE89319A28dbaaD7B2225767316f845e "chainSelectors(uint256)(uint64)" 42161  # 4949039107694359620
cast call --rpc-url $A 0xA6243C9DDf54de341De4D30F6955bdF50dE8e488 "chainSelectors(uint256)(uint64)" 8453   # 15971525489660198786
# CCIP fee of one message, through the reporter's router: receiver = the adapter, data = one (id, hash) pair,
# no tokens, native fee token, extraArgs = EVMExtraArgsV1 (tag 0x97a657c9) with the reporter's 200000 gas.
ROUTER=$(cast call --rpc-url $B 0xDb364bDCbE89319A28dbaaD7B2225767316f845e "CCIP_ROUTER()(address)")
cast call --rpc-url $B 0xDb364bDCbE89319A28dbaaD7B2225767316f845e "defaultGasLimit()(uint256)"            # 200000
cast call --rpc-url $B $ROUTER "getFee(uint64,(bytes,bytes,(address,uint256)[],address,bytes))(uint256)" \
  4949039107694359620 "($(cast abi-encode 'f(address)' 0x55d6eE3D0ebbB82D58E7437FC905Fc19229Be424),$(cast abi-encode 'f(uint256[],bytes32[])' '[1]' '[0x0000000000000000000000000000000000000000000000000000000000000001]'),[],0x0000000000000000000000000000000000000000,0x97a657c9$(cast abi-encode 'f(uint256)' 200000 | cut -c3-))"
#   about 63883476538787 wei (0.0000639 ETH); the same on Arbitrum ($A, 0xA624…e488, selector 15971525489660198786,
#   adapter 0xE8A0…b6b3): about 43693467393620 wei
# LayerZero: endpoint id of the counterpart chain, that endpoint's peer = the route's adapter (left-padded), and the
# executor gas the reporter asks for (its quote is the endpoint's quote with this lzReceive gas).
cast call --rpc-url $B 0xafc2b3026d2D3eD1Fbfeb045AC69C1EF3fcfb8f7 "endpointIds(uint256)(uint32)" 42161  # 30110
cast call --rpc-url $B 0xafc2b3026d2D3eD1Fbfeb045AC69C1EF3fcfb8f7 "peers(uint32)(bytes32)" 30110
#   0x000000000000000000000000ffa5a8a87b81b7087039a6df4a71d819db66fe54
cast call --rpc-url $A 0x40126673C226c4dc4329332E761993e0d7215cA4 "endpointIds(uint256)(uint32)" 8453   # 30184
cast call --rpc-url $A 0x40126673C226c4dc4329332E761993e0d7215cA4 "peers(uint32)(bytes32)" 30184
#   0x0000000000000000000000009a8b9be75f5811989a47b7b3749eac3d95bbdd80
cast call --rpc-url $B 0xafc2b3026d2D3eD1Fbfeb045AC69C1EF3fcfb8f7 "gasLimit()(uint128)"                 # 100000
cast call --rpc-url $A 0x40126673C226c4dc4329332E761993e0d7215cA4 "gasLimit()(uint128)"                 # 100000
# Axelar: Axelar's name of the counterpart chain, and the fixed fee per message.
cast call --rpc-url $B 0xB589ADAb067Fae921fAFdc1e8b724Bd798FD71B1 "chainNames(uint256)(string)" 42161   # "arbitrum"
cast call --rpc-url $B 0xB589ADAb067Fae921fAFdc1e8b724Bd798FD71B1 "fee()(uint256)"                       # 20000000000000
cast call --rpc-url $A 0x36fed3b8eaeB87ab8Bc7dB90FA394fD7a1279CfB "chainNames(uint256)(string)" 8453    # "base"
cast call --rpc-url $A 0x36fed3b8eaeB87ab8Bc7dB90FA394fD7a1279CfB "fee()(uint256)"                       # 20000000000000
# Balances: what anyone can already spend through Yaho (10.9).
for r in 0xDb364bDCbE89319A28dbaaD7B2225767316f845e 0xafc2b3026d2D3eD1Fbfeb045AC69C1EF3fcfb8f7 0xB589ADAb067Fae921fAFdc1e8b724Bd798FD71B1; do cast balance --rpc-url $B $r; done
for r in 0xA6243C9DDf54de341De4D30F6955bdF50dE8e488 0x40126673C226c4dc4329332E761993e0d7215cA4 0x36fed3b8eaeB87ab8Bc7dB90FA394fD7a1279CfB; do cast balance --rpc-url $A $r; done
```

Do not accept "any non-zero mapping": derive each expected value from its source and compare.

- CCIP chain selectors: Chainlink's CCIP directory (docs.chain.link/ccip/directory/mainnet), Arbitrum One and Base.
  The values in the comments were recorded from it; re-check them. The bot's preflight accepts these reporters because
  `feeToken()` cannot dispatch on their code (`src/reporter/README.md`); a reporter whose code has the selector must
  return `0x0`.
- LayerZero endpoint ids: LayerZero V2 deployed endpoints (docs.layerzero.network, "Deployed Endpoints"): Arbitrum
  `30110`, Base `30184` as recorded. The peer must be the route's LayerZero adapter on the other chain, i.e.
  `getAdapter(<reporter chain>, <other chain>, Bridges.LZ)`, as a bytes32 with 12 leading zero bytes.
- Axelar chain names: Axelar's GMP chain identifiers (docs.axelar.dev, mainnet chain names); the recorded names are
  `arbitrum` and `base`. A wrong name dispatches to nowhere; an empty one reverts `ChainIdNotSupported`, which
  reverts the whole dispute creation.
- **Axelar `fee()`**: the fixed 2e13 wei (0.00002 ETH) the reporter pays Axelar's gas service per
  message, on both legs. No `setFee` step: only the reporter's owner (not us) can raise it. It is about 2 % above the
  Base→Arbitrum execution estimate at 150k gas, so a gas spike can leave a message underpaid. The bot's ×1.5 margin
  (`costPerMessage` 0.00003, `bridgingCost` 0.00006 ETH) prices and funds the route; it does **not** raise what the
  reporter pays. An underpaid message waits on Axelarscan with the status **"Insufficient fee"**: top it up with the
  gas service's `addNativeGas` (or the "Add gas" button on its Axelarscan page) from any account. With threshold 2 of
  3 a stalled Axelar message does not stall a dispute once CCIP and LayerZero deliver. If the owner raises `fee()`
  with `setFee`, record a new quote fixture and re-derive the Axelar numbers (10.4) before regenerating.

Any mismatch is a stop: a selected reporter that reverts reverts `relayDispute`, so every Lightbulb request reverts.

### 10.4 Parameters to review

Contracts, `contracts/deploy/utils/veashi/parameters.ts` (`MAINNET_DEFAULTS`):

- `oracles`: CCIP id 0, LayerZero id 1, Axelar id 2, registered in that order on both gateways; `bridgingCost` per
  oracle, the round trip (dispute leg on Base + ruling leg on Arbitrum) charged per dispute, in Base wei. The rule:
  **`bridgingCost` = the sum of both routes' `costPerMessage`**, and each route's `costPerMessage` = its leg's recorded
  quote × 3/2 (`COST_MARGIN`), rounded up to a multiple of 0.00001 ETH:

  | Oracle      | Base→Arbitrum quote → `costPerMessage` | Arbitrum→Base quote → `costPerMessage` | `bridgingCost` |
  | ----------- | -------------------------------------- | -------------------------------------- | -------------- |
  | 0 CCIP      | 0.0000639 → 0.0001                     | 0.0000437 → 0.00007                    | 0.00017 ETH    |
  | 1 LayerZero | 0.000116 → 0.00018                     | 0.000103 → 0.00016                     | 0.00034 ETH    |
  | 2 Axelar    | 0.00002 (fixed `fee()`) → 0.00003      | 0.00002 (fixed `fee()`) → 0.00003      | 0.00006 ETH    |

  A dispute with the default oracles pays 0.00057 ETH of bridging fees. The literals live in both workspaces'
  `parameters.ts`; the tests recompute them from `live-quotes-2026-10-13.json`. To re-derive (new quotes, a raised
  Axelar fee), record a new fixture, update both files and their tests together.

- `defaultOracleIds` `[0, 1, 2]` and `defaultThreshold` `2`. Every selected reporter dispatches and every selected
  bridging cost is charged on every dispute. Threshold 2 tolerates one _delivery_ failure (a bridge that never
  delivers), not a dispatch revert or a drained reporter: those revert the dispute creation. Changing the defaults
  later (`setDefaultOracles`) does not change existing disputes, which keep the snapshot taken at creation.
- `minThreshold` `{ foreign: 2, home: 2 }`: the lowest threshold a dispute's oracle selection may have on each gateway
  (`changeMinThreshold`: step 1 on the ForeignGateway, step 2 on the HomeGateway). Validated `home ≤ foreign ≤
defaultThreshold`: the ForeignGateway refuses a minimum above its default selection's threshold, and a HomeGateway
  minimum above the ForeignGateway's makes the delivery of a dispute relayed with a threshold in between revert.
- `creationTimeout`: optional, in seconds; omitted (the default), the HomeGateway keeps its `initialize` value, 7 days.
  How long after its delivery a dispute not created yet can be closed by `sendCreationFailure`, by anyone. Validated at
  least 1 day (a units slip would let anyone fail a dispute that is only waiting for a refill), never 0. A change
  applies to the disputes already received too.
- `court`: General court (1), 3 jurors, `feeForJuror` 1.3e11 wei. A Lightbulb case then costs the HomeGateway 3.9e11
  wei (0.00000039 ETH, about $0.001), which must equal the bot's `refill.pairs.base-arbitrum.referenceCaseCostEth` (a
  test compares them). The deployed ruler gets the same fee. With the bridging costs, the ForeignGateway's
  `arbitrationCost(extraData)` is 0.00057039 ETH (about 1.425 USDC).
- `usdc`: native USDC on Base, `rateDecimals` 6, `rateInEth = 1e18 / USDC_PER_ETH`. **Set `USDC_PER_ETH` (2500) to the
  market price on deploy day**: the keeper then moves the rate at most `keeperMaxChangeBps` (5 %) per
  `keeperCooldown` (1 h), so a stale start takes hours to correct.
- `homeNativeRate`: 1e18, fixed (Base and Arbitrum both use ETH); the bot runs no loop for it.
- `ruler`: `{ kind: "deploy" }` (default) deploys a dedicated `VeashiKlerosCoreRuler` proxy, governor = deployer.
  `{ kind: "existing", address: "0xc0169e0B19aE02ac4fADD689260CF038726DFE13" }` (KlerosCoreRulerNeo) reuses a ruler:
  it is not redeployed, its fees are not ours (step 2 refuses when its `arbitrationCost` for the Lightbulb's extraData
  differs from `court.feeForJuror × court.minJurors`), and step 2 fails loudly if the HomeGateway's manual mode on it
  already belongs to someone else.
- The script validates all of these before any transaction: duplicate or unknown oracle IDs, a threshold outside
  1..selection length, a zero fee, cost or rate, a `homeNativeRate` other than 1e18.

Bot, `bots/gateway-balancer/src/mainnet/parameters.ts` (the generated configuration's values):

- `COST_PER_MESSAGE_WEI` per route (the table above) and `ORACLE_BRIDGING_COST_WEI` (CCIP 0.00017, LayerZero 0.00034,
  Axelar 0.00006 ETH), equal to the contracts' `bridgingCost`.
- `REFERENCE_CASE_COST_ETH` "0.00000039" and `REFILL`: **case counts are in hundreds because the mocked court costs
  about $0.001 a case and the test moves little** (lowered for the cheap test by the operator on
  2026-10-14). `lowWaterCases` 300 (0.000117 ETH) and `targetCases` 600 (0.000234 ETH):
  the bot refills when the HomeGateway's balance is strictly below low water and aims at the target. They decide when
  and how high, not how much is moved: a refill sweeps each collected asset's whole claimable juror-fee balance at or
  above its economic minimum (`economicMinimums` ETH 0.0001, USDC 5) and defers a smaller one, so the juror fees on Base
  (the seed, 10.13) set the transfer size. 0.0001 ETH is the smallest Base ETH → Arbitrum ETH transfer live LI.FI
  quoted (GasZip, about 0.8 % lost) and the bot's policy approved, with `lifi-probe` on 2026-10-14.
- `REPORTER_DEFAULTS` and `REPORTER_THRESHOLDS`, in messages:

  | Route                   | `costPerMessage` | low water | target | min top-up | Low water / target in ETH |
  | ----------------------- | ---------------- | --------- | ------ | ---------- | ------------------------- |
  | `base->arbitrum:ccip`   | 0.0001           | 3         | 10     | 2          | 0.0003 / 0.001            |
  | `base->arbitrum:lz`     | 0.00018          | 3         | 10     | 2          | 0.00054 / 0.0018          |
  | `base->arbitrum:axelar` | 0.00003          | 3         | 10     | 2          | 0.00009 / 0.0003          |
  | `arbitrum->base:ccip`   | 0.00007          | 6         | 24     | 18         | 0.00042 / 0.00168         |
  | `arbitrum->base:lz`     | 0.00016          | 3         | 11     | 8          | 0.00048 / 0.00176         |
  | `arbitrum->base:axelar` | 0.00003          | 14        | 54     | 40         | 0.00042 / 0.00162         |

  Base routes are funded on Base from the native bridging pool with no LI.FI transfer and keep `targetMessages` ≤ 10.
  Arbitrum routes are funded through LI.FI, so a top-up must be a transfer LI.FI routes: `minTopUpMessages =
ceil(0.0012 ETH / costPerMessage)`, `lowWaterMessages = ceil(minTopUpMessages / 3)`, `targetMessages =
lowWaterMessages + minTopUpMessages`. Each Arbitrum route therefore holds up to about 0.002-0.003 ETH that anyone can
  spend through Yaho and nobody can withdraw (10.9).

- `CHAINLINK_FEEDS` (8 decimals each): ETH/USD on Base `0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70` and Arbitrum
  `0x639Fe6ab55C921f74e7fac1ee960C0B6293ba612` with `freshnessSeconds` 3600; USDC/USD on Base
  `0x7e860098F58bBFC8648a4311b374B1D669a2bc6B` and Arbitrum `0x50834F3163758fcC1Df9973b6e91f0F0F0434aD3` with 90000.
  Verify each address, its decimals and its heartbeat on Chainlink's data-feeds documentation
  (docs.chain.link/data-feeds/price-feeds/addresses). Arbitrum ETH/USD only guarantees a daily heartbeat (10.11).
- `COINGECKO` (key from `COINGECKO_API_KEY`) and `MIN_PRICE_SOURCES` 2 (10.11).
- `MINIMUM_GAS_RESERVE_WEI` and `LIFI_LIMITS` (a small test budget: 0.05 ETH per transfer and 0.1 per day, 100 USDC
  per transfer and 200 per day).
- `LIFI_ALLOWLISTS`: no longer empty. Exactly what the bot's own policy needs for the steered
  LayerSwap and GasZip quotes recorded in `src/mainnet/fixtures/lifi-quotes-2026-10-13.json`, every entry on Base and
  justified by one of them (a test checks each entry and that removing any one makes a passing steered quote fail):
  tools `feeCollection`, `layerswap`, `gasZipBridge`; targets and spenders the LI.FI Diamond
  `0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE`; swap contract LI.FI's fee collector
  `0xCE40449B773a3E6E5e769ADb4e567179d4828cbd`; fee recipient LI.FI's fee wallet
  `0xC06ebbefD94032B85424D51906e2A335EFAe264B` (the fee-forward payee in every steered quote); LayerSwap depository
  `0x2Fc617E933a52713247CE25730f6695920B3befe` (the one both steered LayerSwap quotes pay, ETH and USDC input alike).
  **Verify the fee wallet with LI.FI and the depository with LayerSwap before launch.** With these tools the bot
  requests `allowBridges=layerswap,gasZipBridge&allowExchanges=none` (the allowlisted tools the calldata guard decodes,
  `none` for no exchange). That combination was recorded live (read-only) on 2026-10-13 returning LayerSwap for Base
  USDC 5 and 8.6 → Arbitrum ETH and Base ETH 0.0034 → Arbitrum ETH. `okx` was removed: with
  `allowExchanges=okx` the Base USDC 5 class routed through an okx swap plus GasZip, a step the guard always rejects
  (its 1-wei minReturn check), so a USDC refill would stall on a quote the bot never signs. `nordstern`
  and `relaydepository` stay out: the calldata guard cannot decode them.

### 10.5 Deploy

Always pass `--tags`: an untagged run executes every script in `contracts/deploy`. Never pass `--reset` (it deletes the
network's deployment records). The Veashi deployments are named `VeashiForeignGateway`, `VeashiGatewayLightbulb`,
`VeashiKlerosCoreRuler`, `VeashiHomeGateway`, so they never reuse or upgrade another artifact.

```sh
cd contracts
export VEASHI_KEEPER_ADDRESS=0x…   # the bot's EOA address
yarn build
# Step 1, Base: ForeignGateway proxy (home gateway placeholder = zero address), changeMinThreshold, GatewayLightbulb.
yarn deploy --network base --tags VeashiForeign
# Step 2, Arbitrum: VeashiKlerosCoreRuler, HomeGateway proxy (reads deployments/base/VeashiForeignGateway.json, and
#         over BASE_RPC the ForeignGateway's version() and minThreshold), changeRulingModeToManual(HomeGateway) from
#         the deployer, changeMinThreshold, changeCreationTimeout (when it differs), read-back of the HomeGateway and
#         the ruler.
yarn deploy --network arbitrum --tags VeashiHome
# Step 3, Base: changeHomeGateway, changeCourtJurorFee, setOracleBridgingCost x3, changeAcceptedFeeTokens(USDC),
#         changeCurrencyRates(USDC), then the read-back of both gateways (reads the HomeGateway over ARBITRUM_RPC).
yarn deploy --network base --tags VeashiForeignConfigure
# Verification on Basescan and Arbiscan
for n in VeashiForeignGateway_Implementation VeashiForeignGateway_Proxy VeashiGatewayLightbulb; do
  yarn etherscan-verify --network base --contract-name $n --sleep
done
# Name each contract: deployments/arbitrum also holds the older Kleros deployments.
for n in VeashiKlerosCoreRuler_Implementation VeashiKlerosCoreRuler_Proxy VeashiHomeGateway_Implementation VeashiHomeGateway_Proxy; do
  yarn etherscan-verify --network arbitrum --contract-name $n --sleep
done
```

Between step 1 and step 3 the ForeignGateway's home gateway is the zero address and its court has no juror fee, so
`arbitrationCost` and `createDispute` revert `CourtNotSupported`: no dispute can be created yet. Do not announce it,
and run step 3 right after step 2.

**Re-runs.** The steps are idempotent: each governor call is sent only when the gateway's value differs from the
parameter, so a re-run sets every value the steps send back to `deploy/utils/veashi/parameters.ts`, `minThreshold`
(steps 1 and 2) and `creationTimeout` (step 2) included. The USDC rate is the exception: the parameter is only the initial rate, and once
the bot (the keeper) has moved it a re-run of step 3 keeps the gateway's rate and prints the difference. After a
governor change made on purpose, write the new value into the parameters before any re-run. The other values (the
keeper, Yaho, Yaru, the oracles, the default selection, `homeNativeRate`) are set by `initialize` only. The governor
can change them (Yaho, Yaru and the oracles with `changeYaho`, `changeYaru`, `setOracleReporter` and `addOracle` on
both gateways, `setOracleEnabled` on the ForeignGateway; `changeYaho` and `changeYaru` only when no dispute is open,
10.9), but no step sets them again: the read-backs compare them with the parameters and the SDK addresses, so a re-run
fails after such a change.

**Fresh proxies.** The two-step gateways (ForeignGateway `0.9.0`, HomeGateway `0.9.3`) are never upgraded in place
from the one-step `0.8.0` proxies: the ForeignGateway's `disputeIDtoHash` is new storage (an upgraded proxy reads 0 for
every older dispute, so the bot's probe never gets past ID 1), and the HomeGateway's `ReceivedDispute` layout changed.
If `deployments/{base,arbitrum}` still hold `0.8.0` `Veashi*` records, archive them all under other names first (never
`--reset`). Before any transaction, each step refuses a recorded gateway whose `version()` is not a two-step one
(ForeignGateway `0.9.0`; HomeGateway `0.9.3`, or `0.9.0` in step 2) or that is not the gateway its record names (a
HomeGateway answers `foreignChainID()`, a ForeignGateway `homeChainID()`), and steps 1 and 3 refuse a
`VeashiGatewayLightbulb` record not bound to the ForeignGateway they use with the parameters' court and template
(hardhat-deploy reuses a recorded Lightbulb as is). A recorded `0.9.0` HomeGateway has the storage layout, functions and
messages of the `0.9.3` one (`0.9.3` changes only the events of a dispute creation), so it may be upgraded in place,
but not by step 2: hardhat-deploy deploys the `0.9.3` implementation, then its `upgradeToAndCall` calls `initialize`
again, which reverts, and the proxy is left as it was (run again, hardhat-deploy records the proxy as upgraded without a
transaction, and the read-back refuses it). The governor then calls
`upgradeToAndCall(<the VeashiHomeGateway_Implementation address>, 0x)` on the HomeGateway, and step 2 runs again.
Never select `VeashiMock` with these tags: it deploys under the same names, and on the in-process hardhat network the
Veashi steps refuse to run once its deployments (`Hashi`, `ForeignYaho`) exist. It never deploys on Base or Arbitrum.

### 10.6 Read-back

Step 1 fails unless the ForeignGateway answers `version()` `0.9.0` and has the parameters' `minThreshold`, and the
Lightbulb is bound to it with the parameters' court and template. Step 2 fails, before any transaction, unless the
ForeignGateway on Base answers `0.9.0` and its live `minThreshold` is at least the HomeGateway's parameter; after its
transactions, unless the HomeGateway (`0.9.3`) names the ForeignGateway, the ruler, the SDK's Yaho and Yaru for
Arbitrum and the expected oracles, with the parameters' `minThreshold` and `creationTimeout`, and the ruler's mode for
the HomeGateway is manual with the deployer as its ruler. Step 3 fails unless the ForeignGateway answers `0.9.0` and
the HomeGateway `0.9.3`, the Lightbulb is bound to the ForeignGateway, the ForeignGateway matches every parameter
(governor, keeper, home gateway and chain, Yaho, Yaru, oracles, every oracle enabled, defaults, `minThreshold`, juror
fee, bridging costs, USDC, `homeNativeRate`), its `arbitrationCost(<Lightbulb extraData>)` does not revert and equals
the juror fees plus the default oracles' bridging costs, and the two gateways mirror: each names the other, the
HomeGateway's `minThreshold` is at most the ForeignGateway's, the oracle lists have the same IDs in the same order, and
the HomeGateway's inbound adapter of oracle i equals the ForeignGateway's outbound adapter of oracle i and the other way
round. Nothing on-chain enforces the mirror; a mismatch makes `onMessage` revert on the other chain. To re-check by
hand:

```sh
F=$(jq -r .address contracts/deployments/base/VeashiForeignGateway.json)
H=$(jq -r .address contracts/deployments/arbitrum/VeashiHomeGateway.json)
R=$(jq -r .address contracts/deployments/arbitrum/VeashiKlerosCoreRuler.json)
L=$(jq -r .address contracts/deployments/base/VeashiGatewayLightbulb.json)
for i in 0 1 2; do
  cast call --rpc-url $BASE_RPC $F "oracles(uint256)(address,address,address,bool)" $i
  cast call --rpc-url $BASE_RPC $F "oracleBridgingCost(uint256)(uint256)" $i   # 170000000000000, 340000000000000, 60000000000000
  cast call --rpc-url $ARBITRUM_RPC $H "oracles(uint256)(address,address,address)" $i
done
cast call --rpc-url $BASE_RPC $F "version()(string)"                 # "0.9.0"
cast call --rpc-url $ARBITRUM_RPC $H "version()(string)"             # "0.9.3"
cast call --rpc-url $BASE_RPC $F "minThreshold()(uint256)"           # 2
cast call --rpc-url $ARBITRUM_RPC $H "minThreshold()(uint256)"       # 2
cast call --rpc-url $ARBITRUM_RPC $H "creationTimeout()(uint256)"    # 604800 (7 days)
cast call --rpc-url $BASE_RPC $L "gateway()(address)"                # $F
cast call --rpc-url $BASE_RPC $F "keeper()(address)"                 # the bot's EOA
cast call --rpc-url $BASE_RPC $F "homeGateway()(address)"            # $H
cast call --rpc-url $ARBITRUM_RPC $R "rulers(address)(address)" $H     # the deployer
cast call --rpc-url $ARBITRUM_RPC $R "arbitrationCost(bytes)(uint256)" $(cast call --rpc-url $BASE_RPC $L "arbitratorExtraData()(bytes)")  # 390000000000
cast call --rpc-url $BASE_RPC $F "arbitrationCost(bytes)(uint256)" $(cast call --rpc-url $BASE_RPC $L "arbitratorExtraData()(bytes)")   # 570390000000000
```

### 10.7 The Hashi executor (not the bot)

Reporters only _dispatch_; a message is delivered when its adapters on the other chain store its hash, and it takes
effect only when someone executes it on that chain's Yaru. The bot never does that. Run the vea
`relayer-cli` Hashi executor for both routes; it must watch:

| Route        | Carries                    | Yaho (source)                                            | Yaru (destination)                                       |
| ------------ | -------------------------- | -------------------------------------------------------- | -------------------------------------------------------- |
| 8453 → 42161 | disputes                   | `0x88fAa01842E32beA05b167C679443009c3891183` on Base     | `0x7Be1C881942D196D5A5Fd258F6957E1E138aaF46` on Arbitrum |
| 42161 → 8453 | rulings, creation failures | `0xD0375320591ff87797CEb03CBeE80C82fD61BC77` on Arbitrum | `0x8eF6a2C992fCAA06C9E4e08399fad407CAB2eDBF` on Base     |

These are `getYaho(8453, 42161)`, `getYaru(8453, 42161)`, `getYaho(42161, 8453)` and `getYaru(42161, 8453)` of SDK 0.1.0;
print them from the SDK if it changes (`cd contracts && node -e 'const s=require("@kleros/veashi-sdk");
console.log(s.getYaho(8453,42161), s.getYaru(8453,42161), s.getYaho(42161,8453), s.getYaru(42161,8453))'`).

Verify execution on the destination, not delivery: adapter hashes merely stored mean the bridges worked, not that
anything happened.

- Dispute leg executed: the HomeGateway emitted `DisputeReceived` and `getReceivedDispute(<disputeHash>)` shows a
  non-zero `receivedAt`. The delivery only records the dispute: the bot's `dispute:base-arbitrum:home` loop then calls
  `createReceivedDispute`, the HomeGateway emits `CrossChainDisputeIncoming` and the ruler `DisputeCreation`,
  `getReceivedDispute` shows `created = true`, and the HomeGateway's balance dropped by the case cost.
- Ruling leg executed: the ForeignGateway emitted `RulingReceived` (`CreationFailureReceived` for a creation failure)
  and `disputeHashtoDisputeData(<disputeHash>)` shows `ruled = true`. The bot's `dispute:base-arbitrum:foreign` loop
  then calls `executeRuling`: the ForeignGateway emits `Ruling` and the Lightbulb `LightbulbSwitched` (for a creation
  failure, `DisputeCreationFailed`, the Lightbulb's `LightbulbRequestFailed`, and the refund is pending).

While the executor is down the bot sees fees arriving on Base and reporter balances dropping (dispatch happens on Base
when the dispute is relayed), but no dispute delivered, no HomeGateway capacity drop and therefore no refill. The
`dispute:base-arbitrum` observation counts the disputes per stage: `awaiting-delivery` growing means the executor is
not running; disputes left `received` (or `waiting-funds`) mean the bot is not creating them, and its notifications
say why.

### 10.8 Funding

1. HomeGateway: a plain ETH transfer to its `receive()` (no calldata). For production, fund it to the target,
   `targetCases × referenceCaseCostEth` = 600 × 0.00000039 = 0.000234 ETH: `cast send --rpc-url $ARBITRUM_RPC $H
--value 0.000234ether` from any account. For the refill test fund it below low water instead (10.13, step 3). Each
   dispute the bot creates pays the ruler its `arbitrationCost` (0.00000039 ETH) from this balance. With too little,
   `createReceivedDispute` reverts `InsufficientFunds`: the delivered dispute waits (`waiting-funds`, one warning), the
   refill aims at what the waiting disputes need, and past the creation timeout a critical is raised daily. The bot
   never fails a dispute for want of funds, but `sendCreationFailure` is permissionless: past the creation timeout
   anyone may fail a dispute still waiting, so fund the HomeGateway before then. The refill reacts only when
   `referenceCaseCostEth` is set and the ForeignGateway has fees to sweep; otherwise fund it by hand at the warning.
2. Reporters: a plain ETH transfer to each of the six (their `receive()`), up to `targetMessages × costPerMessage`
   (10.4: 0.001, 0.0018 and 0.0003 ETH on Base; 0.00168, 0.00176 and 0.00162 ETH on Arbitrum). The recorded balances
   (10.3) already cover the low waters. The bot keeps them topped up afterwards; read 10.9 and 10.10 first.
3. The bot's gas on both chains: the bot EOA on Base and on Arbitrum, at least `gas.minimumReserveWei` (0.0002 ETH,
   a warning floor only: one bot transaction costs under 0.00001 ETH on either chain) plus a few transactions
   (section 5).

### 10.9 Risks of the pre-audit reporters

The SDK 0.1.0 reporters and adapters are the build without the audit fixes (accepted): their prefunded
balance can be spent by anyone through Yaho (any caller can dispatch through them) and they have no withdraw. Every
wei sent to a reporter is exposed until it is spent; keep balances at the small targets of 10.4: at most 0.0018 ETH on
a Base route, about 0.002-0.003 ETH on an Arbitrum route (their top-ups must be large enough for
LI.FI). Moving to the audited reporters needs no new gateways: the governor can replace a reporter
(`setOracleReporter`), add new oracles on both gateways in the same order (`addOracle`), move the default selection to
them (`setDefaultOracles`) and then disable the old ones (`setOracleEnabled`, refused for an oracle in the default
selection), and change Yaho and Yaru (`changeYaho`, `changeYaru`). Each dispute keeps the oracle selection it was
created with (a snapshot), but its messages go through the reporters and the Yaho set when they are dispatched, and
are accepted only from the Yaru set when they are delivered. So call `changeYaho` and `changeYaru` only when no
dispute is open on either gateway, none between its relay on Base and the delivery of its ruling or creation failure
back on Base (the contracts' condition, not enforced on-chain): a message the old Yaru still executes is rejected
(`onMessage` reverts `YaruOnly`), and one not yet dispatched goes through the new Yaho, which the other chain's Yaru
and the oracles' reporters must already accept. Mute a reporter (`setOracleReporter` with the zero address) only
while every open dispute's other oracles still meet its threshold: a message dispatched while it is muted has no
copy on that oracle, and one left short of its threshold never arrives and cannot be dispatched again. A re-run of the
deploy steps then fails its read-back (10.5).

### 10.10 Per-route drain exposure and how to stop funding a route

With the thresholds of 10.4:

- A refill near low water costs about `(targetMessages − lowWaterMessages) × costPerMessage`: 7 × 0.0001 = 0.0007 ETH
  (Base CCIP), 7 × 0.00018 = 0.00126 ETH (Base LayerZero), 7 × 0.00003 = 0.00021 ETH (Base Axelar); 18 × 0.00007 =
  0.00126 ETH, 8 × 0.00016 = 0.00128 ETH and 40 × 0.00003 = 0.0012 ETH on the Arbitrum routes (one minimum top-up).
- A fully drained reporter costs `targetMessages × costPerMessage`: 0.001, 0.0018 and 0.0003 ETH on Base, 0.00168,
  0.00176 and 0.00162 ETH on Arbitrum.
- Repeated drains have **no cumulative cap**: someone dispatching through a reporter over and over makes the bot refill
  it every time it falls under low water.

To stop funding one route, remove its `costPerMessage` from `reporter.routes.<route>` in `config/mainnet.json` (or
from `src/mainnet/parameters.ts` and regenerate) and restart the bot: once the updated configuration is loaded the
route is suspended (`reporter:<route>:suspended`, critical) and nothing new is sent to it. Disputes keep dispatching
through it while it is in the default selection, so a drained, unfunded reporter then reverts every dispute creation;
to take a bridge out of service change the default selection on the ForeignGateway (`setDefaultOracles`, governor).

### 10.11 Prices: two families

The generated configuration requires both enabled families, Chainlink (ETH/USD and USDC/USD on Base and Arbitrum,
one family) and CoinGecko, for every price (`rates.minSources` 2). One provider outage therefore stops
rate updates (`price-unavailable`, then `price-unavailable-critical` after 6 h) instead of publishing a single-source
price; the contract keeps the last rate meanwhile. The bot adds no band of its own: the ForeignGateway's
`keeperMaxChangeBps` (5 % per step, one step per `keeperCooldown`) is the only limit on a step. `minSources` 2 is the
operator's accepted choice until a third family exists.

**Arbitrum ETH/USD and `price-unavailable`.** Its `freshnessSeconds` is 3600 but the feed only
guarantees its 86400 s heartbeat (it updates on price deviation), so in a quiet hour it is stale. A stale Arbitrum
ETH/USD is dropped: the Chainlink family still counts through Base ETH/USD and nothing pauses. `price-unavailable`
needs both Chainlink ETH/USD feeds stale, or CoinGecko down (a key or quota problem). When both Chainlink ETH/USD feeds
are stale at once it is a known intermittent pause of the test, not a bot fault: rate updates and the oracle baseline
checks of LI.FI transfers (refills, Arbitrum top-ups) wait until a feed updates. A `price-unavailable` whose detail
names CoinGecko, or one that lasts, is a real problem: check `COINGECKO_API_KEY` and its quota first.

### 10.12 Start the bot

```sh
cd bots/gateway-balancer
# The configuration, from the deploy output and the SDK; validated before it is written; never commit it.
yarn workspace @kleros/gateway-balancer-bot exec tsx src/mainnet/cli.ts          # writes config/mainnet.json
export GATEWAY_BALANCER_CONFIG=config/mainnet.json
yarn workspace @kleros/gateway-balancer-bot status          # no key needed: checks the file
set -a; . ./.env; set +a                                   # BALANCER_PRIVATE_KEY, RPC URLs, COINGECKO_API_KEY
yarn workspace @kleros/gateway-balancer-bot reconcile
BALANCER_ADDRESS=0x… yarn workspace @kleros/gateway-balancer-bot lifi-probe    # the LI.FI launch gate, below
yarn workspace @kleros/gateway-balancer-bot start
```

The generated file enables the pair's dispute lane: `dispute.pairs.base-arbitrum` is `enabled` with `homeStartBlock`
the `receipt.blockNumber` of `contracts/deployments/arbitrum/VeashiHomeGateway.json` (the proxy's own deployment
block, which hardhat-deploy keeps across upgrades), every other field at its default (`src/dispute/README.md`). When
the record has no receipt, or the HomeGateway comes from `--home-gateway`, pass `--home-start-block <block>` from the
explorer: without a block the generator refuses to write the file (`--check` still prints one with the lane off).
With a recorded receipt the flag may only move the start earlier: a later block is refused, as the `DisputeReceived`
logs before it would never be scanned. The generated file is for the two-step gateways of 10.5 and always enables the
lane. Generated from one-step `0.8.0` records instead, the lane stays off with one unsupported-version critical, and
the refill (which owes no refunds on a `0.8.0` pair), reporter funding and rate updates go on as before: there that
critical is expected and needs no action. A mixed pair (one gateway `0.8.0`, the other not) holds the refill's sweep
as well (section 8).

In Docker, mount the file over the configuration path:
`docker compose run --rm -v "$PWD/config/mainnet.json:/app/bots/gateway-balancer/config/config.json:ro" gateway-balancer reconcile`
(and the same `-v` for `up` through a local compose override).

**LI.FI launch gate, before `start`.** Run `lifi-probe` for the route classes (quote only, never
signs) and compare each verdict with the configuration: Base ETH → Arbitrum ETH and Base USDC → Arbitrum ETH must be
`APPROVED` with tools from `allowedTools` (`layerswap` or `gasZipBridge`, plus `feeCollection`); Base USDC → Base ETH is
the deferred same-chain path and nothing depends on it: no exchange is allowlisted (`allowExchanges=none`), so expect
`NO ROUTE`, or a `REJECTED` the bot would never sign (an unlisted exchange such as `okx`, which the guard's 1-wei
minReturn check rejects anyway); section 4's "every class `APPROVED`" does not apply to it here. The
probe's requests are steered (`allowBridges=layerswap,gasZipBridge&allowExchanges=none`) to the allowlisted tools the
calldata guard decodes, so it only checks that those tools still quote and pass the policy;
it cannot discover a new tool. A `REJECTED` for any other reason (a new depository, fee wallet or contract) is a stop:
review it before `start`. Adding a tool means decoding it in the guard (`src/lifi/calldata.ts`) first, then adding it to
`LIFI_ALLOWLISTS` after review and regenerating; never widen allowlists automatically.

**`status` preflight before the first `requestSwitch`**: all six `reporter:*` routes must show an
accepted preflight: no `reporter:<route>:preflight-unavailable` and no `reporter:<route>:suspended:*`. A persistent
`preflight-unavailable` on a route means the deployed reporter does not answer the bot's preflight as expected
(`src/reporter/README.md`); do not launch with it, because the next dispatch through that route may revert the
dispute creation. Also check `gas:8453` and `gas:42161` with `low: false`, `capacity:base-arbitrum`, a `price:*`
observation for ETH and USDC, `dispute:base-arbitrum` with `versionGate.status` `supported` (ForeignGateway `0.9.0`,
HomeGateway `0.9.3`) and nothing `parked` or in `attention`, and `refund:base-arbitrum` with `status` `ok` (the sweep is
not held).

### 10.13 Test scenarios (watched, in order)

The point of the test is the bot's bridging and swapping: the refill (withdraw on Base, LI.FI to Arbitrum, deposit)
and the reporter top-ups. Case counts are in hundreds (10.4): one case is 0.00000039 ETH, so 100 cases are 0.000039
ETH.

1. **Fees in.** `cast send --rpc-url $BASE_RPC $L "requestSwitch()" --value 0.00057039ether` (the
   `arbitrationCost`; any excess is refunded), then once with USDC: approve exactly `arbitrationCost(extraData, USDC)`
   (about 1.425 USDC) to the Lightbulb and call `requestSwitchWithToken(address)`. `availableFees(0x0)` and
   `availableFees(USDC)` on the ForeignGateway show the fees split into juror fees (0.00000039 ETH per case) and
   bridging fees (0.00057 ETH, or 1.425 USDC, per case); `status` shows them. A Lightbulb case pays almost only
   bridging fees: juror fees for a refill come from the seed (step 2).
2. **Seed the juror fees.** One overpaid direct `createDispute` from the deployer credits
   everything above the bridging cost of the default oracles to juror fees:

   ```sh
   # ETH: juror credit 0.00072 - 0.00057 = 0.00015 ETH, above the 0.0001 ETH economic minimum (the smallest GasZip
   # transfer quoted live); it also credits 0.00057 ETH to the native bridging pool, which funds the reporter top-ups.
   VEASHI_SEED_AMOUNT_ETH=0.00072 \
     yarn workspace @kleros/kleros-v2-contracts hardhat run --network base scripts/veashi/seedJurorFees.ts
   # USDC, for the swapping test: juror credit 10 - 1.425 = 8.575 USDC (at least 5 USDC); exact-amount approval first.
   VEASHI_SEED_TOKEN=usdc VEASHI_SEED_AMOUNT_USDC=10 \
     yarn workspace @kleros/kleros-v2-contracts hardhat run --network base scripts/veashi/seedJurorFees.ts
   ```

   The rule: **seed ≥ bridgingCost(default oracles) + economic minimum**, i.e. at least 0.00067 ETH or about 6.425
   USDC at 2500 USDC per ETH. The script refuses less, refuses more than 0.01 ETH or 20 USDC, refuses any network but
   `base`, takes its amount only from the environment, and prints the local dispute id and `availableFees(token)`.
   **Never relay a seeded dispute** (`relayDispute`): its creator is the deployer's EOA, so its ruling would come back
   to an EOA, and `executeRuling` would revert forever on Base (it calls `rule` on the EOA), after the reporters paid
   for both legs; the bot gives it up after `executeRuling.maxAttempts` attempts. Only its creator can relay it (the
   dispute hash includes the creator), and the script never does.

3. **Make the refill fire.** Seed first (step 2), then bring the HomeGateway's balance below low water (300 cases,
   0.000117 ETH) in one of two ways:

   - fund the HomeGateway below low water, e.g. 0.00005 ETH (about 128 cases), instead of the target (production
     funding goes to the 0.000234 ETH target, 10.8); the 0.00015 ETH seed then lifts it to about 0.0002 ETH, above
     low water; or
   - temporarily **raise** `refill.pairs.base-arbitrum.lowWaterCases` in `config/mainnet.json` (with `targetCases`
     above it) until low water exceeds the HomeGateway's balance: at the 0.000234 ETH target, `lowWaterCases` 700 and
     `targetCases` 1000. Restart the bot.

   Watch `status`: the refill claims and withdraws the juror fees on Base, sends them through LI.FI to Arbitrum ETH
   (LayerSwap or GasZip for ETH; LayerSwap for USDC, the swapping test), verifies the arrival and deposits on the
   HomeGateway (section 7, step 5). Then restore the configuration (regenerate it with `src/mainnet/cli.ts`) and restart.
   Same-chain USDC→ETH conversion on Base is currently rejected by the guard's 1-wei minReturn check and deferred;
   **the USDC swapping test is the Base USDC→Arbitrum ETH refill through LayerSwap**. With `okx` not
   allowlisted the bot asks LI.FI for no exchange, so the same-chain class quotes `NO ROUTE` (10.12).

4. **Dispute leg.** The executor delivers a relayed Lightbulb dispute (`DisputeReceived`; `requestSwitch` relays its
   dispute itself), then the bot creates it (`createReceivedDispute`, `dispute:base-arbitrum:home`): the ruler has a
   new dispute, the HomeGateway's balance dropped by 0.00000039 ETH.
5. **Reporter funding, Base routes.** Each relayed dispute made every Base reporter dispatch. Check each Base
   reporter's balance against its `lowWaterMessages` first (`cast balance`, 10.3, divided by its `costPerMessage`):
   the recorded Base LayerZero reporter holds 0.000676 ETH, about 3.75 messages at 0.00018 against a low water of 3;
   each relayed dispute spends its quote (0.000116 ETH), leaving about 3.11 messages after the first relayed dispute
   and about 2.47 after the second, below low water. From then on the bot claims native bridging fees and funds it
   (`reporter:base->arbitrum:lz` back to the target). Let the bot fund every Base route that is below low water before
   step 6: the routes share the pool. Cheapest instead: force the Base Axelar route, the same way as step 6. At its
   recorded 0.000976 ETH (32.5 messages at 0.00003) set `base->arbitrum:axelar` `lowWaterMessages` 33 and
   `targetMessages` 36; the bot then sends it about 0.0001 ETH (36 × 0.00003 − 0.000976), a same-chain transfer.
6. **Force a top-up on an Arbitrum route** (the LI.FI leg of reporter funding). An Arbitrum route only falls below its
   low water after many rulings, so force one:
   - The pool: `cast call --rpc-url $BASE_RPC $F "availableFees(address)(uint256,uint256,uint256)" 0x0000000000000000000000000000000000000000`;
     its third value, `bridgingFees`, must hold at least that route's minimum top-up. Each ETH-paid dispute with the
     default oracles (the seed script or the UI) credits `bridgingCost(default oracles)`, 0.00057 ETH, to it; three
     credit 0.00171 ETH, enough for one minimum top-up (CCIP 18 × 0.00007 = 0.00126 ETH, LayerZero 8 × 0.00016 =
     0.00128 ETH, Axelar 40 × 0.00003 = 0.0012 ETH). USDC-paid disputes credit the USDC bridging pool, not the native
     one, and do not count toward this recipe. Repeat the ETH seed if needed, within the script's guards.
   - In `config/mainnet.json`, set the route's `lowWaterMessages` above `balance / costPerMessage` and its
     `targetMessages` to `lowWaterMessages + minTopUpMessages`. For `arbitrum->base:ccip` at its recorded 0.00102 ETH
     (14.59 messages at 0.00007): `lowWaterMessages` 15, `targetMessages` 33. Restart the bot.
   - It funds the route only when `availableFees(0x0).bridgingFees` holds at least the route's minimum top-up and no
     other route of the pair is below its low water or has an open funding operation: they share the pool, each
     getting a share in proportion to its shortfall. Then it claims the need (33 × 0.00007 − 0.00102 ≈ 0.00129 ETH),
     withdraws it on Base, bridges it through LI.FI to Arbitrum ETH and sends it to the reporter.
   - Raising only `lowWaterMessages` defers (`top-up of … is under the economic minimum`): the target stays at 24
     messages, so the gap to it (24 × 0.00007 − 0.00102 ≈ 0.00066 ETH) is under the 0.00126 ETH minimum top-up.
   - Cheapest: `arbitrum->base:axelar` at its recorded 0.001165 ETH (38.8 messages at 0.00003): `lowWaterMessages` 39,
     `minTopUpMessages` 4 (0.00012 ETH, above the 0.0001 ETH economic minimum) and `targetMessages` 43. The bot then
     bridges about 0.000125 ETH (43 × 0.00003 − 0.001165) through LI.FI (GasZip). One ETH-paid dispute's 0.00057 ETH
     of bridging fees covers it and the Base Axelar top-up of step 5.
   - Restore the configuration (regenerate) and restart.
7. **Ruling leg.** The ruler (the deployer) rules on Arbitrum. `<homeDisputeID>` is the ruler's dispute id, the
   `_arbitratorDisputeID` of the HomeGateway's `CrossChainDisputeIncoming` (not the Base dispute id):

   ```sh
   cast send --rpc-url $ARBITRUM_RPC --ledger $R "executeRuling(uint256,uint256,bool,bool)" <homeDisputeID> 1 false false
   ```

   (`--ledger`, or `--account <keystore name>` for a Foundry keystore; never a key on the command line.) The switch
   UI, in its own repository (`kleros/veashi-switch`), can send the ruling from a browser wallet instead; its README
   describes how. Use the UI when the deployer's account is in a browser wallet; use `cast` when it is a hardware
   wallet or keystore outside the browser, or when the UI stalls. The HomeGateway dispatches through the three
   Arbitrum reporters; after the executor the ForeignGateway shows `ruled = true`, then the bot executes the ruling
   (`executeRuling`, `dispute:base-arbitrum:foreign`) and the Lightbulb is on (`lightbulbIsOn(<requester>)`).
   `execute(<homeDisputeID>, 0)` on the ruler pays the case fee to the ruler.

8. **Restart drill.** Stop the bot while an operation is open (`status`: `operations.open`), start it again:
   `reconcile` resolves the in-flight transactions and the operation resumes without a second transfer.

**The switch UI on mainnet.** The UI lives in its own repository, `kleros/veashi-switch`, not in this one. Build its
mainnet bundle, with its `mainnet.json` made from this deploy output (`contracts/deployments/{base,arbitrum}`), as its
README describes; this runbook does not describe the UI.

After the first ruling leg succeeded, and only then, hand governance over (each is irreversible):
`changeGovernor(<new>)` on the ForeignGateway (Base), the HomeGateway and the KlerosCoreRuler (Arbitrum), and
`changeRuler(<HomeGateway>, <new ruler>)` on the KlerosCoreRuler for the ruling role. The keeper stays the bot's EOA.
