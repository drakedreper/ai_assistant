import { Component, type ReactNode } from 'react'

/**
 * Catches a view that fails to load (its lazy chunk could not be fetched: daemon down, or an old tab after a rebuilt UI),
 * so the rail, the top bar and the connection banner stay mounted instead of the whole root unmounting.
 * The shell keys it by view, so choosing another view starts with a clean boundary.
 */
export function ViewLoadFailed() {
  return (
    <div role="alert" className="grid h-full place-items-center gap-3 py-16 text-center text-sm text-muted">
      <p>Could not load this screen.</p>
      <button type="button" className="rounded-lg border border-line px-3 py-1.5 text-fg" onClick={() => window.location.reload()}>
        Reload
      </button>
    </div>
  )
}

export class ViewBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  override render() {
    return this.state.failed ? <ViewLoadFailed /> : this.props.children
  }
}
