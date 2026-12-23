# Parked features

These features were removed from main because nothing running uses them. Each one is kept on its own branch,
which is published right after its removal is merged.

To bring one back, pick the commit that restores its files:

```sh
git fetch origin
git cherry-pick origin/parked/<branch>~1
```

The branch's last commit adds `docs/parked/<id>.md`, with what the feature did, what is made-up and what it needs.

| ID | Feature | Branch | State | Lines | Loads files from | What is in use instead |
|---|---|---|---|---|---|---|
| B02 | Is my station reading right? | `parked/B02-reading-anomaly-engines` | Working but unconnected | 3,714 | - | `server/services/station-reading-check.ts` finds impossible dew points, jumps and stuck values |
| B12 | Import past NOAA weather | `parked/B12-past-weather-import` | Old version | 5,000 | B02, B06, B18, B77 | `noaa-data-service.js` and `noaa-nws-api-service.js` read NOAA data |
| B15 | Weather danger ratings | `parked/B15-weather-danger-ratings` | Working but unconnected | 564 | - | `server/services/area-warnings/` sends the official warnings for an area |
| B17 | Station location check | `parked/B17-spatial-validation` | Mostly there | 1,060 | - | `server/services/station-site-check.ts` tells an owner when readings look like another place, or when the height they entered does not fit the pressure |
| B18 | Data quality scores and reports | `parked/B18-data-quality-reports` | Mostly there | 11,955 | B02 | `server/services/station-uptime.ts` finds gaps, and `station-reading-check.ts` looks at the daily rhythm |
| B19 | Calibration certificate check | `parked/B19-calibration-verifier-routes` | Working but unconnected | 232 | - | `server/routes/calibration-certificate-routes.ts`, also for the moment one reading was taken |
| B20 | Old station connector and status tools | `parked/B20-old-station-connectors` | Old version | 1,621 | - | Station registration, the collector and the uptime page are live and better |
| B21 | Old environmental sensor server | `parked/B21-environmental-sensor-server` | Old version | 720 | - | iot_sensor_networks_server.js and the USGS, soil and satellite readers are live |
| B22 | Weather connectors in name only (Things Network, Helium, OGC, FOAM and others) | `parked/B22-named-sensor-connectors` | Skeleton | 997 | - | None |
| B23 | Forest monitoring (OpenForis) | `parked/B23-forest-monitoring` | Skeleton | 10,621 | - | None |
| B24 | Old weather storage and pipeline monitoring | `parked/B24-old-weather-storage` | Old version | 8,251 | B83, B77 | The IPFS weather archive, daily release and data export are live and better |
| B25 | Data-aware blocks and old IPFS storage | `parked/B25-old-ipfs-storage` | Old version | 2,124 | - | `weather-ipfs-archive.ts` and `storage-providers-client.ts` |
| B26 | Private climate data and transactions | `parked/B26-climate-privacy-controllers` | Skeleton | 4,306 | - | The real private transfers work is in core4 |
| B27 | Climate finance reports and bank payments | `parked/B27-climate-finance-reports` | Skeleton | 8,996 | - | None |
| B28 | Carbon assets, risk and emergency paperwork | `parked/B28-carbon-paperwork-tools` | Skeleton | 4,433 | - | Real alerts and runbooks are in infra |
| B30 | Old API explorer server | `parked/B30-old-api-explorer` | Old version | 1,796 | - | The try-the-API page of the website, off by default |
| B31 | Messages to your own web address (webhooks) | `parked/B31-webhook-routes` (not published yet) | Mostly there | 270 | - | `server/services/payout-notify/` sends payout messages by browser push and ntfy |
| B32 | Data plans and usage limits | `parked/B32-data-plans` (not published yet) | Mostly there | 551 | - | `services/api-key-service.ts` handles API keys |
| B33 | Encrypted database backups | `parked/B33-database-backup-server` | Mostly there | 428 | - | The backups and restore drills in infra |
| B34 | University access | `parked/B34-university-access` | Mostly there | 255 | - | None |
| B35 | AI assistant connection (MCP) | `parked/B35-ai-assistant-connection` | Skeleton | 4,228 | - | None |
| B36 | Alert messages and incident playbooks | `parked/B36-incident-playbooks` | Mostly there | 1,658 | B71 | infra's alert receiver already sends to ntfy, Telegram or Slack-style addresses |
| B39 | Computing marketplace prototype | `parked/B39-compute-marketplace-prototype` | Skeleton | 3,765 | - | None |
| B40 | Old reward formulas | `parked/B40-old-reward-formulas` | Old version | 1,569 | B11 | The chain sets and pays rewards. The earnings page is live |
| B41 | Preview before you send | `parked/B41-transaction-preview` | Skeleton | 683 | - | Wallet and governance pages show live values |
| B42 | Node sync screen data | `parked/B42-node-sync-screen-data` (not published yet) | Skeleton | 1,015 | - | The public nodes page and network status are live |
| B43 | Pretend node types | `parked/B43-pretend-node-types` | Skeleton | 4,257 | B04 | The real node is in core4, which also has light client code |
| B44 | Private messaging | `parked/B44-private-messaging-servers` (not published yet) | Skeleton | 1,118 | B65, B66 | None |
| B45 | Business partner portal | `parked/B45-partner-portal` | Skeleton | 2,634 | - | None |
| B46 | Bridge safety kit | `parked/B46-bridge-safety-kit` (not published yet) | Mostly there | 11,817 | B75 | Nothing yet. The backend only reports which bridges are available |
| B47 | Wormhole transfers | `parked/B47-wormhole-transfers` (not published yet) | Old version | 2,183 | - | `server/services/wormhole-transfer-service.ts` |
| B48 | Axelar and Chainlink links | `parked/B48-axelar-and-chainlink-links` | Skeleton | 2,152 | - | The LayerZero and Wormhole code is live and further along |
| B49 | Old bridge servers | `parked/B49-old-bridge-servers` | Old version | 7,773 | B66, B79 | cross_chain_protocol_server.js and routes/cross-chain.ts replaced them |
| B50 | Gasless smart wallets | `parked/B50-account-abstraction-prototype` | Old version | 2,339 | - | gas-relay-service.ts and userop-bundler-service.js are live and better |
| B51 | Savings vault and shared wallet sketches | `parked/B51-vault-and-multisig-sketches` | Skeleton | 1,469 | - | None in this backend. DeFi belongs in the defi-protocols and smart-contracts repos |
| B52 | Old voting code | `parked/B52-old-voting-code` | Old version | 3,994 | - | governance-routes.ts and governance_server.js are live |
| B53 | Pretend wallet actions | `parked/B53-token-controller` | Skeleton | 666 | - | wallet-routes.js is live |
| B54 | Proof of Publishing prototype | `parked/B54-proof-of-publishing-prototype` | Old version | 2,890 | B55, B66 | The chain handles readings and attesters |
| B55 | Block agreement prototype | `parked/B55-block-agreement-prototype` | Old version | 10,827 | B56 | core4 does this for real in Rust |
| B56 | Fake-node and isolation defences | `parked/B56-fake-node-defences` | Old version | 15,085 | - | The node's own networking in core4 |
| B57 | Secure messages between nodes | `parked/B57-node-message-security-kit` | Old version | 11,242 | - | core4 handles node messages |
| B58 | Trusted clock check | `parked/B58-trusted-clock-check` | Working but unconnected | 1,183 | - | Windows, Mac and Linux already set their own clocks |
| B59 | Mixing and hidden-payment experiments | `parked/B59-mixing-experiments` (not published yet) | Skeleton | 1,602 | - | The private transfers work is in core4 |
| B60 | Shared secret computing (MPC) | `parked/B60-shared-secret-computing` (not published yet) | Skeleton | 2,314 | - | None |
| B61 | Mining pool, layer 2 and sharding screens | `parked/B61-mining-pool-l2-sharding` | Skeleton | 2,301 | - | None |
| B62 | BigchainDB records | `parked/B62-bigchaindb-records` | Old version | 2,168 | - | The WRFCoin chain |
| B63 | Connectors to other crypto networks (Akash, Golem, Filecoin, Bittensor and more) | `parked/B63-other-network-connectors` | Skeleton | 8,489 | - | Real Arweave, Filecoin and similar work is in the storage-providers repo |
| B64 | Sample-data screens | `parked/B64-sample-data-controllers` | Old version | 3,149 | B20 | achievementController.ts, reputationRoutes.ts and oracle-routes.js are live |
| B65 | Old main servers | `parked/B65-old-main-servers` | Old version | 6,283 | B02, B24, B29, B31, B32, B34, B35, B42, B49, B52, B60, B66, B74, B75, B76, B79 | enhanced_unified_api_optimized.ts is the one that runs |
| B67 | Several-cloud file storage | `parked/B67-several-cloud-storage` | Old version | 6,001 | B68, B73 | The storage-providers repository |
| B68 | File uploads: versions, sharing and safety checks | `parked/B68-file-uploads` (not published yet) | Mostly there | 10,814 | B67, B69, B71, B73 | None |
| B69 | Activity audit log | `parked/B69-activity-audit-log` | Mostly there | 4,561 | B68, B71 | None |
| B70 | Password-style accounts | `parked/B70-password-accounts` | Old version | 5,775 | - | Wallet and passkey sign-in |
| B71 | User roles and identity rules | `parked/B71-user-roles` | Working but unconnected | 793 | - | `server/middleware/auth.ts` checks roles |
| B72 | Personal data request tool | `parked/B72-data-request-tool` | Skeleton | 762 | - | None |
| B73 | Secret vault screens | `parked/B73-secret-vault-screens` (not published yet) | Skeleton | 3,470 | - | Secrets are handled in infra |
| B74 | Old GraphQL server | `parked/B74-old-graphql-server` | Old version | 3,387 | - | The REST routes in `enhanced_unified_api_optimized.ts` |
| B75 | Speed helpers and old performance dashboards | `parked/B75-old-speed-helpers` | Old version | 5,988 | - | `metrics.ts` with Prometheus and Grafana, and `create-redis.ts` |
| B76 | Old request safety checks | `parked/B76-old-request-checks` | Old version | 10,268 | - | `helmet`, `shared/middleware/security-headers.js`, `rate-limit-redis.ts`, `middleware/input-validation.js` and `server/services/api-key-service.ts` |
| B77 | Old database layer | `parked/B77-old-database-layer` | Old version | 3,392 | - | `server/db.ts` and `shared/schema.ts` |
| B78 | Error handling kit | `parked/B78-error-handling-kit` | Old version | 2,976 | B77, B79 | `error-response.js` and `api-error.ts` |
| B79 | Code examples and unused type files | `parked/B79-examples-and-type-files` | Old version | 6,609 | - | `server/services/noaa-data-service.js` reads NOAA data, and `middleware/rateLimiting.js` limits requests |
| B80 | Test and developer leftovers | `parked/B80-test-leftovers` | Old version | 802 | - | `server/routes/wallet-auth-service.ts` is the wallet login |
| B83 | Old GraphQL API and its speed tests | `parked/B83-old-graphql-api` | Old version | 27,512 | - | The REST routes in `enhanced_unified_api_optimized.ts` |
| B84 | Old helper tools | `parked/B84-old-helper-tools` | Old version | 15,509 | - | Each live service has its own small helpers |
| B85 | Old API routes with made-up numbers | `parked/B85-old-api-routes` | Old version | 3,005 | - | `/api/governance/analytics` gives the real governance numbers. Nothing for the others |
| B86 | Old oracle programs | `parked/B86-old-oracle-programs` | Old version | 2,118 | - | `/api/oracle` in the main API |
| B87 | Bridge measurements, queue and gas prices | `parked/B87-bridge-measurements` | Working but unconnected | 1,748 | - | None |
| B88 | Voting messages | `parked/B88-voting-messages` | Old version | 499 | - | `/api/notifications` |
| B89 | Old integration tests | `parked/B89-old-integration-tests` | Old version | 7,316 | B83 | The tests in `__tests__/` |
| B90 | Old GRIB and NetCDF reader | `parked/B90-old-grib-reader` | Mostly there | 488 | - | `shared/forecast/grib-point.ts` reads one value at a place from a GRIB2 file |
| B91 | Old chain inside the backend | `parked/B91-old-backend-chain` (not published yet) | Old version | 1,372 | - | The node of core4, through `shared/core4-route-client.js` |
| B92 | Settings loader, feature switches and chain address manager | `parked/B92-settings-loader` | Working but unconnected | 1,997 | - | Each service reads its own environment variables |
| B93 | Hardware signer stand-in | `parked/B93-hardware-signer-stand-in` (not published yet) | Skeleton | 112 | - | None |
| B94 | Old mesh radio code (Meshtastic) | `parked/B94-old-mesh-radio` | Working but unconnected | 5,524 | - | Station registration over the internet, and the SMS and email gateways |

## Files that stay

These belong to a parked feature, but other code still names them.

| File | Feature | Why it stays |
|---|---|---|
| `shared/rbac.ts` | B71 | The files in `shared/websocket` use it |
| `server/services/blockchain-transaction-service.ts` | B79 | `climate-model-integration-framework.js` names it |
| `shared/types/advanced-typescript-features.ts` | B79 | `blockchain-transaction-service.ts` uses it |
| `shared/types/performance-optimization.ts` | B79 | `blockchain-transaction-service.ts` uses it |
| `shared/types/runtime-validation.ts` | B79 | `blockchain-transaction-service.ts` uses it |
| `server/services/sql-injection-detector.ts` | B76 | `scripts/database/database-security-tests.js` uses it |
| `shared/meshtastic-payload-types.ts` | B94 | The SMS gateway uses it |

## Removed without a branch

- `server/compiled/`: old generated files. They are only in the git history.
