# Traditional settlement audit — 2026-12-12 01:47 Colombia

Baseline dev: `59b0b50fffe3535afb843880e13b1ce2a519f6bd`. Existing push CI run [48864655929](https://github.com/jalc107-arch/promoclaras-v2/actions/runs/48864655929) completed successfully; individual test results not inspected. No new tests executed in this audit.

Railway: main `9b62200b2d909371bd7feab1f4796793ed84e72e` and staging `ac57ad39a8cf4d87a0f309141e8924f7f6924165` both SUCCESS. Supabase production ACTIVE_HEALTHY; staging INACTIVE, not restored.

## Static findings
- `index.js` lines 13318–13400: traditional finalizer checks existing active ticket count, but when zero it calls `assignTicketsToOrder` and does not re-read the count before marking the order paid. This is a missing postcondition, not proof of an actual incomplete allocation. Add a synthetic zero-to-partial allocation regression and re-read before paid update; inspect allocator contract first.
- Lottery reservation completion appears both inside zero-ticket branch and after reconciliation. Verify helper idempotence before removing either call.
- Existing `test/traditionalOrderFinalization.test.cjs` covers partial existing allocation and failed order update, serial replay only; its allocator mock always throws, so successful initial allocation and concurrent replay remain untested.
- Commission remains 5% in inspected finalizer. Dev package.json overrides body-parser to 1.20.9; production runtime version not reverified. Public Christmas date, referrals and JSON response logging discrepancies remain open, not reverified.

No application code, production settings, staging deployment branch, real purchases, secrets or feature flags changed. No new service or spending authorized. This commit is documentation only; sandbox end-to-end remains unverified.
