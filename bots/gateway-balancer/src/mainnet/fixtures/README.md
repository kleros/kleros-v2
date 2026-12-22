# Recorded deploy output (synthetic)

`deployments/{base,arbitrum}` mimics what `contracts/deploy/1x-veashi-*.ts` write under `contracts/deployments` when the
operator deploys: one hardhat-deploy JSON per deployment (trimmed to the fields the generator reads, `abi` emptied) and
the network's `.chainId`. Nothing here was deployed. The addresses are the CREATE addresses of a made-up deployer
(`0x78e1A05a2dA552905C1526ec3C631D48239981e8`, the last 20 bytes of
`keccak256("veashi mainnet deploy-output fixture deployer")`): on Base the ForeignGateway implementation (nonce 0)
and proxy (nonce 1); on Arbitrum the ruler implementation and proxy (nonces 0, 1), then the HomeGateway implementation
(nonce 2) and proxy (nonce 3). The HomeGateway's `receipt.blockNumber` (520000000, made up too) is the block the
generator gives the dispute lane as `homeStartBlock`: hardhat-deploy records a proxy with its own deployment receipt.

`config/mainnet.example.json` is the generator's output for this deploy output (checked by `generate.test.ts`).

# Recorded quotes (live, read-only)

`live-quotes-2026-10-13.json`: the deployed reporters' per-message fees and balances between Base and Arbitrum
(`eth_call` only). `src/mainnet/parameters.ts` derives every `costPerMessage` and `bridgingCost` from it (×3/2, rounded
up to 0.00001 ETH); `parameters.test.ts` and the contracts' `test/veashi-deploy/parameters.ts` recompute them.

`lifi-quotes-2026-10-13.json`: LI.FI `/v1/quote` answers for the bot's route classes. The `steered-*.json` files here
are its `steered-*` entries' response bodies, one per file (`.404.json` for the two no-route answers), and the
`unsteered-*.json` files the `nordstern` and `relaydepository` ones; `allowlists.test.ts` serves them through
`src/lifi/testSupport.ts`'s `fixtureFetch` and checks that each deep-equals its entry in the combined file.
