# Parked features

These features were removed from main because nothing running uses them. Each one is kept on its own branch.

To bring one back, pick the commit that restores its files:

```sh
git fetch origin
git cherry-pick origin/parked/<branch>~1
```

The branch's last commit adds `docs/parked/<id>.md`, with what the feature did, what is made-up and what it needs.

| ID | Feature | Branch | State | Lines | Loads files from |
|---|---|---|---|---|---|
| B17 | Station location check | `parked/B17-spatial-validation` | Mostly there | 1,060 | - |
| B19 | Calibration certificate check | `parked/B19-calibration-verifier-routes` | Working but unconnected | 232 | - |
| B21 | Old environmental sensor server | `parked/B21-environmental-sensor-server` | Old version | 720 | - |
| B22 | Weather connectors in name only (Things Network, Helium, OGC, FOAM and others) | `parked/B22-named-sensor-connectors` | Skeleton | 997 | - |
| B23 | Forest monitoring (OpenForis) | `parked/B23-forest-monitoring` | Skeleton | 10,621 | - |
| B26 | Private climate data and transactions | `parked/B26-climate-privacy-controllers` | Skeleton | 4,306 | - |
| B27 | Climate finance reports and bank payments | `parked/B27-climate-finance-reports` | Skeleton | 8,996 | - |
| B28 | Carbon assets, risk and emergency paperwork | `parked/B28-carbon-paperwork-tools` | Skeleton | 4,433 | - |
| B33 | Encrypted database backups | `parked/B33-database-backup-server` | Mostly there | 428 | - |
| B39 | Computing marketplace prototype | `parked/B39-compute-marketplace-prototype` | Skeleton | 3,765 | - |
| B41 | Preview before you send | `parked/B41-transaction-preview` | Skeleton | 683 | - |
| B43 | Pretend node types | `parked/B43-pretend-node-types` | Skeleton | 4,257 | B04 |
| B45 | Business partner portal | `parked/B45-partner-portal` | Skeleton | 2,634 | - |
| B46 | Bridge safety kit | `parked/B46-bridge-safety-kit` (not published yet) | Mostly there | 11,817 | B75 |
| B47 | Wormhole transfers | `parked/B47-wormhole-transfers` (not published yet) | Old version | 2,183 | - |
| B48 | Axelar and Chainlink links | `parked/B48-axelar-and-chainlink-links` | Skeleton | 2,152 | - |
| B50 | Gasless smart wallets | `parked/B50-account-abstraction-prototype` | Old version | 2,339 | - |
| B51 | Savings vault and shared wallet sketches | `parked/B51-vault-and-multisig-sketches` | Skeleton | 1,469 | - |
| B53 | Pretend wallet actions | `parked/B53-token-controller` | Skeleton | 666 | - |
| B54 | Proof of Publishing prototype | `parked/B54-proof-of-publishing-prototype` | Old version | 2,890 | B55, B66 |
| B57 | Secure messages between nodes | `parked/B57-node-message-security-kit` | Old version | 11,242 | - |
| B58 | Trusted clock check | `parked/B58-trusted-clock-check` | Working but unconnected | 1,183 | - |
| B59 | Mixing and hidden-payment experiments | `parked/B59-mixing-experiments` | Skeleton | 1,602 | - |
| B61 | Mining pool, layer 2 and sharding screens | `parked/B61-mining-pool-l2-sharding` | Skeleton | 2,301 | - |
| B62 | BigchainDB records | `parked/B62-bigchaindb-records` | Old version | 2,168 | - |
| B64 | Sample-data screens | `parked/B64-sample-data-controllers` | Old version | 3,149 | B20 |
| B72 | Personal data request tool | `parked/B72-data-request-tool` | Skeleton | 762 | - |
