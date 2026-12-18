# Public campaign verification — 2026-12-18 (Colombia)

Read-only inspection. Development HEAD before this record: `ca256fd24c80785f95cffe259cabf341aeeedbd6`. Railway latest successful production: `9b62200b2d909371bd7feab1f4796793ed84e72e` (main); staging: `ac57ad39a8cf4d87a0f309141e8924f7f6924165` (feature/sinuano-admin-staging-20261017). Supabase production ACTIVE_HEALTHY; staging INACTIVE.

## Public observations

- https://www.promoclaras.com/campanas displays Navidad Millonaria 2026, draw date 2026-12-26, Boyacá, first three digits, COP 20,000 per code and COP 4,000,000 prize.
- https://www.promoclaras.com/campanas/navidad-millonaria-2026 independently displays 26 December 2026, active status, and a referral program offering one courtesy code per 15 approved purchases via a valid link.
- The date displayed publicly agrees with the date seen in the preceding database audit. The referral offer also agrees with the enabled database flag. Public wording alone does not establish actual referral execution.

## Reconciliation — date item resolved

- **December 26, 2026 is the expected draw date.** Jesús [confirmed December 26 as the date announced to buyers](https://chatgpt.com/c/6adadf0d-8ebc-83e9-bb7e-f8e5fd0a83bc?messageId=74c072e0-b9b5-4762-a45d-bd7f529a19e0) on December 9 (Colombia time). See [the standing project decision](../ESTADO_CAMPACLICK_20261209.md#L13). December 19 was a superseded baseline, not a current discrepancy. The public page and production database observations above agree with the confirmed date. Do not change the date in production or reopen the issue without new contrary evidence.
- **Referrals remain a separate open item.** The disabled expectation and the public offer differ. Check applicable published terms and whether any credits were earned or issued before proposing a change. This audit did not verify individual buyer communications or referral credits.

## Scope and limitations

No purchases, forms, payment calls, production writes, deployments or staging restoration performed. No new automated tests in this run. Prior CI results are not new executions. Wompi Sandbox and JSON logging audit remain pending. No paid services provisioned. This commit is documentation only on the isolated development branch.
