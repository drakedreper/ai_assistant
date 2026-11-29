import type { MailThread, MailThreadDetail } from '@ai-assistant/shared'
import { ExternalLink, FileText, MessagesSquare, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { loadThread, safeMailLink, saveDraft } from '../../api/commsClient'
import { describeApiError } from '../../api/http'
import { Button, Panel } from '../../components/ui'
import { cn } from '../../lib/cn'
import { timeAgo } from '../../lib/format'
import { useSnap, useStore } from '../../state/store'
import { INPUT_CLS } from '../settings/components/Atoms'
import { OpenInMailbox } from './parts'

/** One thread: its messages (fetched on demand, plain text only) and a reply saved as a draft in your own mailbox. */
export function ThreadPane({ thread, live, onClose }: { thread: MailThread; live: boolean; onClose: () => void }) {
  const now = useStore((s) => s.now)
  const [detail, setDetail] = useState<MailThreadDetail | null>(null)
  const [loading, setLoading] = useState(live)
  const [error, setError] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState<{ link?: string; to?: string } | null>(null)

  useEffect(() => {
    if (!live) return
    let gone = false
    loadThread(thread.id).then(
      (d) => !gone && (setDetail(d), setLoading(false)),
      (err: unknown) => !gone && (setError(describeApiError(err)), setLoading(false)),
    )
    return () => {
      gone = true
    }
  }, [thread.id, live])

  const save = async () => {
    setSaving(true)
    setError(null)
    try {
      setSaved(await saveDraft(thread.id, draft))
      setDraft('')
    } catch (err) {
      setError(describeApiError(err))
    } finally {
      setSaving(false)
    }
  }

  // On a narrow window the pane sits below the list: bring it into view when a thread opens.
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = box.current
    if (!el) return
    const r = el.getBoundingClientRect()
    if (r.top < 0 || r.top > window.innerHeight - 120) el.scrollIntoView({ block: 'start', behavior: 'smooth' })
  }, [thread.id])

  const draftLink = safeMailLink(saved?.link)
  const mailbox = thread.account === 'microsoft' ? 'Outlook' : 'Gmail'
  // Drafts left unticked at sign-in: no reply box, and a note on how to turn it on.
  const draftsAllowed = useSnap((d) => d.comms?.accounts.find((a) => a.provider === thread.account)?.permissions?.drafts) !== false

  return (
    <div ref={box} className="scroll-mt-3">
    <Panel
      title={thread.subject}
      subtitle={`${thread.from} · ${timeAgo(thread.receivedAt, now)}`}
      icon={MessagesSquare}
      area="life"
      actions={
        <Button size="xs" variant="ghost" aria-label="Close the thread" onClick={onClose}>
          <X className="size-3.5" aria-hidden />
        </Button>
      }
    >
      <div className="flex flex-wrap items-center gap-2">
        <OpenInMailbox thread={thread} />
        {(thread.priority?.reasons.length ?? 0) > 0 && <span className="text-[11.5px] font-semibold text-comms">{thread.priority!.reasons.join(' · ')}</span>}
      </div>

      <div className="mt-3 flex max-h-[420px] flex-col gap-2.5 overflow-y-auto pr-1" data-sensitive>
        {!live && (
          <>
            <p className="text-[12.5px] text-muted">{thread.snippet}</p>
            <p className="text-[11.5px] text-faint">Sample thread. Connect Gmail or Outlook.com in Settings, Integrations to read whole threads and save reply drafts.</p>
          </>
        )}
        {loading && <p className="text-[12px] text-faint">Loading the messages…</p>}
        {detail?.messages.map((m) => (
          <article key={m.id} className={cn('rounded-xl border px-3 py-2.5', m.fromMe ? 'border-comms/25 bg-comms/[0.05]' : 'border-line bg-tint/[0.02]')}>
            <header className="flex items-center gap-2 text-[11.5px]">
              <span className="font-semibold text-fg">{m.fromMe ? 'You' : m.from}</span>
              {!m.fromMe && m.fromEmail && <span className="truncate text-faint">{m.fromEmail}</span>}
              <span className="ml-auto shrink-0 text-faint">{timeAgo(m.sentAt, now)}</span>
            </header>
            <p className="mt-1.5 text-[12.5px] leading-relaxed whitespace-pre-wrap text-fg/90">{m.body}</p>
            {m.truncated && <p className="mt-1 text-[11px] text-faint">Long message: the rest is in {mailbox}.</p>}
          </article>
        ))}
      </div>

      {live && !draftsAllowed && <p className="mt-3 border-t border-line pt-3 text-[12px] text-faint">Drafts were left unticked when you signed in to {mailbox}. Sign in again in Settings, Integrations and tick them to reply from here.</p>}
      {live && draftsAllowed && (
        <section aria-labelledby={`draft-${thread.id}`} className="mt-3 flex flex-col gap-2 border-t border-line pt-3">
          <h3 id={`draft-${thread.id}`} className="flex items-center gap-1.5 text-[12.5px] font-semibold text-fg">
            <FileText className="size-3.5 text-comms" aria-hidden /> Reply as a draft
          </h3>
          <textarea
            className={cn(INPUT_CLS, 'h-28 resize-y py-2 leading-relaxed')}
            placeholder={`Write your reply. It is saved in ${mailbox} drafts; you send it from there.`}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            maxLength={20_000}
            aria-label="Reply text"
          />
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="outline" disabled={saving || draft.trim().length === 0} onClick={() => void save()}>
              {saving ? 'Saving…' : `Save to ${mailbox} drafts`}
            </Button>
            {saved && (
              <span className="text-[12px] text-ok">
                Saved in {mailbox} drafts{saved.to ? <>, addressed to <span className="font-semibold">{saved.to}</span></> : null}, not sent.{' '}
                {draftLink && (
                  <a className="inline-flex items-center gap-1 underline" href={draftLink} target="_blank" rel="noopener noreferrer">
                    Open it <ExternalLink className="size-3" aria-hidden />
                  </a>
                )}
              </span>
            )}
          </div>
        </section>
      )}
      {error && (
        <p role="alert" className="mt-3 rounded-lg border border-bad/30 bg-bad/10 px-3 py-2 text-[12px] text-bad">
          {error}
        </p>
      )}
    </Panel>
    </div>
  )
}
