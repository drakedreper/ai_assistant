# ADR 0013: The Atlas sidecar (Money from Atlas, plan phase 3)

Status: Reserved 2026-11-30 (Wave 0b). This number belongs to Phase 3; the full record is written from the merged code by the Phase 3 docs stream. **It amends [ADR 0007](0007-finance-contract-and-atlas.md) decisions 5 and 6.**

## What is already decided (Wave 0b)

- The daemon starts Atlas itself (a "sidecar": Atlas's own Python environment, on a private 127.0.0.1 port) and reads it with GET requests only. Mira never writes to Atlas, never moves money, and IBKR orders stay locked. Money is OFF by default (`MIRA_ATLAS`), forced off in container mode, and `ATLAS_HOME` comes from the environment only: no route can set it.
- **Amends ADR 0007 decision 5:** the anti-corruption layer is internal to `apps/daemon/src/money` (a mapper from Atlas JSON to `FinanceSnapshot`), not an `AtlasFinanceProvider` implementing `FinanceProvider` in `packages/shared/src/providers.ts`. `FinanceProvider` stays unimplemented for now.
- **Amends ADR 0007 decision 6:** the contract tests for Atlas are the mapper tests on recorded synthetic fixtures (`apps/daemon/test/fixtures/atlas`, never from the owner's `atlas.db`), not a shared contract-test suite that every provider passes.
- Contracts (all additive, `contractVersion` stays `0.1`): `FinanceSnapshot.source`, `baseCurrency`, `holdings`, `ibkr`, `capabilities`; `Category.savings`; `NetWorthPoint.netOnly` (Atlas history is net only, so no assets/liabilities split is invented); `MarketQuote.asOf`, `changeBasis`, `source`; `SettingsSnapshot.money`; the `MoneyRoutes` group. No enum is widened: the int-atlas Integrations row uses connected, mock or off with the detail text, and a stale World source shows through its `error`.
- Finance tools have ONE binding per name: the `tools-mock.ts` finance handlers read the live finance (`finance_holdings` reads `holdings`); there is no second set in `apps/daemon/src/money`. Every reader of `amountMinor` divides by `minorDigits(currency)` (`packages/shared/src/currency.ts`), never by a fixed 100.

## To be written by Phase 3

Context, the sidecar launch and supervision (single-instance lock, exit codes, stdin stop, tree kill, orphan cleanup), the environment allow-list, the GET-only client, refresh and history, the security review's findings, and the consequences.
