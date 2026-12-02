import { createMailboxQueue, type MailboxAction } from '../../shared/mailboxQueue';
import { sealedStore, cachedMessageIdentity } from './offline';
import { useAppStore } from './store';
import * as Crypto from 'expo-crypto';
import axios from 'axios';
const empty = () => ({ items: [] as MailboxAction[] });
const queue = createMailboxQueue({
  read: () => sealedStore('mailbox-actions', empty, s => s.items, false),
  update: fn => sealedStore('mailbox-actions', empty, s => { s.items = fn(s.items); }, true),
  uuid: () => Crypto.randomUUID(), identity: () => JSON.stringify([useAppStore.getState().serverUrl, useAppStore.getState().apiToken]),
  send: item => {
    const { serverUrl, apiToken } = useAppStore.getState();
    return axios.post(`${serverUrl}/api/emails/${item.accountId}/message/${encodeURIComponent(item.emailId)}/${item.kind}`,
      { expectedMessageId: item.expectedMessageId, ...(item.kind === 'move' ? { folder: item.value } : item.kind === 'star' ? { starred: item.value } : {}) },
      { timeout: 60000, params: { folder: item.folder }, headers: { Authorization: `Bearer ${apiToken}`, 'X-Hermes-Action-Id': item.id, 'X-Hermes-Action-Created': String(item.created) } });
  },
});

export const mailboxActions = { ...queue, enqueue: async (input: Parameters<typeof queue.enqueue>[0]) => {
  const identity = useAppStore.getState().serverUrl + useAppStore.getState().apiToken;
  const expectedMessageId = await cachedMessageIdentity(input.emailId);
  if (identity !== useAppStore.getState().serverUrl + useAppStore.getState().apiToken) throw new Error('Server connection changed. Reopen this mailbox.');
  return queue.enqueue({ ...input, expectedMessageId });
} };
mailboxActions.subscribe(() => { import('./backgroundOutbox').then(m => m.resumeBackgroundDeliveryIfNeeded()).catch(() => {}); });
