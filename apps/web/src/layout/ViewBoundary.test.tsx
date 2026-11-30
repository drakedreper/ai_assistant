import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { ViewBoundary, ViewLoadFailed } from './ViewBoundary'
import { importWithRetry } from './lazyView'

describe('ViewBoundary', () => {
  it('turns a render error into a failed state', () => {
    expect(ViewBoundary.getDerivedStateFromError()).toEqual({ failed: true })
  })
  it('renders its children until it has failed, then the message and a Reload button', () => {
    const ok = new ViewBoundary({ children: 'view-body' })
    expect(ok.render()).toBe('view-body')
    const failed = new ViewBoundary({ children: 'view-body' })
    failed.state = { failed: true }
    const html = renderToStaticMarkup(<>{failed.render()}</>)
    expect(html).toContain('Could not load this screen')
    expect(html).toContain('Reload')
    expect(html).not.toContain('view-body')
    expect(renderToStaticMarkup(<ViewLoadFailed />)).toContain('role="alert"')
  })
})

describe('importWithRetry', () => {
  it('retries a failed import once and succeeds', async () => {
    const load = vi.fn().mockRejectedValueOnce(new Error('net')).mockResolvedValueOnce('mod')
    await expect(importWithRetry(load)).resolves.toBe('mod')
    expect(load).toHaveBeenCalledTimes(2)
  })
  it('rejects after the second failure (the boundary then shows the message)', async () => {
    const load = vi.fn().mockRejectedValue(new Error('down'))
    await expect(importWithRetry(load)).rejects.toThrow('down')
    expect(load).toHaveBeenCalledTimes(2)
  })
})
