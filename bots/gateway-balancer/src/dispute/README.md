# Dispute lane (`src/dispute`)

Services the two-step Veashi gateways' permissionless dispute steps for each enabled pair:

- `HomeGateway.createReceivedDispute(message)` once a dispute's message is delivered on the home chain;
- `HomeGateway.sendCreationFailure(hash)` for a dispute past its creation timeout whose final create reverts for a
  decoded reason other than funds or a bot fault, and only then (the creation-failure rule, below);
- `ForeignGateway.executeRuling(foreignId)` once its ruling (or creation failure) is back on the foreign chain.

Hashi message execution (`Yaru.executeMessages`) is not the bot's job: an external relayer delivers both legs,
the creation failure included.

Two loops per pair share one `DisputeLane` (`loop.ts`):

| Loop                     | Chain   | Does                                                                                                                      |
| ------------------------ | ------- | ------------------------------------------------------------------------------------------------------------------------- |
| `dispute:<pair>:foreign` | foreign | the ID probe (the work index), follows relay / ruling / execution / refund, reorg resets, `executeRuling`                 |
| `dispute:<pair>:home`    | home    | the `DisputeReceived` scan (stores messages), follows delivery / creation, `createReceivedDispute`, `sendCreationFailure` |

The interval is the scheduler's, by loop kind: `platform.schedule.intervalsMs.dispute` (else the default interval),
or per loop id. Each loop sends at most `maxSubmitsPerTick` new transactions per tick: a submit holds the
process-wide tick for up to the executor's `waitMs`.

## Configuration (`dispute` section)

`"dispute": {}` (or no section) is valid: no pair is serviced, no loop is built, nothing touches a chain. A pair is
serviced only when listed under `pairs` with `enabled: true`; a listed id that is not a topology pair is a
configuration error. `example-config.json` is a complete section (every default spelled out, pairs disabled);
`config/example.json` lists both example pairs disabled. `homeStartBlock` has no default and is left out of both: set
it to the HomeGateway's deployment block when enabling a pair (enabling without it is a configuration error). Unknown
fields are errors.

| Field                                           | Default                 | Meaning                                                                                                                                                                                                                         |
| ----------------------------------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `supportedGatewayVersions`                      | `["0.9.0"]`             | The version gate: both gateways' `version()` must be one of these (the HomeGateway's may also be one of `supportedHomeGatewayVersions`), or the pair's lane stays off.                                                          |
| `supportedHomeGatewayVersions`                  | `["0.9.3"]`             | Versions accepted from the HomeGateway only. The 0.9.3 HomeGateway differs from the 0.9.0 one only in the events of a dispute creation, so it pairs with the 0.9.0 ForeignGateway; a ForeignGateway answering 0.9.3 is refused. |
| `versionRecheckMs`                              | `3600000`               | How long a supported answer holds before both versions are read again (also read before every `sendCreationFailure`).                                                                                                           |
| `pairs.<id>.enabled`                            | `false`                 | Service this pair.                                                                                                                                                                                                              |
| `pairs.<id>.homeStartBlock`                     | (required when enabled) | First home block the scan reads: the HomeGateway's deployment block. Later loses earlier messages (`no-message`).                                                                                                               |
| `pairs.<id>.logChunkBlocks`                     | `10000`                 | Blocks per `getLogs` call (providers cap the range).                                                                                                                                                                            |
| `pairs.<id>.confirmations`                      | each chain's            | Depth of the scan and the probe (the head counts as one).                                                                                                                                                                       |
| `pairs.<id>.maxProbePerTick`                    | `25`                    | New foreign IDs probed per tick.                                                                                                                                                                                                |
| `pairs.<id>.maxReadsPerTick`                    | `50`                    | Rows read, and `getLogs` chunks scanned, per tick and loop (round robin over the due rows).                                                                                                                                     |
| `pairs.<id>.maxSubmitsPerTick`                  | `1`                     | New transactions per tick and loop.                                                                                                                                                                                             |
| `pairs.<id>.stallAlertMs`                       | `3600000`               | A dispute delivered and neither created nor failed this long after `receivedAt`, or ruled and not executed this long after the lane first saw it ruled, is listed in the pair's warning (below).                                |
| `pairs.<id>.gasCaps.createReceivedDispute`      | `3000000`               | Soft and hard gas cap of the call (below).                                                                                                                                                                                      |
| `pairs.<id>.gasCaps.executeRuling`              | `1000000`               | Same.                                                                                                                                                                                                                           |
| `pairs.<id>.gasCaps.sendCreationFailure`        | `3000000`               | Same.                                                                                                                                                                                                                           |
| `pairs.<id>.executeRuling.maxAttempts`          | `5`                     | Reverting `executeRuling` attempts before it is given up.                                                                                                                                                                       |
| `pairs.<id>.executeRuling.arbitrables`          | `"any"`                 | Or a list of arbitrable addresses: only those are executed, received creation failures included (below).                                                                                                                        |
| `pairs.<id>.executeRuling.recheckMs`            | `21600000`              | How often a given-up execution, a parked or refund-owed row, or a ruled row of an arbitrable off the allowlist is read again.                                                                                                   |
| `pairs.<id>.creationFailure.lightClientOracles` | `[]`                    | Oracle IDs that carry a creation failure with no home reporter (a light client): creation-failure guard b counts them.                                                                                                          |
| `pairs.<id>.creationFailure.marginSeconds`      | `300`                   | The chain is asked whether the timeout passed from this long before it by the bot's clock (below).                                                                                                                              |
| `pairs.<id>.backoff.initialMs` / `maxMs`        | `60000` / `3600000`     | Wait after a reverting attempt, doubling per attempt; also the wait after an over-cap skip, a refusal before signing, or a held creation failure, and between two searches for a delivery the scan missed (below).              |
| `pairs.<id>.backoff.warnAfterAttempts`          | `3`                     | Reverting creates, or creation failures, of one dispute before one warning (never for `executeRuling`, see `maxAttempts`).                                                                                                      |

## Discovery and storage

- **Probe (work index).** `ForeignGateway.disputeIDtoHash(id)` from ID 1, no gaps, read with
  `disputeHashtoDisputeData`, `receivedRulings` and `pendingRefunds` at one confirmed block (`head - confirmations +
1`). The first ID with no hash stops the tick; the next ID is the `probe` cursor in the journal. Each dispute gets one
  row in the `disputes` table. The refill's refund reserve uses this cursor as its index, and the same depth to
  confirm what it no longer reads: while `disputeIDtoHash(cursor)` is not zero at the refill's block, the pair sweeps
  nothing (`src/refill/README.md`).
- **Scan (payload).** `DisputeReceived` logs from `homeStartBlock` (the `home-log` cursor afterwards) up to the
  confirmed home block, in `logChunkBlocks` chunks. The exact `abi.encode(DisputeMessage)` bytes and the log locator
  (block, transaction, log index) are stored on the row, in a column the journal's redactor never touches (an
  `https://` `templateUri` survives), once the ForeignGateway shows the dispute relayed: for a row not relayed yet a
  fresh `disputeHashtoDisputeData` read decides, and not relayed there is an **unknown delivery** (below). A log
  whose hash has no row:
  - relayed on the foreign chain: the probe is behind; the scan stops at that block and reads it again next tick
    (moving on would lose the message), unless the row of that dispute's foreign ID holds another hash (a reorg: the
    row starts over and takes the message);
  - not relayed: an **unknown delivery**, below.
- **A delivery the scan missed.** A load-balanced home RPC may answer the head from a current backend and `getLogs`
  from one that lags it, which returns the range only up to its own head, with no error: the scan then moves past a
  `DisputeReceived` it never read. The lane finds it from the rows and the chain, so a restart finds it too: a
  received row (`receivedAt` set, neither created nor failed) with no stored message, while the block before the
  `home-log` cursor is later than `receivedAt`, the time of the delivery's block (strictly later: several blocks may
  share one second, and one of the delivery's own second may still be ahead of the cursor). It finds the first block
  of that time by a binary search over block timestamps (`ChainClient.getBlockTimestamp`) from `homeStartBlock`,
  moves the scan back there (never forward, never before `homeStartBlock`), and the scan reads the log again; one
  warning per dispute. One timestamp read per tick while such a row is due a search, and one search per tick, for
  the earliest delivery. A dispute is searched for again `backoff.initialMs` after a search, and `backoff.maxMs`
  after one that moved the scan back or found no block of its time, so a backend that keeps lagging cannot keep the
  scan reading the same blocks. A delivery before `homeStartBlock` has no block of its time from there: it is left
  waiting as `no-message`, with no warning. When the node does not know the block before the cursor (its block reads
  lag the head as well), the lane steps back from it in doubling steps, up to 1,024 blocks, to the nearest block it
  knows and compares that block's time instead. A block the search meets that the node does not know (null), or a read
  that fails, moves nothing.
- **Before any create**, `HomeDisputeGateway.createTx` checks the stored bytes on the exact calldata:
  `keccak256(abi.encode(argument)) == getReceivedDispute(hash).messageHash` and the dispute hash recomputed from the
  argument equals the row's. On a failure the lane fetches the log again by its locator once: a log that is gone
  (reorg) clears the message and moves the scan back to its block; a log still failing the checks **parks** the
  dispute with a critical ("bot bug"). The bot never sends the creation failure for it.
- **Reorgs.** A row whose ID now holds another hash is reset (`resetDispute`) to the new dispute, with a warning; one
  whose ID has no hash at the head is kept, with one warning (`lastClass` `hash-missing`), and read again after the
  backoff. The foreign loop checks every row it follows; the home loop checks `disputeIDtoHash` before every create,
  so it never pays for a dispute the ForeignGateway no longer has, and on every visit of a row whose operation is in
  attention. While the row's operation is in attention the journal refuses the reset: the move is recorded
  (`lastClass` `reorged`) with one warning naming the operation, and the row is reset, with the warning above, once
  the operator closes the operation (`close-operation`).

## Stages

`stage.ts` derives the stage from the row's chain facts, plus three conclusions only the lane draws:

`not-relayed` → `awaiting-delivery` → `received` (`waiting-funds`, `failure-due`) → `created` (or
`creation-failed`) → `ruled` → `done` (or `refund-owed`); `parked` when the lane stopped servicing a call.
`waiting-funds` wins over `failure-due` (a dispute short of funds past its deadline stays `waiting-funds`, with the
overdue critical). Both are left only on proof: `waiting-funds` when a create pre-simulation passes, the court reverts
the create with a decoded reason, or the dispute moves on; `failure-due` when the chain says the timeout has not passed,
or the dispute is created or failed. An outcome that proves nothing (an RPC error, a refusal before signing, a recheck,
a revert with no data) keeps the stage, the demand and the alert state. A park ends by itself when the chain moves past
its call (someone created or executed it). A creation failure parked by guard b (`parkedReason` `failure: ...`) is
visited again every `recheckMs`: the create is tried first, and a create that passes leaves the park.

## Calls

Each call is **read, pre-simulated, capped, then submitted**:

1. Read the state; if the call's effect is already there (or the other call's), the row moves on: done by state.
2. Pre-simulate with `ChainClient.estimateGas` from the bot's EOA (writes nothing).
3. **Soft cap:** `estimate * (100 + gasLimitBufferPercent) / 100` (rounded up, the executor's own formula) above
   the call's cap is not sent: `over-soft-cap`, one warning per dispute and call (when that call's last outcome was
   not already over a cap), retried after `backoff.initialMs`, no attempt counted.
4. Only then one **operation per attempt** (`dispute-creation`, `ruling-execution`, `creation-failure`; scope
   `gas:<chainId>`, value 0)
   is recorded and linked to the row, and submitted with key `op:<operationId>:step:<action>:a<n>` (`<action>`:
   `create`, `execute` or `failure`) and
   `maxGas = cap` (the **hard cap**: the executor refuses above it with `gas-cap:` after its own estimate). A key that
   produced `failed` is never reused: a retry is a new operation. `request.gas` is never set.

Outcomes go through `classify.ts`, against a state read: the one made after the outcome, or for a passing
pre-simulation the one made just before it:

| Outcome                                                     | Lane                                                                                                                                                                                                    |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| confirmed, or the state shows it done                       | operation `completed`; the row moves on; the receipt's `gasUsed × effectiveGasPrice` is booked on the row                                                                                               |
| pending                                                     | the same key is resolved next tick                                                                                                                                                                      |
| replaced / unknown                                          | operation `attention` with one warning; nothing more is sent for that dispute, its state is still read, and the row closes once the chain shows it done                                                 |
| pre-simulation RPC error (no revert data)                   | no operation is recorded; tried again next tick, no attempt counted                                                                                                                                     |
| `aborted:` / `gas-reserve:` refusal                         | operation `failed`; one warning per dispute and call (when that call's last outcome was not already a refusal), retried after `backoff.initialMs` under a new operation and key, no attempt counted     |
| unproven failure (no revert bytes, no refusal prefix)       | operation `failed`; retried next tick under a new operation and key, no attempt counted, no warning                                                                                                     |
| `gas-cap:` refusal (the executor's estimate above `maxGas`) | operation `failed`; as the soft cap: one warning per dispute and call (when that call's last outcome was not already over a cap), retried after `backoff.initialMs` under a new key, no attempt counted |
| reverts (mined or simulated)                                | attempt counted, exponential backoff                                                                                                                                                                    |
| `InsufficientFunds` on create                               | `waiting-funds` (below)                                                                                                                                                                                 |
| `UnexpectedMessage`, the message checks still failing       | `parked`, one critical                                                                                                                                                                                  |
| a selector the state contradicts                            | read again without counting, at most 5 times in a row, then counted as a revert with one warning                                                                                                        |
| no state read, or a state lagging an outcome                | read again without counting; after 5 in a row, with growing waits (the backoff), one warning                                                                                                            |

The lane marks nothing else `attention`. "Someone else did it" is decided by the state, never by a revert selector:
a race lost before the pre-simulation, between it and the executor's simulation, or in the same block all end
as `done-elsewhere`, with no notification. Another account's effect moves a row out of its leg for good, so it is
believed only once it holds at the confirmed block (`head - confirmations + 1`, as the scan and the probe read): until
then the row keeps its stage with `lastClass` `unconfirmed`, nothing is sent (the head says it is done), and it is read
again next tick; a reorg that drops that transaction lets the bot create or execute it. The bot's own confirmed
transaction needs no such check (the executor waited for its confirmations). The gas is booked from the receipt exactly once: the operation is closed
first, then one row write books the gas and unlinks it; a crash in between is finished on the next tick from the
closed operation the row still points at.

A dispute has at most one call in flight at home: no create while a creation-failure operation of it is open or in
attention, and no failure while a create operation is. The home loop sweeps both kinds after a crash.

**`executeRuling`:** any arbitrable of the pair (or the `arbitrables` allowlist). After `maxAttempts`
reverting attempts the dispute is parked as "the arbitrable reverts", with one warning, and read again every
`recheckMs` in case someone else executes it.

The allowlist applies to every `executeRuling`, a received creation failure's included: that call runs the
arbitrable's `onDisputeCreationFailed` and is the only call that makes the refund claimable (`pendingRefunds`). A row
of an arbitrable off the list is kept at `ruled` with `lastClass` `not-allowlisted`, read again every `recheckMs`, with
no notification; anyone else may execute it. For a creation failure, the refill keeps the refund held back as set (ii)
until `refund.holdDays` release it (one info notification), so with an allowlist set, a refund of an arbitrable off it
depends on someone else's `executeRuling`.

## Funds and the deadline

- **Waiting for funds.** A create reverting `InsufficientFunds(required, available)` puts the dispute in
  `waiting-funds` and retries it every tick, with no time limit. The pair's observation publishes
  `waitingFunds {count, demandWei, oldest, pastDeadline}` (`demandWei`: the sum of `required` over the waiting
  disputes); the refill reads it as published, while the pair's lane is enabled, and triggers below
  `max(lowWater, demandWei)` (`src/refill/README.md`). One warning when disputes start waiting; while any waiting dispute is past its
  creation timeout, a critical, raised again daily. The bot never fails a dispute for want of funds, though past its
  creation timeout anyone else may (`sendCreationFailure` is permissionless). A dispute leaves `waiting-funds`
  only when funds no longer block it: a create pre-simulation passes (even if the executor then refuses to sign), the
  court reverts the create with a decoded reason, or the dispute moves on. A tick that proves nothing (an RPC error,
  a recheck, a revert with no data) keeps it
  waiting with the same demand and `oldest`, and repeats no alert.
- **`failure-due`.** From `marginSeconds` before `receivedAt + creationTimeout` by the bot's clock (`creationTimeout`
  read live each tick), the lane asks the chain: a read-only simulation of `sendCreationFailure` from the bot's EOA,
  which reverts `CreationTimeoutNotPassed` before the deadline. Past it on chain time, a create that does not land
  marks the dispute `failure-due` (counted in the observation), and the creation failure below decides what follows.
  Every revert of `sendCreationFailure` before its timeout check carries data, so one with no data (or data that does
  not decode) comes from the dispatch after it, a bridge reporter short of its fee for instance: it counts as passed
  once the bot clock is past the deadline too (a node that strips revert data would otherwise fool it). An RPC error
  proves nothing, and a `failure-due` dispute stays `failure-due`.

## Creation failure

This is the only path to `sendCreationFailure`. Past the deadline on chain time, every visit makes the **final create
attempt** first (pre-simulated from the bot's EOA, the stored message checked as in "Discovery and storage"): if it
passes, the create is sent; a decoded `DisputeAlreadyCreated` or `CreationFailureAlreadySent` is settled by state.

| Final create attempt                                                                                                                                     | Lane                                                                                                          |
| -------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `InsufficientFunds`                                                                                                                                      | `waiting-funds`, never failed: the overdue critical, daily                                                    |
| `UnexpectedMessage`, or the message checks still failing after a re-fetch                                                                                | `parked`, one critical ("bot bug"), never failed                                                              |
| any other decoded reason: a HomeGateway or custom error the ABI does not name, `Error(string)`, `Panic`, `DisputeDoesNotExist` with the dispute received | **qualifies**: the guards, then the failure                                                                   |
| no or malformed revert data, an RPC error, an `aborted:` / `gas-reserve:` / `gas-cap:` refusal, a soft-cap skip, no stored message                       | **never qualifies**: retried as usual, `failure-due` stays, one critical per dispute ("cannot be failed yet") |

A qualifying create revert is acted on only from a fresh pre-simulation in the same visit: a create transaction of the
bot that reverts on chain (a receipt carries no revert data) counts its attempt and backs off, with no critical, and
the next visit's final attempt decides. Then the **guards**, in order:

- **a.** No create operation of the dispute is open or in attention. Otherwise held. While the row's own create
  operation is in attention, nothing is sent and no final attempt is made, but its state and the deadline are
  still read: past the deadline the row is `failure-due` and held by guard a, keeping `lastClass` `attention` and
  closing by state as any attention row does.
- **b.** Of the dispute's `oracleIDs`, those whose home `oracles(id).outboundReporter` is not zero, plus those listed
  in `creationFailure.lightClientOracles`, reach the dispute's threshold: Yaho skips a muted reporter, so a failure
  sent with fewer could never verify on the foreign chain. Otherwise the dispute is **parked** with one critical and
  visited again every `executeRuling.recheckMs` (create first, then the guards).
- **c.** Every home reporter route of the pair (`topology.routes` on its home chain) whose reporter serves one of those
  oracles is ready by the reporter lane's observation `reporter:<routeId>`: observed, not suspended, balance known and
  not below `lowWater`. Otherwise held. A reporter no route serves is outside the reporter lane and is not checked
  here; the failure's pre-simulation still stops a dispatch its reporter cannot pay for (it reverts the whole call).
- **d.** The ForeignGateway shows the dispute relayed under its foreign ID: the same fresh read that tells an unknown
  delivery. Otherwise held.

A held failure keeps the dispute `failure-due` (`lastClass` `failure-guard-<a|c|d>`), with one warning per dispute and
guard, and is tried again after `backoff.initialMs`, the create first. While any dispute is held (guard b
included), the pair raises a critical, again daily while any dispute past its deadline is neither created nor failed.
Once guards a to d all pass, the dispute is no longer held by any guard (`failureHeld` shows `guard` null and the
critical no longer lists it), whatever the gate and the failure's pre-simulation say next; a guard that holds it
again later lists it again, with no second warning. Then the **version gate is read again** (below); then the
failure is pre-simulated, soft-capped, and submitted as one `creation-failure` operation per attempt under key
`op:<operationId>:step:failure:a<n>` with `maxGas` = its cap, and settled like any call: a create that lands first
(anyone's) ends it `moot` by state (the other call won), a replaced or unknown transaction is `attention`. Once
`creationFailed` shows at home the row is `creation-failed`; the foreign loop follows it, and when the relayer
delivers the failure (`CreationFailureReceived`) it executes the ruling: the arbitrable's
`onDisputeCreationFailed` runs and `pendingRefunds` is set (`refund-owed`).

## Version gate

On the first tick, each gateway's `version()` must be accepted from it: the ForeignGateway's in
`supportedGatewayVersions`, the HomeGateway's in it or in `supportedHomeGatewayVersions`. By default that is the 0.9.0
ForeignGateway with the 0.9.3 or 0.9.0 HomeGateway, nothing else. A one-step `0.8.0` gateway pairs only with another
`0.8.0` one, whatever the lists accept. Of the HomeGateway's events the lane reads only
`DisputeReceived`, which carries the whole message in both versions. A supported answer holds for
`versionRecheckMs` (bot clock), then both are read again; they are also read just before every `sendCreationFailure`,
so a gateway upgraded in place is caught before a failure goes out. Unsupported: the pair's two loops return
`suspended` for the rest of the process, with one critical (not repeated across restarts while the answer is the
same); the reporter lane goes on as before, and so does the refill on the one-step `0.8.0` pair only (any other
unsupported answer holds the pair's sweep, below). Unreadable (an RPC error): at the start of a tick, the tick
fails; read just before a failure, the tick stops there as `deferred`, with nothing more for the pair. Either way the
gate is read again, with no notification. The refill's refund reserve
reads both versions itself on every reading (`0.8.0` reads 0, any other unsupported or unreadable version fails
closed; `src/refill/README.md`).

## Unknown deliveries

A `DisputeReceived` for a dispute the ForeignGateway has not relayed (`relayed == false` on a fresh read: a hash
with no foreign dispute, or a dispute the probe found but its arbitrable has not relayed) passed the oracle threshold
without coming from the ForeignGateway. One critical per hash (remembered in the home observation, so restarts do
not repeat it); its bytes are not stored, so the bot creates nothing from it.

Unknown is a state predicate: once a row for that hash shows the dispute relayed (the foreign read that judged it
lagged, or the delivery came before the relay), the home loop moves the scan back to the delivery's block, stores the
delivered message and services the dispute as usual, with one warning naming both cases. The bot cannot tell them
apart from chain state; a forged delivery made before the relay is then created from its own bytes (see the limits).

## Reads that keep failing, disputes that stop moving

A tick's status says little about the pair: the rows it serviced, or found nothing to do for, end it `acted`,
`deferred` or `idle` while a read the lane cannot work without keeps failing, and a call retried with no attempt
counted (a pre-simulation RPC error, a transaction that stays pending) raises no notification of its own. Two alerts
watch the pair instead:

- **A scan or probe that keeps failing.** When the home `DisputeReceived` scan (with the re-read of unknown
  deliveries), or the foreign probe, has failed at every try for `platform.schedule.failingAfterMs` from the first
  failure of the streak, the lane holds the liveness problem `dispute:<pair>:scan` or `dispute:<pair>:probe`
  (`/healthz` answers 503) and sends a critical with the last error, again at every failed try (one dedup key per
  pair, read and streak, so the notifier lets it through once per dedup window). The first try that succeeds clears
  both, with one info. A provider that caps `eth_getLogs` below `logChunkBlocks` refuses every chunk, and its error
  may not say so: lower `logChunkBlocks` to its cap. A lane the version gate turns off drops its problems. When no
  row is due, the same failure also ends the tick `failed`, so the scheduler's critical for the loop comes as well.
- **Disputes that stop moving.** Every tick lists, whatever holds them, the disputes delivered on the home chain
  (`receivedAt` set) and neither created nor failed `stallAlertMs` after `receivedAt`, and those ruled on the foreign
  chain and not executed `stallAlertMs` after the lane first saw them ruled. While any is listed, the pair raises one
  warning naming each (foreign ID, stage, class): again at once when a dispute the last one did not list joins the
  list, else daily, each under its own key (the lane keeps what it sent in memory, so a restart sends it again);
  `dispute:<pair>` shows them under `stalled`, and health's `status` is `attention` (HTTP 200: a restart would not
  move them). The class is the row's `lastClass`, or `pending` (its transaction is not final) and `attention` while
  an operation of it is linked. Left out, as the bot does not service them on purpose: a parked row (a create whose
  message fails the checks, a creation failure that could never verify, an execution given up: each raised its own
  notification and is listed under `parked`), a ruled row of an arbitrable off `executeRuling.arbitrables`, and
  every row while the lane is off.

Both are kept in memory: after a restart a failing read counts from its next failure, and a ruled dispute from the
first tick that sees it ruled. A delivered dispute counts from `receivedAt`, a chain fact, so a restart changes
nothing for it.

## Observations

| Key                   | Value                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dispute:<pair>`      | `versionGate`, `disputes`, `stages` (count per stage), `waitingFunds`, `failureDue`, `failureHeld` (first 20: `{foreignId, guard, since}`), `noMessage`, `overCap` (soft cap or `gas-cap:`), `attention`, `inFlight`, `parked` (first 20: `{foreignId, reason}`), `unknownDeliveries` (criticals raised), `stalled` (disputes that stopped moving: `count`, and the first 20 as `{foreignId, stage, lastClass, lastError, since}`), `cursors` |
| `dispute:<pair>:home` | the home loop's memory: waiting disputes `{requiredWei, since, pastDeadline}`, the waiting and overdue alert state, disputes past their deadline not yet failed `{since, guard, reason, notified}` and the held alert state, unknown deliveries (count, the last 50 not yet relayed: hash and block), deliveries the scan missed while their message is missing (by hash: `{foreignId, nextSearchAt, warned}`), the last scanned range        |

Health groups them under `dispute`.

## Notifications and operator actions

| Severity | When                                                                                                   | Once per                                       |
| -------- | ------------------------------------------------------------------------------------------------------ | ---------------------------------------------- |
| critical | unsupported gateway version                                                                            | answer (persisted)                             |
| critical | the home log scan, or the foreign probe, failing for `platform.schedule.failingAfterMs`                | streak (in memory), again per dedup window     |
| critical | unknown delivery                                                                                       | hash (persisted)                               |
| critical | dispute parked: the message fails the message checks, or `UnexpectedMessage`                           | dispute and call                               |
| critical | disputes past their deadline still waiting for funds                                                   | day, while it lasts (persisted)                |
| critical | a creation failure parked: too few oracles could carry it (guard b)                                    | dispute (persisted)                            |
| critical | disputes past their deadline whose creation failure a guard holds                                      | day, while it lasts (persisted)                |
| critical | a dispute past its deadline whose final create never qualifies                                         | dispute (persisted)                            |
| warning  | disputes start waiting for funds                                                                       | transition (persisted)                         |
| warning  | a transaction replaced or unknown: its operation is in attention                                       | operation                                      |
| warning  | a call over its gas cap (the soft cap, or the executor's `gas-cap:`)                                   | transition of that call (dispute and call)     |
| warning  | a call refused before signing (`aborted:`, `gas-reserve:`)                                             | transition of that call (dispute and call)     |
| warning  | a creation failure held by guard a, c or d                                                             | dispute and guard (persisted)                  |
| warning  | a create or creation failure reverting `warnAfterAttempts` times                                       | dispute and call                               |
| warning  | `executeRuling` given up                                                                               | dispute                                        |
| warning  | an outcome the lane cannot conclude (a selector the state contradicts, no state read, a lagging state) | streak (in memory)                             |
| warning  | disputes delivered and neither created nor failed, or ruled and not executed, for `stallAlertMs`       | a dispute joining the list, else daily         |
| warning  | an unknown delivery whose dispute now shows relayed                                                    | hash                                           |
| warning  | a delivery the log scan missed (the home RPC's `getLogs` answered short): the scan moves back          | hash, while its message is missing (persisted) |
| warning  | a followed dispute missing from, or changed on, the ForeignGateway                                     | transition / new hash                          |
| warning  | a dispute changed on the ForeignGateway while its operation is in attention (reset once it is closed)  | new hash                                       |
| info     | a scan or probe whose critical went out succeeds again                                                 | streak                                         |

All go through the platform notifier, which deduplicates by `dedupKey` within its window.

## Measured gas

On one Anvil (`dispute.anvil.test.ts`), KlerosCoreRuler as the court (manual mode; automatic mode for the failure,
whose create it reverts), two oracles with threshold 2 and a ReporterMock each, the GatewayLightbulb as the arbitrable;
every figure is a receipt's `gasUsed`:

| Call                    | Gas used           | Default cap | Headroom with the 20% buffer |
| ----------------------- | ------------------ | ----------- | ---------------------------- |
| `createReceivedDispute` | 221,539 to 224,339 | 3,000,000   | about 11x                    |
| `executeRuling`         | 116,307            | 1,000,000   | about 7x                     |
| `sendCreationFailure`   | 172,520            | 3,000,000   | about 14x                    |

KlerosCore with a dispute kit costs more than the ruler, and a real arbitrable's `rule` may cost more than the
lightbulb's; on Arbitrum the gas units also carry the L1 calldata. Measure on the target court before lowering a cap.

## Tests

- `stage.test.ts`, `config.test.ts`: the stage table, the defaults and the examples.
- `loop.test.ts`: the lane over the fakes (probe, scan, races, refusals and their backoff, pending, crash recovery,
  attention, reorgs, message re-fetch and park, waiting for funds, `failure-due`, caps, give-up, rechecks, allowlist,
  version gate and its recheck); the creation failure: every qualify and never-qualify row (a race selector the
  state contradicts included), a final create that another account's create or failure beats, guards a to d (the
  bot's own create in attention too), the held guard cleared once a to d pass, waiting for funds past the deadline, a
  create racing the failure, one call in flight both ways (pending operations, and an unlinked operation in attention),
  a replaced or unknown failure, the `isFinal` gate on a replaced or unknown outcome of either call, the failure's
  `warnAfterAttempts` warning and crash sweep, a failure simulation that says the timeout has not passed, refusal and
  cap warnings once per dispute and call, and malformed revert data in the deadline inference; a delivery the scan
  missed (a `getLogs` backend cut short at the delivery's block, a restart, a backend that keeps lagging, a delivery
  the scan has not reached or of the same second as its last block, one before `homeStartBlock`, a node that does not
  know a block or fails a read); a scan or probe failing past the platform's threshold while the ticks do not fail (the
  critical, the liveness problem, the info, a success that starts the count again, the lane turned off); disputes that
  stop moving (an `eth_estimateGas` transport error, a pending transaction, a ruled dispute across a restart, and an
  arbitrable off the allowlist and a parked row left out).
- `blockSearch.test.ts`: the search for the first block at or after a time (blocks sharing a timestamp, a time
  before or after the range, the number of reads, a node that does not know a block, a failed read).
- `dispute.anvil.test.ts`: end to end on one Anvil, deployed as `contracts/deploy/03-veashi-mock.ts` does, with
  the test as the Yaru relayer (`YaruMock.executeMessages`) and the real executor, chain client and SQLite journal:
  the ruling path to a switched lightbulb, races, `InsufficientFunds`, a reverting arbitrable, the creation failure
  past the timeout on chain time (sent, relayed, executed: `onDisputeCreationFailed` and `pendingRefunds`),
  `InsufficientFunds` past the timeout (never failed, created once funded), an unknown delivery, a delivery a
  lagging `getLogs` backend left out (read again and created), and the ledger audit.

## Limits of this version

- A dispute whose foreign ID is re-mined with another dispute _before_ its delivery is reset only when the new
  dispute's message is scanned; until then it waits as `awaiting-delivery`.
- The recheck streak counter is in memory: a restart starts it over.
- An unsupported version answer stops the pair's lane until the next start, even if the gateway is upgraded again
  to a supported version.
- Each `aborted:` or `gas-reserve:` refusal (the EOA short, for instance) still leaves one `failed` operation per
  `backoff.initialMs` until it clears (the executor itself notifies the gas reserve).
- Guard c reads only the reporter routes in `topology.routes` on the pair's home chain; a reporter outside the
  reporter lane is not checked (the failure's pre-simulation still catches a dispatch that reverts). A failure parked
  by guard b is read again only every `executeRuling.recheckMs`.
- A delivery is unknown only while the ForeignGateway shows the dispute not relayed. A delivery forged before the relay
  (it needs the oracle threshold, and the hash does not cover `templateId`, `templateUri` or `externalDisputeID`) is
  created from its own bytes once the dispute is relayed, after the critical and a warning. Only the last 50 unknown
  deliveries are followed for that.
- The lane writes no ledger entries: its gas is paid from the EOA's float, as for rate updates (scope `gas:<chainId>`),
  and booked per dispute on the row.
- The failing scan and probe streaks, and the time a dispute was first seen ruled, are in memory: a restart starts them
  over. A pair disabled while disputes are listed as stopped keeps its last `dispute:<pair>`, and health its
  `attention`, as no loop of it runs to write a new one.
- A delivery the scan missed is noticed only once the home loop has read the row's `receivedAt` (the tick after the
  delivery's first visit). While the home RPC keeps answering `getLogs` short, each miss can hold the dispute back by
  up to `backoff.maxMs`. A delivery before `homeStartBlock` is never read.
