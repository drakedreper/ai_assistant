import type { ServerEvent } from '@ai-assistant/shared'
import type { AppState } from '../store'

export type ServerEventType = ServerEvent['type']
export type EventOf<T extends ServerEventType> = Extract<ServerEvent, { type: T }>

/** For work that must happen later (a timer that clears a toast). Never call `set` synchronously inside a handler. */
export interface HandlerStore {
  get: () => AppState
  set: (patch: Partial<AppState>) => void
}

/**
 * Turns one live event into a store change. Return the fields to change, or undefined to change nothing (the store
 * then keeps the very same state object, so nothing re-renders). It runs only once the snapshot is loaded.
 */
export type EventHandler<T extends ServerEventType> = (state: AppState, event: EventOf<T>, store: HandlerStore) => Partial<AppState> | undefined

/** One domain's handlers, keyed by event type. */
export type EventHandlers<T extends ServerEventType> = { readonly [K in T]: EventHandler<K> }
