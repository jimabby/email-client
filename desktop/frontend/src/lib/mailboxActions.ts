import { useEmailStore } from '../store/emailStore'
import { createMailboxQueue, type MailboxAction } from '../../../../shared/mailboxQueue'
import { readPrivate, updatePrivate } from './privateStorage'
import { apiToken, authHeaders } from '../api/client'
import axios from 'axios'
const key = 'hermes-mailbox-actions'
const queue = createMailboxQueue({
  read: async () => readPrivate<MailboxAction[]>(key, []),
  update: fn => updatePrivate<MailboxAction[]>(key, items => fn(items || [])),
  uuid: () => crypto.randomUUID(), identity: () => apiToken() || '',
  send: item => axios.post(`/api/emails/${item.accountId}/message/${encodeURIComponent(item.emailId)}/${item.kind}`,
    { expectedMessageId: item.expectedMessageId, ...(item.kind === 'move' ? { folder: item.value } : item.kind === 'star' ? { starred: item.value } : {}) },
    { timeout: 60000, params: { folder: item.folder }, headers: { ...authHeaders(), 'X-Hermes-Action-Id': item.id, 'X-Hermes-Action-Created': String(item.created) } }),
})

export const mailboxActions = { ...queue, enqueue: (input: Parameters<typeof queue.enqueue>[0]) => {
  const state = useEmailStore.getState()
  const email = [...state.emails, ...(state.searchResults || [])].find(e => e.accountId === input.accountId && e.id === input.emailId)
  return queue.enqueue({ ...input, expectedMessageId: email?.messageId || (state.selectedEmail?.id === input.emailId ? state.selectedEmailBody?.messageId : undefined) })
} }
export async function queueBulk(accountId: string, emailIds: string[], kind: MailboxAction['kind'], folder = 'INBOX', value?: string | boolean) {
  const results = await Promise.allSettled(emailIds.map(emailId => mailboxActions.enqueue({ accountId, emailId, kind, folder, value })));
  const errors = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected').map(r => String(r.reason));
  return { succeeded: results.length - errors.length, failed: errors.length, errors };
}

mailboxActions.subscribe(() => window.dispatchEvent(new Event('hermes:refresh-list')))
