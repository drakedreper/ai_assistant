import { z } from 'zod'
import { Id, IsoDate, IsoDateTime, Sensitivity } from './common'

export const CalendarEvent = z.object({
  id: Id,
  title: z.string(),
  start: IsoDateTime,
  end: IsoDateTime,
  allDay: z.boolean().default(false),
  location: z.string().optional(),
  attendees: z.array(z.string()).default([]),
  calendar: z.enum(['personal', 'work', 'family', 'focus']),
  /** Strategy/knowledge note this event touches; shown in the briefing. */
  relatedNote: z.object({ path: z.string(), title: z.string() }).optional(),
  prep: z.string().optional(),
  /** Set on an event Mira PROPOSED: it is a tentative hold until this approval is decided (T4 outward action). */
  approvalId: Id.optional(),
  /** Which connected account it came from (daemon mode, live data). Absent: sample data. */
  source: z.enum(['google', 'microsoft']).optional(),
  /** Open it in Google Calendar or Outlook (plain https link from the provider). */
  webLink: z.string().optional(),
})
export type CalendarEvent = z.infer<typeof CalendarEvent>

/** Why a thread is ranked where it is: short, rule-based reasons the Communication tab shows. */
export const MailPriority = z.object({
  /** 0..100: higher is more important. */
  score: z.number().min(0).max(100),
  reasons: z.array(z.string().max(60)).max(6),
})
export type MailPriority = z.infer<typeof MailPriority>

export const MailThread = z.object({
  id: Id,
  from: z.string(),
  fromEmail: z.string(),
  subject: z.string(),
  snippet: z.string(),
  receivedAt: IsoDateTime,
  unread: z.boolean(),
  /** How she triaged it. */
  triage: z.enum(['needs_reply', 'fyi', 'waiting_on', 'newsletter', 'receipt']),
  sensitivity: Sensitivity.default('normal'),
  /** A reply drafted by her. It is NEVER sent without your approval (tier T4). */
  suggestedDraft: z.string().optional(),
  approvalId: Id.optional(),
  /** One line from Mira: why she triaged it this way and what she suggests. */
  miraNote: z.string().optional(),
  /** Strategy/knowledge note this thread touches. */
  relatedNote: z.object({ path: z.string(), title: z.string() }).optional(),
  /** Which connected account it is in (daemon mode, live data). Absent: sample data. */
  account: z.enum(['google', 'microsoft']).optional(),
  /** Open the thread in Gmail or Outlook on the web. */
  webLink: z.string().optional(),
  /** Rule-based priority and its reasons (daemon mode). */
  priority: MailPriority.optional(),
  /** Messages in the thread. */
  messageCount: z.number().int().positive().optional(),
  /** The sender is on your VIP list. */
  vip: z.boolean().optional(),
})
export type MailThread = z.infer<typeof MailThread>

/** One message of a thread, opened on demand (plain text only: mail is untrusted, never rendered as HTML). */
export const MailMessage = z.object({
  id: Id,
  from: z.string(),
  fromEmail: z.string(),
  to: z.array(z.string()),
  sentAt: IsoDateTime,
  body: z.string(),
  /** The body was longer and was cut. */
  truncated: z.boolean().optional(),
  fromMe: z.boolean(),
})
export type MailMessage = z.infer<typeof MailMessage>

export const MailThreadDetail = z.object({ id: Id, subject: z.string(), account: z.enum(['google', 'microsoft']), webLink: z.string().optional(), messages: z.array(MailMessage) })
export type MailThreadDetail = z.infer<typeof MailThreadDetail>

/** A Google or Microsoft account the app reads mail and calendar from. */
export const CommsAccount = z.object({
  provider: z.enum(['google', 'microsoft']),
  /** not_configured: no app registration yet (Settings asks for the client id); needs_signin: configured, not signed in. */
  state: z.enum(['not_configured', 'needs_signin', 'connected', 'error']),
  email: z.string().optional(),
  lastSync: IsoDateTime.optional(),
  error: z.string().optional(),
  /** The client id is saved (the client secret, for Google, is in the credential store and never shown). */
  clientIdSet: z.boolean(),
  /** The redirect address to register in Google Cloud or Azure for this daemon. */
  redirectUri: z.string(),
  /** What the owner allowed at sign-in (Google lets each box be unticked; reading mail is required). Connected only. */
  permissions: z.object({ drafts: z.boolean(), calendar: z.boolean() }).optional(),
})
export type CommsAccount = z.infer<typeof CommsAccount>

export const QuickLink = z.object({ id: Id, label: z.string().max(40), url: z.string().max(500) })
export type QuickLink = z.infer<typeof QuickLink>

/** The Communication tab (daemon mode): accounts, the overview strip, VIPs and quick links. Threads are Snapshot.mail. */
export const CommsSnapshot = z.object({
  accounts: z.array(CommsAccount),
  overview: z.object({
    newSinceVisit: z.number().int().nonnegative(),
    needsReply: z.number().int().nonnegative(),
    waitingOn: z.number().int().nonnegative(),
    vip: z.number().int().nonnegative(),
    unread: z.number().int().nonnegative(),
  }),
  lastVisitAt: IsoDateTime.optional(),
  vips: z.array(z.string().max(120)).max(100),
  quickLinks: z.array(QuickLink).max(20),
  /** Mail and calendar are live (at least one account connected). */
  live: z.boolean(),
  /** The owner let Claude read mail and calendar (live tools and the Reader lane). Absent: off. */
  claudeReads: z.boolean().optional(),
})
export type CommsSnapshot = z.infer<typeof CommsSnapshot>

export const Contact = z.object({
  id: Id,
  name: z.string(),
  role: z.string().optional(),
  org: z.string().optional(),
  email: z.string().optional(),
  lastContact: IsoDate.optional(),
  /** Month-day birthday, e.g. 11-03. */
  birthday: z.string().optional(),
  notePath: z.string().optional(),
  tags: z.array(z.string()).default([]),
  /** How warm the relationship is, based on contact cadence. */
  warmth: z.enum(['cold', 'cooling', 'warm']),
  /** Usual rhythm in days between contacts. Past this, Mira suggests a gentle nudge. */
  cadenceDays: z.number().int().positive().optional(),
  /** What Mira remembers about the relationship, one line. */
  miraNote: z.string().optional(),
  /** What she would suggest doing when a nudge is due. */
  nudgeHint: z.string().optional(),
})
export type Contact = z.infer<typeof Contact>
