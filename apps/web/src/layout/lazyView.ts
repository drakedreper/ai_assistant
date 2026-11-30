import { lazy, type ComponentType } from 'react'

/**
 * React.lazy for a view chunk, with one retry. A failed import is otherwise cached by React for the life of the page,
 * so a single dropped request would leave the view broken until a reload.
 */
export function importWithRetry<T>(load: () => Promise<T>): Promise<T> {
  return load().catch(() => load())
}

export function lazyView<T extends ComponentType<any>>(load: () => Promise<{ default: T }>) {
  return lazy(() => importWithRetry(load))
}
