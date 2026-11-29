# Atlas API fixtures (synthetic)

Recorded GET responses from a throwaway Atlas Personal Finance backend (version 2.0.0), for the
Money builders in Phase 3. **Every value here is made up**: no real accounts, people, shops, streets,
account numbers or tokens. Account numbers were set to `1234.56.7890x`-style fakes and then
stripped to `null` in `accounts.json` anyway.

## How it was recorded

- Date: 2026-11-29. The data is dated June to November 2026, so "current month" is 2026-11.
- Atlas started directly with the repo's venv Python and uvicorn (`python -m uvicorn main:app`
  from `backend/`), on `127.0.0.1:18763`. Not the desktop launcher, not Atlas.exe.
- Environment: a new empty `ATLAS_DATA_DIR` and `ATLAS_INBOX_DIR` in a scratch folder,
  `ATLAS_INBOX_ENABLED=0`, `ATLAS_SYNC_ENABLED=0`,
  `PYTHON_KEYRING_BACKEND=keyring.backends.fail.Keyring` (no OS credential store),
  a random `ATLAS_DESKTOP_TOKEN` and `ATLAS_SECRET_KEY`, `ATLAS_ALLOWED_HOSTS=127.0.0.1:18763`,
  `ATLAS_COOKIE_SECURE=0`. No network calls: FX rates were entered by hand, `/api/fx/refresh`
  was never called.
- Sign-in: `GET /__desktop_auth?token=...` returns 303 and an `atlas_session` cookie. Every
  write carried `X-Atlas: 1`.
- The server was stopped and the scratch data folder deleted afterwards.

## Seed (all through Atlas's own write API)

Base currency NOK (the default). Default category tree from Atlas (61 categories).

| id | Account | Type | Currency | Balance mode | Institution |
|---|---|---|---|---|---|
| 1 | Everyday Checking | checking | NOK | computed, opening 18,000 | Example Bank |
| 2 | Rainy Day Savings | savings | NOK | computed, opening 60,000 | Example Bank |
| 3 | Index Brokerage | brokerage | NOK | manual, 87,727 (= holdings value) | Sample Broker |
| 4 | Crypto Wallet | crypto | NOK | manual, 118,200 (= holdings value) | Sample Exchange |
| 5 | Home Loan | loan | NOK | manual, -1,850,000 | Example Bank |
| 6 | Travel Euro Account | checking | EUR | computed, opening 400 | Sample Neobank |

- FX (`POST /api/fx`): USD 10.90 and EUR 11.70 NOK, dated 2026-11-27, source `manual`.
- Holdings (`POST /api/holdings`): AAPL 20 @ 231.50 USD (cost 170), GEQX "Global Equity Index ETF"
  150 @ 248.40 NOK (cost 210) in account 3; BTC 0.12 @ 985,000 NOK (cost 620,000) in account 4.
  Manual holdings have no security row, so `asset_class` is `null` in the summary.
- Transactions, 45 in all:
  - account 1, each month June to November (`POST /api/transactions`, category set explicitly):
    rent -13,900 on the 1st, "Grocery Market" on the 6th, home loan payment -9,200 on the 15th,
    "Corner Grocery" on the 19th, salary +48,500 on the 25th, plus one extra per month
    (electricity, transit pass, cafe, streaming, pharmacy, gym);
  - account 2: interest +412.35 on 2026-09-30;
  - two own-account transfers 1 to 2 of 5,000 (`POST /api/transactions/transfer`, 2026-10-26 and
    2026-11-26), four rows with `transfer_id` set;
  - account 6: a 4-row synthetic CSV (`Date,Details,Debit,Credit,Balance`) through
    `POST /api/import/analyze` + `POST /api/import/commit` (profile `generic`, filename
    `eur-statement.csv`), which makes the one import batch. Atlas's seed rules filed two rows
    oddly or not at all, so three were recategorised with `PUT /api/transactions/{id}`
    (supermarket to Groceries, museum to Travel other, top-up to Internal transfer).
- Budgets (`POST /api/budgets`) for 2026-10 and 2026-11, rollover on: Groceries 2,500,
  Restaurants & cafes 800, Rent 13,900, Mortgage & loans 9,200, Electricity 1,300, Public transit 900,
  Streaming 200, Gym 500, Pharmacy 400.

## Files and endpoints

All GET, with the session cookie. JSON is pretty-printed and pure ASCII: the one accented
letter (the e-acute in the category "Restaurants & cafes") is written as a JSON unicode escape.

| File | Endpoint |
|---|---|
| `healthz.json` | `/healthz` (public) |
| `dashboard.json` | `/api/dashboard` |
| `accounts.json` | `/api/accounts` (`account_number` set to `null` after recording) |
| `holdings.json` | `/api/holdings` |
| `investments-summary.json` | `/api/investments/summary` |
| `transactions.json` | `/api/transactions` (all, newest first) |
| `budgets-2026-10.json` | `/api/budgets?month=2026-10` |
| `budgets-2026-11.json` | `/api/budgets?month=2026-11` |
| `reports-cashflow-6.json` | `/api/reports/cashflow?months=6` |
| `reports-networth-12.json` | `/api/reports/networth?months=12` |
| `reports-spending.json` | `/api/reports/spending` (no params: current month, 2026-11) |
| `categories.json` | `/api/categories` |
| `fx.json` | `/api/fx` |
| `connections.json` | `/api/connections` (none set up; `desktop: true` because of desktop-token mode) |
| `import-batches.json` | `/api/import/batches` |

Notes for consumers: `created_at` values are the recording time; ids follow insert order.
Atlas quirks visible here: `investments-summary` reports `cost_basis` and `avg_cost` in the base
currency (NOK) even for the USD holding, while `price` stays in the holding currency;
`reports/networth` uses today's balance for manual accounts in every month.
