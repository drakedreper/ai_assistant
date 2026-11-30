import { CalendarDays, Inbox, Lock, MessagesSquare, Users } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { MiraDisc } from '../../chat/MiraDisc'
import { Badge, Panel, Segmented } from '../../components/ui'
import { useSnap, useStore } from '../../state/store'
import { MailList, type MailFilter } from '../communication/MailList'
import { ThreadPane } from '../communication/ThreadPane'
import { CalendarTab } from './components/CalendarTab'
import { InboxTab } from './components/InboxTab'
import { PeopleTab } from './components/PeopleTab'
import { buildNudges, draftState, eventState, sameDay } from './lib'
import { useLife, type LifeTab } from './ui'

const TABS: LifeTab[] = ['calendar', 'inbox', 'people']
const isTab = (v: string | undefined): v is LifeTab => !!v && (TABS as string[]).includes(v)

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

/**
 * LIFE: the personal-secretary view. A week calendar with Mira's proposals, an inbox she has triaged (snippets only,
 * drafts that wait for approval) and the people around you, with gentle nudges.
 */
export function LifeView() {
  const calendar = useSnap((d) => d.calendar)
  const mail = useSnap((d) => d.mail)
  const contacts = useSnap((d) => d.contacts)
  const approvals = useSnap((d) => d.approvals)
  const comms = useSnap((d) => d.comms)
  const now = useStore((s) => s.now)
  const params = useStore((s) => s.viewParams)
  const clearParams = useStore((s) => s.clearParams)

  const tab = useLife((s) => s.tab)
  const setTab = useLife((s) => s.setTab)
  const snoozed = useLife((s) => s.snoozed)

  // Deep links from other screens: apply once, then clear.
  useEffect(() => {
    if (!params || Object.keys(params).length === 0) return
    // In the app a thread opens in the Communication tab.
    if (params.mail && useStore.getState().data?.comms) {
      useStore.getState().navigate('communication', { mail: params.mail })
      return
    }
    const ui = useLife.getState()
    if (params.mail) {
      ui.setMailFilter('all')
      ui.selectMail(params.mail)
    }
    const next = isTab(params.tab) ? params.tab : params.mail ? 'inbox' : undefined
    if (next) ui.setTab(next)
    clearParams()
  }, [params, clearParams])

  const eventsToday = useMemo(
    () => calendar.filter((e) => sameDay(new Date(e.start), now) && eventState(e, approvals) !== 'proposed' && eventState(e, approvals) !== 'denied').length,
    [calendar, approvals, now],
  )
  const needReply = useMemo(() => mail.filter((m) => m.triage === 'needs_reply' && draftState(m, approvals) !== 'sent').length, [mail, approvals])
  const toNudge = useMemo(() => buildNudges(contacts, calendar, now).filter((n) => !snoozed[n.id]).length, [contacts, calendar, now, snoozed])
  const proposals = useMemo(() => calendar.filter((e) => eventState(e, approvals) === 'proposed').length, [calendar, approvals])

  return (
    <div className="@container/life flex flex-col gap-3 pb-4">
      <header className="flex flex-wrap items-start gap-x-4 gap-y-2">
        <div className="mr-auto min-w-0">
          <h1 className="text-[17px] leading-tight font-semibold text-fg">Life</h1>
          <p className="mt-1 flex items-center gap-2 text-[13px] text-muted">
            <MiraDisc size={20} />
            <span>
              <b className="font-semibold text-fg tabular-nums">{plural(eventsToday, 'event')}</b> today,{' '}
              <b className="font-semibold text-fg tabular-nums">{plural(needReply, 'thread')}</b> {needReply === 1 ? 'needs' : 'need'} a reply, and{' '}
              <b className="font-semibold text-fg tabular-nums">{plural(toNudge, 'person', 'people')}</b> {toNudge === 1 ? 'is' : 'are'} due a hello.
            </span>
          </p>
        </div>
        <span
          className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-line bg-tint/[0.04] px-3 py-1 text-[11px] leading-4 text-muted"
          title="Athena reads snippets by default. Opening a whole message is on demand and appears in your privacy audit."
        >
          <Lock className="size-3 shrink-0 text-life" aria-hidden />
          Snippets only. Full email bodies are fetched on demand and logged
        </span>
      </header>

      <Segmented<LifeTab>
        ariaLabel="Life sections"
        value={tab}
        onChange={setTab}
        className="self-start"
        options={[
          {
            value: 'calendar',
            label: (
              <span className="inline-flex items-center gap-1.5">
                <CalendarDays className="size-3.5" aria-hidden />
                Calendar
                {proposals > 0 && (
                  <Badge tone="brain" className="px-1.5 py-0 tabular-nums" title="Proposed by Athena, waiting for you">
                    {proposals}
                  </Badge>
                )}
              </span>
            ),
          },
          {
            value: 'inbox',
            label: (
              <span className="inline-flex items-center gap-1.5">
                <Inbox className="size-3.5" aria-hidden />
                Inbox
                {needReply > 0 && (
                  <Badge tone="mira" className="px-1.5 py-0 tabular-nums" title="Threads that need a reply">
                    {needReply}
                  </Badge>
                )}
              </span>
            ),
          },
          {
            value: 'people',
            label: (
              <span className="inline-flex items-center gap-1.5">
                <Users className="size-3.5" aria-hidden />
                People
                {toNudge > 0 && (
                  <Badge tone="life" className="px-1.5 py-0 tabular-nums" title="People to nudge">
                    {toNudge}
                  </Badge>
                )}
              </span>
            ),
          },
        ]}
      />

      {tab === 'calendar' && <CalendarTab />}
      {tab === 'inbox' && (comms ? <LiveInbox /> : <InboxTab />)}
      {tab === 'people' && <PeopleTab />}
    </div>
  )
}

/**
 * The inbox beside the calendar, in the app: the same live list and thread pane as the Communication tab (Gmail and
 * Outlook.com, prioritised, replies saved as drafts). Quick links, VIPs and the overview stay on Communication.
 */
function LiveInbox() {
  const mail = useSnap((d) => d.mail)
  const live = useSnap((d) => d.comms?.live === true)
  const navigate = useStore((s) => s.navigate)
  const [filter, setFilter] = useState<MailFilter>('priority')
  const [selected, setSelected] = useState<string | null>(null)
  const current = selected ? mail.find((m) => m.id === selected) : undefined
  return (
    <div className="grid items-start gap-3 @5xl/life:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)]">
      <MailList filter={filter} onFilter={setFilter} selected={selected} onSelect={setSelected} />
      <aside className="flex flex-col gap-3" aria-label="Thread">
        {current ? (
          <ThreadPane key={current.id} thread={current} live={live} onClose={() => setSelected(null)} />
        ) : (
          <Panel title="Pick a thread" subtitle="Its messages open here as plain text" icon={Inbox} area="life">
            <p className="text-[12.5px] text-muted">{live ? 'Replies are saved as drafts in your own mailbox; nothing is ever sent from this app.' : 'Sample mail. Connect Gmail or Outlook.com in Settings, Integrations.'}</p>
          </Panel>
        )}
        <button type="button" onClick={() => navigate('communication')} className="inline-flex cursor-pointer items-center gap-2 self-start rounded-lg border border-line-strong px-3 py-1.5 text-[12.5px] font-semibold text-fg transition hover:bg-tint/6">
          <MessagesSquare className="size-3.5 text-comms" aria-hidden /> Communication: overview, quick links, VIPs
        </button>
      </aside>
    </div>
  )
}
