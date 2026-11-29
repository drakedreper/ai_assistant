import type { ExternalToolPolicy } from '@ai-assistant/shared'

/**
 * Tool policies for the claude.ai connectors the app knows. A connector without a policy here cannot be switched on, and a
 * tool a connector offers that is not listed is treated as locked (hidden from the model and denied by the broker).
 *
 * IBKR (Interactive Brokers), 49 tools as listed by the connector on 2026-11-29:
 *   - reading (accounts, market data, existing alerts, watchlists, screeners) runs without asking (T0);
 *   - changing alerts, watchlists and saved screeners needs an approval card (T3);
 *   - placing or cancelling orders, and sending feedback to IBKR in the user's name, are LOCKED: the app never trades
 *     (CLAUDE.md invariant: finance is read-only, money movement permanently locked).
 */

export interface KnownConnector {
  key: string
  displayName: string
  /** The connector's server URL, as claude.ai reports it. Matching is by URL, not by the display name. */
  url: string
  tools: ExternalToolPolicy[]
}

type Spec = [name: string, label: [string, string], description: string]

const read = (area: ExternalToolPolicy['area'], sensitive: boolean) => ([name, label, description]: Spec): ExternalToolPolicy => ({
  name,
  tier: 'T0',
  readOnly: true,
  description,
  label,
  area,
  ...(sensitive ? { sensitive: true } : {}),
})

const change = ([name, label, description]: Spec): ExternalToolPolicy => ({ name, tier: 'T3', readOnly: false, description, label, area: 'money' })

const locked = ([name, label, description]: Spec): ExternalToolPolicy => ({ name, tier: 'T4', readOnly: false, locked: true, description, label, area: 'money', sensitive: true })

const IBKR_ACCOUNT: Spec[] = [
  ['get_account_balances', ['checking your IBKR balances', 'checked your IBKR balances'], 'Reads your account balances.'],
  ['get_account_positions', ['checking your IBKR positions', 'checked your IBKR positions'], 'Reads your positions.'],
  ['get_account_summary', ['checking your IBKR account summary', 'checked your IBKR account summary'], 'Reads your account summary.'],
  ['get_account_trades', ['checking your recent trades', 'checked your recent trades'], 'Reads your recent trades.'],
  ['get_account_orders', ['checking your open orders', 'checked your open orders'], 'Reads your open orders.'],
  ['get_order_instructions', ['checking your order instructions', 'checked your order instructions'], 'Reads order instructions.'],
  ['get_pa_allocation', ['checking your allocation', 'checked your allocation'], 'Reads your portfolio allocation.'],
  ['get_pa_performance_all_periods', ['checking your performance', 'checked your performance'], 'Reads your portfolio performance.'],
]

const IBKR_MARKET: Spec[] = [
  ['get_alert', ['checking an alert', 'checked an alert'], 'Reads one price alert.'],
  ['get_alerts', ['checking your alerts', 'checked your alerts'], 'Reads your price alerts.'],
  ['get_watchlist', ['checking a watchlist', 'checked a watchlist'], 'Reads one watchlist.'],
  ['get_watchlists', ['checking your watchlists', 'checked your watchlists'], 'Reads your watchlists.'],
  ['get_saved_screener', ['checking a screener', 'checked a screener'], 'Reads a saved screener.'],
  ['list_saved_screeners', ['listing your screeners', 'listed your screeners'], 'Lists your saved screeners.'],
  ['get_screener_asset_classes', ['checking screener options', 'checked screener options'], 'Reads screener asset classes.'],
  ['get_screener_capabilities', ['checking screener options', 'checked screener options'], 'Reads screener capabilities.'],
  ['get_screener_industries', ['checking screener industries', 'checked screener industries'], 'Reads screener industries.'],
  ['get_screener_templates', ['checking screener templates', 'checked screener templates'], 'Reads screener templates.'],
  ['get_screener_themes', ['checking screener themes', 'checked screener themes'], 'Reads screener themes.'],
  ['preview_screener', ['running a screener preview', 'ran a screener preview'], 'Previews a screener (no changes).'],
  ['run_saved_screener', ['running a saved screener', 'ran a saved screener'], 'Runs a saved screener (no changes).'],
  ['search_contracts', ['looking up a symbol', 'looked up a symbol'], 'Searches instruments.'],
  ['get_combo_identifier', ['looking up a combo', 'looked up a combo'], 'Reads a combo identifier.'],
  ['get_option_data', ['checking option data', 'checked option data'], 'Reads option data.'],
  ['get_option_parameters', ['checking option parameters', 'checked option parameters'], 'Reads option parameters.'],
  ['search_futures', ['looking up futures', 'looked up futures'], 'Searches futures.'],
  ['get_earnings_insight', ['checking earnings', 'checked earnings'], 'Reads an earnings insight.'],
  ['search_earnings_insights', ['searching earnings', 'searched earnings'], 'Searches earnings insights.'],
  ['get_flow_type', ['checking flow data', 'checked flow data'], 'Reads flow data.'],
  ['get_company_connections', ['checking company links', 'checked company links'], 'Reads company connections.'],
  ['get_company_themes', ['checking company themes', 'checked company themes'], 'Reads company themes.'],
  ['get_theme_details', ['checking a theme', 'checked a theme'], 'Reads theme details.'],
  ['search_investment_topics', ['searching investment topics', 'searched investment topics'], 'Searches investment topics.'],
  ['get_price_history', ['checking price history', 'checked price history'], 'Reads price history.'],
  ['get_price_snapshot', ['checking prices', 'checked prices'], 'Reads current prices.'],
  ['whats_new', ["checking what's new at IBKR", "checked what's new at IBKR"], 'Reads IBKR connector news.'],
]

const IBKR_CHANGES: Spec[] = [
  ['create_alert', ['creating a price alert', 'created a price alert'], 'Create a price alert in your IBKR account.'],
  ['update_alert', ['changing a price alert', 'changed a price alert'], 'Change a price alert in your IBKR account.'],
  ['delete_alert', ['deleting a price alert', 'deleted a price alert'], 'Delete a price alert in your IBKR account.'],
  ['set_alert_status', ['switching a price alert', 'switched a price alert'], 'Switch a price alert on or off in your IBKR account.'],
  ['create_watchlist', ['creating a watchlist', 'created a watchlist'], 'Create a watchlist in your IBKR account.'],
  ['edit_watchlist', ['changing a watchlist', 'changed a watchlist'], 'Change a watchlist in your IBKR account.'],
  ['delete_watchlist', ['deleting a watchlist', 'deleted a watchlist'], 'Delete a watchlist in your IBKR account.'],
  ['create_saved_screener', ['saving a screener', 'saved a screener'], 'Save a screener in your IBKR account.'],
  ['update_saved_screener', ['changing a saved screener', 'changed a saved screener'], 'Change a saved screener in your IBKR account.'],
  ['delete_saved_screener', ['deleting a saved screener', 'deleted a saved screener'], 'Delete a saved screener in your IBKR account.'],
]

const IBKR_LOCKED: Spec[] = [
  ['create_order_instruction', ['trying to place an order', 'tried to place an order'], 'Place an order. Locked: the app never trades.'],
  ['delete_order_instruction', ['trying to cancel an order', 'tried to cancel an order'], 'Cancel an order. Locked: the app never trades.'],
  ['provide_customer_feedback', ['trying to send feedback to IBKR', 'tried to send feedback to IBKR'], 'Send a message to IBKR in your name. Locked.'],
]

export const IBKR: KnownConnector = {
  key: 'ibkr',
  displayName: 'Interactive Brokers (IBKR)',
  url: 'https://api.ibkr.com/v1/api/mcp',
  tools: [...IBKR_ACCOUNT.map(read('money', true)), ...IBKR_MARKET.map(read('money', false)), ...IBKR_CHANGES.map(change), ...IBKR_LOCKED.map(locked)],
}

export const KNOWN_CONNECTORS: readonly KnownConnector[] = [IBKR]

/** The known connector a discovered server is, matched by its URL (scheme, host and path; no query). */
export function knownConnectorFor(url: string | undefined): KnownConnector | undefined {
  if (!url) return undefined
  const norm = (u: string): string => {
    try {
      const p = new URL(u)
      return `${p.protocol}//${p.host.toLowerCase()}${p.pathname.replace(/\/+$/, '')}`
    } catch {
      return ''
    }
  }
  const n = norm(url)
  return n ? KNOWN_CONNECTORS.find((k) => norm(k.url) === n) : undefined
}
