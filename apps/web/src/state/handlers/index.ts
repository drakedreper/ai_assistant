import type { ServerEvent } from '@ai-assistant/shared'
import type { AppState } from '../store'
import { brainHandlers } from './brain'
import { proactiveHandlers } from './proactive'
import type { HandlerStore } from './types'
import { voiceHandlers } from './voice'

/**
 * Routes the live events of the feature domains (voice, brain, proactive) to their handler maps. store.ts applyEvent
 * handles its own event types first and sends every other type here, so a domain can never take over a core event.
 * A domain adds an event type by adding a key to its own map: neither this file nor store.ts needs an edit.
 */
const DOMAINS = [voiceHandlers, brainHandlers, proactiveHandlers] as const

type VoiceType = keyof typeof voiceHandlers
type BrainType = keyof typeof brainHandlers
type ProactiveType = keyof typeof proactiveHandlers
export type DomainEventType = VoiceType | BrainType | ProactiveType

/** Two domains must never claim the same event type (only one of them would ever see it). Fails to compile if they do. */
type Disjoint = [VoiceType & BrainType] extends [never]
  ? [VoiceType & ProactiveType] extends [never]
    ? [BrainType & ProactiveType] extends [never]
      ? true
      : false
    : false
  : false
export const DOMAIN_EVENT_TYPES_DISJOINT: Disjoint = true

type AnyHandler = (state: AppState, event: ServerEvent, store: HandlerStore) => Partial<AppState> | undefined

/** Every event type a domain handles. */
export function domainEventTypes(): string[] {
  return DOMAINS.flatMap((d) => Object.keys(d))
}

/**
 * The store change a domain asks for, or undefined when the event belongs to no domain or its handler changes nothing.
 * The handler is looked up on every call, so a domain's map is the single place that decides.
 */
export function routeDomainEvent(state: AppState, event: ServerEvent, store: HandlerStore): Partial<AppState> | undefined {
  for (const map of DOMAINS) {
    if (Object.hasOwn(map, event.type)) {
      const handler = (map as unknown as Record<string, AnyHandler>)[event.type]
      return handler?.(state, event, store)
    }
  }
  return undefined
}
