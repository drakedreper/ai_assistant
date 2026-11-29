import type { CalendarEvent, MailMessage } from '@ai-assistant/shared'
import type { Provider } from './oauth'

/** A thread as the providers give it, before triage (src/accounts/triage.ts turns it into a MailThread). */
export interface RawThread {
  /** "g:<gmail thread id>" or "m:<graph conversation id>". */
  id: string
  provider: Provider
  subject: string
  snippet: string
  lastAt: string
  unread: boolean
  messageCount: number
  lastFrom: { name: string; email: string }
  /** The newest message is one you sent (you are waiting on them). */
  lastFromMe: boolean
  /** The newest message from someone else had you in To (not only Cc or a list). */
  toMeDirect: boolean
  /** Everyone in the thread (lower-case emails), for linking it to calendar events. */
  participants: string[]
  /** A list or bulk sender (List-Unsubscribe, Gmail's promotions/social/updates tabs, Outlook's "Other"). */
  bulk: boolean
  important: boolean
  webLink?: string
  /** What a reply needs: the provider id of the newest message from someone else, its Message-ID and References. */
  reply?: { messageId: string; rfcMessageId?: string; references?: string; toEmail: string }
  /** Gmail: changes whenever the thread changes (a changed thread is fetched again). */
  version?: string
}

export interface ProviderData {
  me: string
  threads: RawThread[]
  events: CalendarEvent[]
}

export type { MailMessage }
