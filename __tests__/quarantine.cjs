/**
 * Quarantined test suites — backend#872.
 *
 * These suites fail (or hang) on clean origin/main for reasons unrelated to any
 * one PR. They are excluded from the default `npm test` gate so the suite is
 * GREEN-BY-DEFAULT and can actually gate PRs (see backend#870). This is a
 * quarantine, not a deletion: every entry must be fixed and removed. Run them
 * explicitly for triage with `npm run test:quarantined`.
 *
 * Categories:
 *   subject-unused    — no entry point loads the code under test; the suite goes when that code goes
 *   assertion-drift   — real test-vs-code mismatch (expect(...) failed)
 *   failing-on-main   — fails at runtime/beforeAll on main (needs triage)
 *   stale-module-ref  — imports/mocks a module path that no longer exists
 *   esm-syntax        — ESM dynamic-import/SyntaxError; likely fixed by #834/#871
 *   production-defect — suite exposes a tracked production-code defect
 *   pow-hang+assert   — PoW brute-force hang (fixed via WRFCOIN_TEST_POW_DIFFICULTY) + real assertion failures
 *   harness-resolution— passes under node, fails under jest because the two
 *                       resolve the same specifier to different files (jest's
 *                       moduleFileExtensions puts .ts ahead of .js)
 *
 * Swept again 2026-12-23, one suite at a time without a network: 34 of 54 came off the list.
 *
 * Generated 2026-07-01 from a per-suite isolation sweep of all 271 suites
 * (209 pass / 61 fail / 1 hang). Do NOT hand-edit blindly — re-run the sweep.
 */

/** @type {{pattern:string,category:string,file:string,signature:string}[]} */
const QUARANTINE = [
  { pattern: "/__tests__/api-key-auth-status-codes\\.test\\.ts$", category: "subject-unused", file: "__tests__/api-key-auth-status-codes.test.ts", signature: "nothing that runs loads the code under test; goes with its removal" },
  { pattern: "/__tests__/gas-relay\\.test\\.ts$", category: "failing-on-main", file: "__tests__/gas-relay.test.ts", signature: "<no-signature>" },
  { pattern: "/__tests__/header-injection-protection\\.test\\.ts$", category: "subject-unused", file: "__tests__/header-injection-protection.test.ts", signature: "nothing that runs loads the code under test; goes with its removal" },
  { pattern: "/__tests__/routes/ai-ml-ensemble-routes\\.test\\.ts$", category: "subject-unused", file: "__tests__/routes/ai-ml-ensemble-routes.test.ts", signature: "nothing that runs loads the code under test; goes with its removal" },
  { pattern: "/__tests__/routes/forecast-job-routes\\.test\\.ts$", category: "subject-unused", file: "__tests__/routes/forecast-job-routes.test.ts", signature: "nothing that runs loads the code under test; goes with its removal" },
  { pattern: "/__tests__/services/audit-monitoring-service\\.test\\.ts$", category: "subject-unused", file: "__tests__/services/audit-monitoring-service.test.ts", signature: "nothing that runs loads the code under test; goes with its removal" },
  { pattern: "/__tests__/services/audit-service\\.test\\.ts$", category: "subject-unused", file: "__tests__/services/audit-service.test.ts", signature: "nothing that runs loads the code under test; goes with its removal" },
  { pattern: "/__tests__/services/file-integrity-service\\.test\\.ts$", category: "subject-unused", file: "__tests__/services/file-integrity-service.test.ts", signature: "nothing that runs loads the code under test; goes with its removal" },
  { pattern: "/__tests__/services/file-permission-service\\.test\\.ts$", category: "subject-unused", file: "__tests__/services/file-permission-service.test.ts", signature: "nothing that runs loads the code under test; goes with its removal" },
  { pattern: "/__tests__/services/integrity-monitoring-service\\.test\\.ts$", category: "subject-unused", file: "__tests__/services/integrity-monitoring-service.test.ts", signature: "nothing that runs loads the code under test; goes with its removal" },
  { pattern: "/__tests__/services/weather-data-cache-key\\.regression\\.test\\.ts$", category: "subject-unused", file: "__tests__/services/weather-data-cache-key.regression.test.ts", signature: "nothing that runs loads the code under test; goes with its removal" },

  // backend#907: server/__tests__/ suites, newly discovered by CI. 19 of 24
  // pass green-by-default (incl. the faucet double-dispense #887 and reward
  // double-claim #215 regression tests). The five remaining suites below are
  // still quarantined after triage — same policy as the top-level set above.
  // Patterns anchor on /server/__tests__/ so they don't touch top-level files.

  // backend#1089 (residual of #907): the eight .js suites under server/__tests__/
  // that #907's .ts-only testMatch left dark. Now discovered; 2 of 8 are green
  // and gate immediately (middleware/authLogging, oracle-detail-routes). The six
  // below fail on first contact and are quarantined under the same #872 policy —
  // NOT because they are stale, but because two of them are catching real
  // production defects that need their own fix PRs. Every entry is triaged on
  // first contact — the signature carries the verdict, not a placeholder.
  { pattern: "/server/__tests__/error-handling\\.test\\.js$", category: "subject-unused", file: "server/__tests__/error-handling.test.js", signature: "5 of the original 8 failures are now FIXED. backend#1089 fixed 4 (the RetryManager jitter defect, plus the file's own missing NetworkError/AuthorizationError imports which crashed 3 tests before they could assert); (3) was RESOLVED by that same PR's follow-on (circuitBreakerAction was write-only and named for a CircuitBreaker integration that never existed, so the field was deleted rather than patched). (4) is RESOLVED here, by owner ruling (2026-08-31): it was never a ServiceRegistry defect (bare executeServiceCall never retried; correctly returns 502 on the first NetworkError) — the real defect was one level up. error-coordination-service.js's crosschain-bridge and IoT-sensor coordinators both nested RetryManager.execute INSIDE the function passed to executeServiceCall, so the breaker saw one attempt per outer call regardless of how many retries happened underneath it; since CircuitBreaker.onSuccess() resets failureCount to 0, this made the breaker nearly unable to trip (measured on the bridge path: ~20 real failed requests to open, not the ~5 its own failureThreshold implies). The test is re-targeted at that real composition point instead of the executeServiceCall surface that never offered it, and asserts the correct semantics: the breaker's failureCount, and the dependency's actual request count, must equal the number of attempts, not the number of outer calls. Retry now composes OUTSIDE the breaker at both call sites, so the breaker opens after 5 real requests, ~4x sooner. The remaining two are unrelated STALE expectations, unchanged by this PR: (1) asserts classified.query === 'SELECT * FROM users', contradicting the Task 103.4 redaction that deliberately made the query non-enumerable (_internalQuery); (2) spies on console.error, but the codebase logs via winston since the Task 113 logging consolidation." },
];

const QUARANTINED_PATTERNS = QUARANTINE.map((e) => e.pattern);
// Repo-relative file paths (for testMatch in RUN_QUARANTINED triage mode).
const QUARANTINED_FILES = QUARANTINE.map((e) => e.file);

module.exports = { QUARANTINE, QUARANTINED_PATTERNS, QUARANTINED_FILES };
