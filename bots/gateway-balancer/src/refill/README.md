# Refill lane: HomeGateway refills

One loop per gateway pair (`refill:<pairId>`). When a HomeGateway's available native ETH is **strictly below**
`max(lowWaterCases × referenceCaseCostEth, demandWei)` (the HomeGateway's demand, below), the loop sweeps the pair's
ForeignGateway **arbitration** balance of every collected asset (Base: ETH and USDC), less the refunds the
ForeignGateway owes (below), moves it to the home chain as native ETH through an approved LI.FI route (`src/lifi`),
and deposits exactly what arrived. Bridging fees are never touched: they belong to the reporter lane.

Code: `planner.ts` (pure trigger and sweep decision), `loop.ts` (the journaled operation), `refunds.ts` (the refund
hold-back), `config.ts` (the `refill` and `refund` sections' schemas). The gateway adapters are in `src/gateway`
(the refund reserve in `src/gateway/refundReserve.ts`); the gateway ABIs are generated from the contract sources into
`src/contracts/abi.ts` (`src/gateway/abi/` holds only WETH's `withdraw`).

## Refund hold-back

A dispute the home chain could not create is refunded to its arbitrable by `ForeignGateway.claimRefund`, from the
same juror fees the refill sweeps: `claimRefund` reverts `InsufficientFees` once they are gone, while `withdrawFees`
checks only the totals. So every tick, before anything else, the loop reads the **refund reserve**
(`RefundReserve.owed(pair, asset, atBlock)`, its own port: `ForeignGatewayTreasury.balances()`, which the reporter
lane reads, is unchanged) for each collected asset, at the block `balances()` stamped. It owes the `feesForJurors` of
every indexed dispute of that fee token in one of three sets, from chain reads only:

1. **executed, not claimed**: `pendingRefunds(id) != 0`;
2. **failure received, not executed**: `receivedRulings(id).creationFailed` and not `executed`;
3. **failure sent, not received**: `getReceivedDispute(hash).creationFailed` on the home chain and
   `disputeHashtoDisputeData(hash).ruled` still false on the foreign chain.

A dispute only past its creation timeout (no failure sent yet) is not owed: the refill must stay able to fund its
creation. The foreign reads (the index check, `availableFees(token)`, each dispute) are all at that one block; the
home reads of set 3 at one home block (the same block on a one-chain pair, else one home head read after the foreign
reads). The index is the dispute lane's `probe` cursor: foreign IDs 1 to the cursor, with no gaps. An ID that reads
zero at the block owes nothing by itself and blocks nothing. The rows only give `owedSince`.

- **Probe caught up.** When `disputeIDtoHash(cursor)` is not zero at the block, a dispute exists that the probe has not
  indexed ("refund index behind"): the loop sweeps nothing this tick and fails nothing. The probe is the pair's
  `dispute:<pair>:foreign` loop, so the dispute lane must be enabled for a two-step pair to sweep at all once its first
  dispute exists (a warning at once when it is off; after an hour behind when it is on).
- **Fail closed only at planning and at the claim.** Any reading that is not usable (the index behind, an
  unsupported or unreadable version, a read error) blocks the pair's planning (no new operation; `deferred`, or
  `failed` for a read error so the scheduler backs off) and makes an open operation's claim step wait, and its
  withdrawal too while nothing is submitted under the withdrawal's key (its amount was sized against an earlier
  tick's hold-back; a withdrawal never signed is not in flight). The claim and the key stay, and the next usable
  reading checks it. A withdrawal with a record under its key, the transfer and the deposit of open operations go on.
- **Hold-back.** The sweep base is `arbitration` as `balances()` reads it (at the latest block), or the reserve's
  `jurorFees` at its own block when that is lower (a load-balanced RPC may answer `latest` from a node behind that
  block). Planning sweeps `base − held − open claims` per asset; the claim step claims against `base − held` of the
  same tick; and before a withdrawal is first submitted under its key (right after the claim, on the retry after an
  `aborted:` refusal, or on a resume after a crash), it is checked against the same tick's
  `base − held − the open claims of other operations`. An item that no longer fits is skipped and its claim released
  (the next operation sweeps what the hold-back leaves), so an operation planned or claimed before a refund became owed
  cannot take it. A withdrawal with a record under its key (signed, in flight or settled) is resolved as before, never
  re-checked, even while the reserve cannot be read; one with no record waits for a usable reading, never goes on
  unchecked.
- **Aging.** `owedSince` on the dispute row is the bot-clock time the refill first saw the refund owed (set once, never
  reset by an update; a row that is missing or holds another hash gets none, and its refund stays held). After
  `refund.holdDays` days the refund is **released**: it no longer holds the sweep back, with one info notification
  naming the dispute. A released refund may then be swept, and its `claimRefund` reverts until new fees arrive.
- **Underfunded.** When the held (unreleased) refunds exceed `availableFees(token).jurorFees` at the block, a critical
  names `contracts/scripts/veashi/seedJurorFees.ts`; it is raised again daily while it lasts.
- **Versions.** Both gateways' `version()` is read on every reading. Both `0.8.0` (the one-step pair, no refund
  path, even when listed as supported): nothing is owed. Any other version that the dispute lane's version gate does
  not accept (`dispute.supportedGatewayVersions`, and `dispute.supportedHomeGatewayVersions` for the HomeGateway; a
  `0.8.0` gateway paired with another version, even when both are listed), or no version: no sweep for the pair, and
  one warning. `version()` unreadable: the same, its own warning.

- **Read errors.** A reading that throws (an RPC error, a broken read) is logged each tick and recorded
  (`status: "error"`, the message in `detail`); once every reading has thrown for an hour, one warning, again only
  after a reading succeeds.

The notifications that fire once (a release, the version, index and read-error warnings, the daily critical) keep their
state in the `refund:<pair>` and `refund:<pair>:<symbol>` observations, so a restart repeats none of them. The four
"holds its sweep" warnings are raised only for a pair that can sweep (`enabled`, with a `referenceCaseCostEth`): for
one that only records observations, `refund:<pair>` still shows the block and its reason, with no warning.

**Reads per tick.** For each collected asset: both versions, the index check and `availableFees` (4). Each indexed
dispute costs its hash and data reads, plus one hash read at the probe's depth (`atBlock − confirmations + 1`, the
dispute lane's `confirmations`, else the foreign chain's), until that depth confirms its ID, hash and fee data, which
the contract never changes. From then on a dispute of another fee token costs nothing, and one of the asset costs its
data read plus its ruling and refund reads (or one home read while it is not ruled). Once a state that never owes again
(a ruling, or its refund claimed) is also confirmed at that depth (up to three reads there), the dispute costs nothing.
So the reads follow the disputes that may still owe a refund, not every dispute ever created. What is confirmed is kept
in memory as it is learned: a reading that fails midway still shortens the next one, and the first readings after a
restart read every indexed dispute again. Like the probe, this assumes no reorg deeper than `confirmations`. The RPC
must answer block-tagged `eth_call` at the head and `confirmations − 1` blocks back for as long as a reading takes.

## HomeGateway demand

When the dispute lane cannot create a dispute because the HomeGateway is short (`InsufficientFunds`), it publishes
`waitingFunds.demandWei` (the sum of `required` over the waiting disputes) in its `dispute:<pair>` observation. The
refill reads it as published, never recomputed, and only while the pair's dispute lane is enabled (the observation
outlives a lane switched off). It triggers when `availableNative < max(lowWater, demandWei)` and aims at
`max(target, demandWei + (target − lowWater))`: at least the demand plus the margin a normal refill keeps above its
trigger. The demand never stands in for `referenceCaseCostEth` (the launch gate) and never overrides the hold-back.

## One refill operation

Each refill is one journal operation (`kind: "refill"`), at most one open per pair. For each swept asset in turn:

1. `claim`: `Ledger.claim` on `fg:<pair>:arbitration:<chainId>:<asset>` against the sweep base just read less the
   refunds held back (see Refund hold-back); it waits while the refund reserve cannot be read.
2. `withdraw`: the ForeignGateway's privileged withdrawal of the arbitration category to the bot EOA
   (key `op:<id>:step:withdraw-<i>`), checked against the hold-back first while nothing is submitted under the key
   (and waiting, like the claim, while the refund reserve cannot be read).
   On confirmation the claim is settled and `arbitration:<pair>` is credited on the foreign chain (`eoa`).
3. `transfer`: `Transfers.run` with one allocation on `arbitration:<pair>`; `Transfers` owns every ledger move
   from there (`eoa` → `in-transit` → home-chain `eoa`) and unwraps WETH.
4. `deposit`: exactly the `receivedByScope` amount persisted in the step payload, as native ETH
   (key `op:<id>:step:deposit-<i>`). Never "the whole holding".

The operation completes once every asset is deposited (or skipped). Ledger writes are bracketed by step markers
(`withdraw:crediting`, `deposit:debiting`, `deposit:crediting`): a restart that finds a marker sets the operation to
`attention` instead of guessing, so a crash leaves money untracked, never counted twice. A confirmed deposit writes
the `deposit:recorded` marker (with `deposited` and the next item) before its `deposit` spend row: a restart there
warns that the row may be missing and moves on, never writing the row or counting the deposit twice. A `failed`
deposit is credited back only when the journal's record under its key is `failed` with no signed bytes or hash;
anything else is `attention`.

A `failed` deposit (never signed, `gas-reserve` refusals for want of operator gas included) is credited back and
retried on a later tick under `op:<id>:step:deposit-<i>:<attempt>` until it goes (top up the EOA's gas on that chain).
A `failed` withdrawal (a contract rejection in the simulation, such as a stale balance after another withdrawal, or a
`gas-reserve` refusal) releases its claim and skips the asset; the next operation re-reads the balances and sweeps it
again. A withdrawal whose `failed.error` starts with `aborted:` (the executor stopped before signing on shutdown or
an expired wait budget) is not a rejection: it keeps its claim and is retried on the next tick under
`op:<id>:step:withdraw-<i>:<attempt+1>`, with no skip, no notification and no suspension. The deposit and the
`Transfers` steps already retry every unsigned failure that way, so an `aborted:` one costs nothing beyond its key.
A `replaced`, `reverted` or `unknown` deposit or withdrawal is `attention`, never a retry.

## Configuration (`refill` section)

`"refill": {}` parses. See `example-config.json`.

| Field                            | Default                           | Meaning                                                                                                                                                                                                                                                   |
| -------------------------------- | --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `referenceCaseCostEth`           | none                              | ETH per reference case (three jurors). **Launch gate**: a pair without it never refills; its loop only records observations.                                                                                                                              |
| `lowWaterCases`                  | 20                                | Trigger strictly below this many cases of available native ETH.                                                                                                                                                                                           |
| `targetCases`                    | 100                               | Nominal capacity. A sweep expected to stay under the target is a _partial refill_: it proceeds and notifies. While the HomeGateway's demand is higher than low water, the target is raised to `demandWei + (target − lowWater)` (see HomeGateway demand). |
| `economicMinimums`               | `{ "ETH": "0.002", "USDC": "5" }` | Per collected-asset symbol, whole units: smaller withdrawable amounts are deferred.                                                                                                                                                                       |
| `depositMethod`                  | `"nativeTransfer"`                | The only accepted value: the HomeGateway is funded by a plain native transfer to its `receive()` (it has no deposit function). Any other value is a configuration error.                                                                                  |
| `maxAmbiguousDeferrals`          | 10                                | An ambiguous transfer deferral (`insufficient-holding:` or an unrecognised reason) is retried at most this many consecutive times, then the operation is `attention`.                                                                                     |
| `ambiguousDeferralMaxAgeSeconds` | 3600                              | ...or for at most this long after the first such deferral, whichever comes first.                                                                                                                                                                         |
| `pairs.<pairId>`                 | `{}`                              | Per-pair overrides of every field above, plus `enabled` (default `true`).                                                                                                                                                                                 |

## Configuration (`refund` section)

`"refund": {}` (or no section) parses to the defaults.

| Field      | Default | Meaning                                                                                                                             |
| ---------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `holdDays` | 30      | Whole days an owed refund is held back from the sweep after the bot first saw it owed; then it is released (one info notification). |

## Observations

Recorded every tick: `capacity:<pair>` (available native, low-water, `demandWei`, the effective `trigger`, target,
cases, reference cost) and `withdrawable:<pair>:<symbol>` (total, arbitration and bridging balance of the
ForeignGateway, as `balances()` reads it, plus `refundsOwed` and `refundsReleased`, null when the reserve could not be
read). `refund:<pair>` holds whether the sweep is held and why (`status`, `reason`) and the warning state;
`refund:<pair>:<symbol>` the reading (`status`, `atBlock`, `homeBlock`, `jurorFees`, `owed`, `released`, `held`,
`underfunded`, the first 20 refunds with their set, `owedSince` and `releasesAt`). Health groups them under `refund`.
`suspended:refill:<pair>` holds the loop's suspension (`active`, `kind`, `reason`, `since`).

## Suspension

The loop suspends itself (initiates nothing new, keeps advancing its open operation, returns `suspended` only once
nothing is open) when:

- a refill operation of the pair is in `attention`; the suspension clears once none is left;
- `Transfers` reports a LI.FI policy violation (a `policy-rejected: …` deferral when the transfer starts, or an
  in-progress step `policy-rejected: …` when a requote of an open transfer is rejected). The open operation keeps
  retrying the transfer every tick; the suspension clears on its own as soon as a later quote of that transfer passes
  the policy (the transfer moves to `approve`, `send` or later: a daily limit whose window rolled, a budget or fee
  rejection after the market moved, prices back). It also clears when the `lifi` or `refill` configuration changes.
  A restart with the same configuration clears nothing by itself.

## Transfer deferrals

`Transfers` deferral reasons carry one of five codes (`src/lifi/README.md`); the loop decides by prefix:

| Code                                              | Handling                                                                                                                                             |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `no-route:`                                       | warning (once per operation and asset), retried every tick                                                                                           |
| `policy-rejected:`                                | policy suspension (above), retried every tick                                                                                                        |
| `price-unavailable:`                              | warning (once per operation), retried every tick, never `attention` by count                                                                         |
| `insufficient-holding:` or an unrecognised reason | warning (once per operation and asset), retried; `attention` after `maxAmbiguousDeferrals` consecutive deferrals or `ambiguousDeferralMaxAgeSeconds` |
| `allocations-mismatch:`                           | `attention` at once (a programming error)                                                                                                            |

A LI.FI request that throws (an HTTP error other than "no route", a 30 s `ports.fetch` timeout) when a transfer is
first quoted is not a deferral: the tick fails and the scheduler backs off; the operation stays at `transfer` and the
next tick retries. A requote of an open transfer maps the same error to an `awaiting-route:` step instead.

## Notifications and operator actions

| Notification                                                                                                              | Severity                                                                       | Operator action                                                                                                                                                                                                                                                                                        |
| ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Refill <pair> needs attention`                                                                                           | critical                                                                       | Inspect the operation's transactions and holdings (`status`), settle the funds by hand (where they are: foreign EOA, in transit, home EOA), then mark the operation resolved in the journal. The loop stays suspended until no refill operation of the pair is in attention.                           |
| `Refill <pair> suspended`                                                                                                 | critical                                                                       | For a policy violation: run `lifi-probe` and review the violation. A transient one (daily limit, budget, fee, prices) clears on its own once a later quote passes; otherwise adjust the `lifi` allowlists or limits and restart, only if the route is acceptable. For attention operations: see above. |
| `Refill <pair> resumed`                                                                                                   | info                                                                           | None.                                                                                                                                                                                                                                                                                                  |
| `Partial refill of HomeGateway <pair>`                                                                                    | warning                                                                        | None required; the bot refills what the ForeignGateway holds. Top up the HomeGateway manually if cases run short. The body gives the target in wei and cases, and names the HomeGateway's demand when it raised the target.                                                                            |
| `HomeGateway <pair> below low water, nothing to sweep` (`below its demand` when the HomeGateway's demand set the trigger) | warning (daily)                                                                | None unless cases keep draining; the sweep starts as soon as arbitration fees accumulate. The body names the demand and the refunds held back.                                                                                                                                                         |
| `Refund of dispute #<id> of <pair> released to the sweep`                                                                 | info (once per refund)                                                         | None, unless the refund must stay payable: then have the arbitrable claim it before the next sweep.                                                                                                                                                                                                    |
| `Owed refunds of <pair> exceed its <symbol> juror fees`                                                                   | critical (daily while it lasts)                                                | Add juror fees to the ForeignGateway: an overpaid dispute that is never relayed adds them (`contracts/scripts/veashi/seedJurorFees.ts`).                                                                                                                                                               |
| `Refill <pair> holds its sweep: unsupported gateway version`                                                              | warning (once until it reads again)                                            | Point the pair at gateways of a supported version, or at the one-step 0.8.0 pair, whose reserve is 0.                                                                                                                                                                                                  |
| `Refill <pair> holds its sweep: gateway version unreadable`                                                               | warning (once until it reads again)                                            | Check the RPCs of the pair's chains.                                                                                                                                                                                                                                                                   |
| `Refill <pair> holds its sweep: the refund index is behind`                                                               | warning (once until it reads again)                                            | Enable `dispute.pairs.<pair>` when the lane is off; when it is on and an hour behind, check its `dispute:<pair>:foreign` loop.                                                                                                                                                                         |
| `Refill <pair> holds its sweep: the refund reserve cannot be read`                                                        | warning (once every reading has thrown for an hour; once until it reads again) | Check the RPCs of the pair's chains (block-tagged `eth_call` at the head and a few blocks back); the error is in the `refund:<pair>:<symbol>` observation and the logs.                                                                                                                                |
| `No approved LI.FI route for <asset> -> ETH (<pair>)`                                                                     | warning (once per operation and asset)                                         | Run `lifi-probe` for that route class; approve a route in the `lifi` allowlists if one is acceptable. The withdrawn funds wait in the EOA under `arbitration:<pair>`.                                                                                                                                  |
| `Refill <pair> waits for prices`                                                                                          | warning (once per operation)                                                   | Check the price providers (`price:*` observations in `status`); nothing to do once they recover, the transfer is retried every tick.                                                                                                                                                                   |
| `Refill <pair>: transfer deferred`                                                                                        | warning (once per operation and asset)                                         | The ledger holds less under `arbitration:<pair>` on the foreign chain than the withdrawn amount (typically after a crash inside a ledger bracket). Compare the holding with the EOA balance; the operation goes to `attention` after the configured bound.                                             |
| `Refill <pair>: deposit spend row may be missing`                                                                         | warning (once per operation)                                                   | None for the funds: the deposit is confirmed and counted. The `deposit` spend history may lack that one row (deposit statistics under-report it).                                                                                                                                                      |
| `Refill <pair>: deposit exceeds the holding`                                                                              | warning                                                                        | Reconcile `arbitration:<pair>` with the EOA's home-chain balance; the deposit is retried every tick.                                                                                                                                                                                                   |
| `HomeGateway <pair> refilled`                                                                                             | info                                                                           | None.                                                                                                                                                                                                                                                                                                  |

A transfer's own warnings (a delivery not yet visible in the EOA balance, a transfer waiting for the inbound slot of
its destination chain and asset, a pending transfer past its timeout) and its `attention` reasons (for example
`unverified delivery: …`, when an ERC20 delivery never showed in the EOA's token balance and nothing was credited)
are documented in `src/lifi/README.md`; a transfer in `attention` makes the refill operation `attention`.
