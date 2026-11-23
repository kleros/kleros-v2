# Dispute lane (`src/dispute`)

Services the two-step Veashi gateways' permissionless dispute steps for each enabled pair:

- `HomeGateway.createReceivedDispute(message)` once a dispute's message is delivered on the home chain;
- `ForeignGateway.executeRuling(foreignId)` once its ruling (or creation failure) is back on the foreign chain.

`sendCreationFailure` is **not sent in this version** (SPEC S9 adds it): a dispute whose creation timeout passed on
chain time while its create keeps failing is only marked `failure-due` and reported. Hashi message execution
(`Yaru.executeMessages`) is not the bot's job (D-C): an external relayer delivers both legs.

Two loops per pair share one `DisputeLane` (`loop.ts`):

| Loop                     | Chain   | Does                                                                                                   |
| ------------------------ | ------- | ------------------------------------------------------------------------------------------------------ |
| `dispute:<pair>:foreign` | foreign | the ID probe (the work index), follows relay / ruling / execution / refund, reorg resets, `executeRuling` |
| `dispute:<pair>:home`    | home    | the `DisputeReceived` scan (stores messages), follows delivery / creation, `createReceivedDispute`, `failure-due` |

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

| Field                                         | Default     | Meaning                                                                                                                        |
| --------------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `supportedGatewayVersions`                    | `["0.9.0"]` | R2: both gateways' `version()` must be one of these, or the pair's lane stays off.                                             |
| `pairs.<id>.enabled`                          | `false`     | Service this pair.                                                                                                             |
| `pairs.<id>.homeStartBlock`                   | (required when enabled) | First home block the scan reads: the HomeGateway's deployment block. Later loses earlier messages (`no-message`). |
| `pairs.<id>.logChunkBlocks`                   | `10000`     | Blocks per `getLogs` call (providers cap the range).                                                                           |
| `pairs.<id>.confirmations`                    | each chain's | Depth of the scan and the probe (the head counts as one).                                                                     |
| `pairs.<id>.maxProbePerTick`                  | `25`        | New foreign IDs probed per tick.                                                                                               |
| `pairs.<id>.maxReadsPerTick`                  | `50`        | Rows read, and `getLogs` chunks scanned, per tick and loop (round robin over the due rows).                                     |
| `pairs.<id>.maxSubmitsPerTick`                | `1`         | New transactions per tick and loop.                                                                                            |
| `pairs.<id>.gasCaps.createReceivedDispute`    | `3000000`   | Soft and hard gas cap of the call (R5, below).                                                                                 |
| `pairs.<id>.gasCaps.executeRuling`            | `1000000`   | Same.                                                                                                                          |
| `pairs.<id>.gasCaps.sendCreationFailure`      | `3000000`   | Same (used by S9).                                                                                                             |
| `pairs.<id>.executeRuling.maxAttempts`        | `5`         | Reverting `executeRuling` attempts before it is given up (R8).                                                                 |
| `pairs.<id>.executeRuling.arbitrables`        | `"any"`     | Or a list of arbitrable addresses: only those are executed (D-D).                                                              |
| `pairs.<id>.executeRuling.recheckMs`          | `21600000`  | How often a given-up execution (and a parked or refund-owed row) is read again.                                                |
| `pairs.<id>.creationFailure.lightClientOracles` | `[]`      | For S9 (R7 guard b).                                                                                                           |
| `pairs.<id>.creationFailure.marginSeconds`    | `300`       | The chain is asked whether the timeout passed from this long before it by the bot's clock (below).                            |
| `pairs.<id>.backoff.initialMs` / `maxMs`      | `60000` / `3600000` | Wait after a reverting attempt, doubling per attempt; also the wait after an over-cap skip (soft or hard cap).         |
| `pairs.<id>.backoff.warnAfterAttempts`        | `3`         | Reverting creates of one dispute before one warning.                                                                           |

## Discovery and storage (R1)

- **Probe (work index).** `ForeignGateway.disputeIDtoHash(id)` from ID 1, no gaps, read with
  `disputeHashtoDisputeData`, `receivedRulings` and `pendingRefunds` at one confirmed block (`head - confirmations +
  1`). The first ID with no hash stops the tick; the next ID is the `probe` cursor in the journal. Each dispute gets one
  row in the `disputes` table. The refill's refund reserve (R9) uses this cursor as its index, and the same depth to
  confirm what it no longer reads: while `disputeIDtoHash(cursor)` is not zero at the refill's block, the pair sweeps
  nothing (`src/refill/README.md`).
- **Scan (payload).** `DisputeReceived` logs from `homeStartBlock` (the `home-log` cursor afterwards) up to the
  confirmed home block, in `logChunkBlocks` chunks. The exact `abi.encode(DisputeMessage)` bytes and the log locator
  (block, transaction, log index) are stored on the row, in a column the journal's redactor never touches (an
  `https://` `templateUri` survives), once the ForeignGateway shows the dispute relayed: for a row not relayed yet a
  fresh `disputeHashtoDisputeData` read decides, and not relayed there is an **unknown delivery** (R10, below). A log
  whose hash has no row:
  - relayed on the foreign chain: the probe is behind; the scan stops at that block and reads it again next tick
    (moving on would lose the message), unless the row of that dispute's foreign ID holds another hash (a reorg: the
    row starts over and takes the message);
  - not relayed: an **unknown delivery** (R10), below.
- **Before any create**, `HomeDisputeGateway.createTx` checks the stored bytes on the exact calldata:
  `keccak256(abi.encode(argument)) == getReceivedDispute(hash).messageHash` and the dispute hash recomputed from the
  argument equals the row's. On a failure the lane fetches the log again by its locator once: a log that is gone
  (reorg) clears the message and moves the scan back to its block; a log still failing the checks **parks** the
  dispute with a critical ("bot bug"). The bot never sends the creation failure for it.
- **Reorgs.** A row whose ID now holds another hash is reset (`resetDispute`) to the new dispute, with a warning; one
  whose ID has no hash at the head is kept, with one warning, and read again after the backoff. The foreign loop
  checks every row it follows; the home loop checks `disputeIDtoHash` before every create, so it never pays for a
  dispute the ForeignGateway no longer has.

## Stages

`stage.ts` derives the stage from the row's chain facts, plus three conclusions only the lane draws:

`not-relayed` → `awaiting-delivery` → `received` (`waiting-funds`, `failure-due`) → `created` (or
`creation-failed`) → `ruled` → `done` (or `refund-owed`); `parked` when the lane stopped servicing a call.
`waiting-funds` wins over `failure-due` (a dispute short of funds past its deadline stays `waiting-funds`, with the
overdue critical). Both are left only on proof: `waiting-funds` when a create pre-simulation passes, the court reverts
the create with a decoded reason, or the dispute moves on; `failure-due` when the chain says the timeout has not passed. An outcome that
proves nothing (an RPC error, a refusal before signing, a recheck, a revert with no data) keeps the stage, the demand and the alert state. A
park ends by itself when the chain moves past its call (someone created or executed it).

## Calls (R3-R6, R8, R11)

Each call is **read, pre-simulated, capped, then submitted**:

1. Read the state; if the call's effect is already there (or the other call's), the row moves on: done by state.
2. Pre-simulate with `ChainClient.estimateGas` from the bot's EOA (writes nothing).
3. **Soft cap:** `estimate * (100 + gasLimitBufferPercent) / 100` (rounded up, the executor's own formula) above
   the call's cap is not sent: `over-soft-cap`, one warning per transition, retried after `backoff.initialMs`, no
   attempt counted.
4. Only then one **operation per attempt** (`dispute-creation`, `ruling-execution`; scope `gas:<chainId>`, value 0)
   is recorded and linked to the row, and submitted with key `op:<operationId>:step:<call>:a<n>` and
   `maxGas = cap` (the **hard cap**: the executor refuses above it with `gas-cap:` after its own estimate). A key that
   produced `failed` is never reused: a retry is a new operation. `request.gas` is never set.

Outcomes go through `classify.ts` (S6), against a state read: the one made after the outcome, or for a passing
pre-simulation the one made just before it:

| Outcome                                   | Lane                                                                                                  |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| confirmed, or the state shows it done     | operation `completed`; the row moves on; the receipt's `gasUsed × effectiveGasPrice` is booked on the row |
| pending                                   | the same key is resolved next tick                                                                    |
| replaced / unknown                        | operation `attention` with one warning; nothing more is sent for that dispute, its state is still read, and the row closes once the chain shows it done (R4) |
| pre-simulation RPC error (no revert data) | no operation is recorded; tried again next tick, no attempt counted                                   |
| `aborted:` / `gas-reserve:` refusal, unproven failure | operation `failed`; retried next tick under a new operation and key, no attempt counted |
| `gas-cap:` refusal (the executor's estimate above `maxGas`) | operation `failed`; as the soft cap: one warning per transition, retried after `backoff.initialMs` under a new key, no attempt counted |
| reverts (mined or simulated)              | attempt counted, exponential backoff                                                                  |
| `InsufficientFunds` on create             | `waiting-funds` (below)                                                                               |
| `UnexpectedMessage`, R1 checks still failing | `parked`, one critical                                                                             |
| a selector the state contradicts          | read again without counting, at most 5 times in a row, then counted as a revert with one warning     |
| no state read, or a state lagging an outcome | read again without counting; after 5 in a row, with growing waits (the backoff), one warning      |

The lane marks nothing else `attention`. "Someone else did it" is decided by the state, never by a revert selector
(R6): a race lost before the pre-simulation, between it and the executor's simulation, or in the same block all end
as `done-elsewhere`, with no notification. Another account's effect moves a row out of its leg for good, so it is
believed only once it holds at the confirmed block (`head - confirmations + 1`, as the scan and the probe read): until
then the row keeps its stage with `lastClass` `unconfirmed`, nothing is sent (the head says it is done), and it is read
again next tick; a reorg that drops that transaction lets the bot create or execute it. The bot's own confirmed
transaction needs no such check (the executor waited for its confirmations). The gas is booked from the receipt exactly once: the operation is closed
first, then one row write books the gas and unlinks it; a crash in between is finished on the next tick from the
closed operation the row still points at.

**`executeRuling` (R8, D-D):** any arbitrable of the pair (or the `arbitrables` allowlist). After `maxAttempts`
reverting attempts the dispute is parked as "the arbitrable reverts", with one warning, and read again every
`recheckMs` in case someone else executes it.

## Funds and the deadline (D-A, D-B)

- **Waiting for funds.** A create reverting `InsufficientFunds(required, available)` puts the dispute in
  `waiting-funds` and retries it every tick, with no time limit. The pair's observation publishes
  `waitingFunds {count, demandWei, oldest, pastDeadline}` (`demandWei`: the sum of `required` over the waiting
  disputes); the refill reads it as published, while the pair's lane is enabled, and triggers below
  `max(lowWater, demandWei)` (`src/refill/README.md`). One warning when disputes start waiting; while any waiting dispute is past its
  creation timeout, a critical, raised again daily. Funding never fails a dispute. A dispute leaves `waiting-funds`
  only when funds no longer block it: a create pre-simulation passes (even if the executor then refuses to sign), the
  court reverts the create with a decoded reason, or the dispute moves on. A tick that proves nothing (an RPC error,
  a recheck, a revert with no data) keeps it
  waiting with the same demand and `oldest`, and repeats no alert.
- **`failure-due`.** From `marginSeconds` before `receivedAt + creationTimeout` by the bot's clock (`creationTimeout`
  read live each tick), the lane asks the chain: a read-only simulation of `sendCreationFailure` from the bot's EOA,
  which reverts `CreationTimeoutNotPassed` before the deadline. Past it on chain time, a create that still does not
  land marks the dispute `failure-due` (counted in the observation). Nothing is sent for it in this version, and
  the create keeps being tried: whichever lands first wins (R6). Every revert of `sendCreationFailure` before its
  timeout check carries data, so one with no data (or data that does not decode) comes from the dispatch after it, a
  bridge reporter short of its fee for instance: it counts as passed once the bot clock is past the deadline too (a
  node that strips revert data would otherwise fool it). An RPC error proves nothing, and a `failure-due` dispute
  stays `failure-due`.

## Version gate (R2)

On the first tick, both gateways' `version()` must be in `supportedGatewayVersions`. Unsupported: the pair's two loops
return `suspended` for the rest of the process, with one critical (not repeated across restarts while the answer is
the same); the refill and reporter lanes go on as before. Unreadable (an RPC error): the tick fails and the gate is
read again, with no notification.

## Unknown deliveries (R10)

A `DisputeReceived` for a dispute the ForeignGateway has not relayed (`relayed == false` on a fresh read: a hash
with no foreign dispute, or a dispute the probe found but its arbitrable has not relayed) passed the oracle threshold
without coming from the ForeignGateway. One critical per hash (remembered in the home observation, so restarts do
not repeat it); its bytes are not stored, so the bot creates nothing from it.

R10 is a state predicate: once a row for that hash shows the dispute relayed (the foreign read that judged it lagged,
or the delivery came before the relay), the home loop moves the scan back to the delivery's block, stores the
delivered message and services the dispute as usual, with one warning naming both cases. The bot cannot tell them
apart from chain state; a forged delivery made before the relay is then created from its own bytes (see the limits).

## Observations

| Key                       | Value                                                                                                         |
| ------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `dispute:<pair>`          | `versionGate`, `disputes`, `stages` (count per stage), `waitingFunds`, `failureDue`, `noMessage`, `overCap` (soft cap or `gas-cap:`), `attention`, `inFlight`, `parked` (first 20: `{foreignId, reason}`), `unknownDeliveries` (criticals raised), `cursors` |
| `dispute:<pair>:home`     | the home loop's memory: waiting disputes `{requiredWei, since, pastDeadline}`, the waiting and overdue alert state, unknown deliveries (count, the last 50 not yet relayed: hash and block), the last scanned range |

Health groups them under `dispute`.

## Notifications and operator actions

| Severity | When                                                                 | Once per                                   |
| -------- | -------------------------------------------------------------------- | ------------------------------------------ |
| critical | unsupported gateway version                                          | answer (persisted)                         |
| critical | unknown delivery                                                     | hash (persisted)                           |
| critical | dispute parked: the message fails the R1 checks, or `UnexpectedMessage` | dispute and call                        |
| critical | disputes past their deadline still waiting for funds                 | day, while it lasts (persisted)            |
| warning  | disputes start waiting for funds                                     | transition (persisted)                     |
| warning  | a transaction replaced or unknown: its operation is in attention     | operation                                  |
| warning  | a call over its gas cap (the soft cap, or the executor's `gas-cap:`) | transition of the row                      |
| warning  | a create reverting `warnAfterAttempts` times                         | dispute                                    |
| warning  | `executeRuling` given up                                             | dispute                                    |
| warning  | an outcome the lane cannot conclude (a selector the state contradicts, no state read, a lagging state) | streak (in memory) |
| warning  | an unknown delivery whose dispute now shows relayed                  | hash                                       |
| warning  | a followed dispute missing from, or changed on, the ForeignGateway   | transition / new hash                      |

All go through the platform notifier, which deduplicates by `dedupKey` within its window.

## Measured gas (R5)

On one Anvil (`dispute.anvil.test.ts`), KlerosCoreRuler in manual mode as the court, two oracles with threshold 2,
the GatewayLightbulb as the arbitrable:

| Call                    | Gas used           | Default cap | Headroom with the 20% buffer |
| ----------------------- | ------------------ | ----------- | ---------------------------- |
| `createReceivedDispute` | 221,539 to 224,339 | 3,000,000   | about 11x                    |
| `executeRuling`         | 116,307            | 1,000,000   | about 7x                     |
| `sendCreationFailure`   | 195,801 (estimate) | 3,000,000   | about 12x                    |

KlerosCore with a dispute kit costs more than the ruler, and a real arbitrable's `rule` may cost more than the
lightbulb's; on Arbitrum the gas units also carry the L1 calldata. Measure on the target court before lowering a cap.

## Tests

- `stage.test.ts`, `config.test.ts`: the stage table, the defaults and the examples.
- `loop.test.ts`: the lane over the fakes (probe, scan, races, refusals, pending, crash recovery, attention, reorgs,
  R1 re-fetch and park, waiting for funds, `failure-due`, caps, give-up, rechecks, allowlist, version gate).
- `dispute.anvil.test.ts`: end to end on one Anvil, deployed as `contracts/deploy/03-veashi-mock.ts` does, with
  the test as the Yaru relayer (`YaruMock.executeMessages`) and the real executor, chain client and SQLite journal:
  the ruling path to a switched lightbulb, races, `InsufficientFunds`, a reverting arbitrable, `failure-due` on chain
  time, an unknown delivery, and the ledger audit.

## Limits of this version

- `sendCreationFailure` is never sent (S9); `failure-due` disputes are only reported.
- A dispute whose foreign ID is re-mined with another dispute *before* its delivery is reset only when the new
  dispute's message is scanned; until then it waits as `awaiting-delivery`.
- The recheck streak counter is in memory: a restart starts it over.
- The version gate is read once per process: a gateway upgraded in place while the bot runs is gated again only at
  the next start.
- Each `aborted:` or `gas-reserve:` refusal (the EOA short, for instance) leaves one `failed` operation per tick and
  loop until it clears (the executor itself notifies the gas reserve). A `gas-cap:` refusal backs off instead.
- R10 holds only while the ForeignGateway shows the dispute not relayed. A delivery forged before the relay (it needs
  the oracle threshold, and the hash does not cover `templateId`, `templateUri` or `externalDisputeID`) is created
  from its own bytes once the dispute is relayed, after the critical and a warning. Only the last 50 unknown
  deliveries are followed for that.
- The lane writes no ledger entries: its gas is paid from the EOA's float, as for rate updates (scope `gas:<chainId>`),
  and booked per dispute on the row.
