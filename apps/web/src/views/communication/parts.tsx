import type { MailThread } from '@ai-assistant/shared'
import { ExternalLink } from 'lucide-react'
import { safeMailLink } from '../../api/commsClient'
import { cn } from '../../lib/cn'

/** G for Gmail, O for Outlook.com. */
export function AccountMark({ account }: { account: MailThread['account'] }) {
  if (!account) return null
  return (
    <span
      className={cn('grid size-6 shrink-0 place-items-center rounded-md text-[10.5px] font-extrabold', account === 'google' ? 'bg-bad/10 text-bad' : 'bg-world/12 text-world')}
      title={account === 'google' ? 'Gmail' : 'Outlook.com'}
      aria-label={account === 'google' ? 'Gmail' : 'Outlook.com'}
    >
      {account === 'google' ? 'G' : 'O'}
    </span>
  )
}

/** Open the thread in Gmail or Outlook on the web (only a plain https link from the provider). */
export function OpenInMailbox({ thread }: { thread: MailThread }) {
  const link = safeMailLink(thread.webLink)
  if (!link) return null
  return (
    <a href={link} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1.5 rounded-lg border border-line-strong px-2.5 py-1 text-[12px] font-medium text-fg transition hover:bg-tint/6">
      <ExternalLink className="size-3.5" aria-hidden /> Open in {thread.account === 'microsoft' ? 'Outlook' : 'Gmail'}
    </a>
  )
}
