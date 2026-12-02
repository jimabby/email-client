export interface MailboxAction {
  id: string; created: number; accountId: string; emailId: string; folder: string;
  kind: 'read' | 'unread' | 'star' | 'move'; value?: string | boolean; expectedMessageId?: string;
  status: 'pending' | 'sending' | 'conflict' | 'done'; error?: string; leaseUntil?: number; nextAttemptAt?: number; attempts?: number;
}
export function createMailboxQueue(adapter: {
  read: () => Promise<MailboxAction[]>;
  update: (fn: (items: MailboxAction[]) => MailboxAction[]) => Promise<unknown>;
  send: (item: MailboxAction) => Promise<unknown>;
  uuid: () => string; identity: () => string;
}) {
  let busy = false;
  const listeners = new Set<() => void>();
  const changed = () => { for (const listener of listeners) listener(); };
  async function flush() {
    if (busy) return;
    busy = true;
    let dirty = false;
    const identity = adapter.identity();
    try {
      for (const item of await adapter.read()) {
        if (identity !== adapter.identity()) break;
        if (!['pending', 'sending'].includes(item.status) || Date.now() - item.created < 10000 || (item.nextAttemptAt || 0) > Date.now()) continue;
        // Persist before networking. A lost response repeats the same receipt ID.
        let claimed = false;
        await adapter.update(items => items.map(i => {
          if (i.id !== item.id || !['pending', 'sending'].includes(i.status) || (i.leaseUntil || 0) > Date.now()) return i;
          claimed = true; return { ...i, status: 'sending', leaseUntil: Date.now() + 75000 };
        }));
        if (!claimed) continue;
        dirty = true; changed();
        try {
          await adapter.send(item);
          if (identity !== adapter.identity()) break;
          await adapter.update(items => items.map(i => i.id === item.id ? { ...i, status: 'done', error: undefined } : i));
        } catch (e: any) {
          if (identity !== adapter.identity()) break;
          const conflict = !!e?.response && e.response.status < 500;
          await adapter.update(items => items.map(i => i.id === item.id ? { ...i, leaseUntil: 0, attempts: (i.attempts || 0) + 1, nextAttemptAt: Date.now() + Math.min(300000, 15000 * Math.pow(2, i.attempts || 0)), status: conflict ? 'conflict' : 'sending', error: conflict ? String(e.response?.data?.error || e.message) : 'Waiting for a connection; the same action will be reconciled safely.' } : i));
          if (!conflict) break;
        }
      }
    } finally { busy = false; if (dirty) changed(); }
  }
  return {
    list: adapter.read, flush,
    subscribe(fn: () => void) { listeners.add(fn); return () => { listeners.delete(fn); }; },
    async enqueue(input: Omit<MailboxAction, 'id' | 'created' | 'status'>) {
      const item: MailboxAction = { ...input, id: adapter.uuid(), created: Date.now(), status: 'pending' };
      await adapter.update(items => {
        if (items.some(i => i.accountId === input.accountId && i.emailId === input.emailId && (i.status === 'conflict' || (i.kind === 'move' && i.status !== 'done')))) throw new Error('This message already has a queued action. Undo it or wait for synchronization in Outbox.');
        items = items.filter(i => !(i.status === 'pending' && i.accountId === input.accountId && i.emailId === input.emailId && (i.kind === input.kind || (['read', 'unread'].includes(i.kind) && ['read', 'unread'].includes(input.kind)))))
        const kept = items.filter(i => i.status !== 'done').concat(items.filter(i => i.status === 'done').slice(-49));
        if (kept.length >= 500) throw new Error('The action queue is full. Resolve pending actions in Outbox.');
        return [...kept, item];
      });
      changed();
      return { success: true, queued: true, undoId: null, fromFolder: item.folder };
    },
    async dismiss(id: string) {
      await adapter.update(items => {
        if (items.find(i => i.id === id)?.status === 'sending') throw new Error('This action is being reconciled. Check the mailbox when connected.');
        return items.filter(i => i.id !== id);
      }); changed();
    },
  };
}

export function projectMailboxActions<T extends { id: string; accountId: string; read?: boolean; starred?: boolean }>(emails: T[], actions: MailboxAction[]): T[] {
  let result = emails;
  for (const action of actions.filter(i => i.status === 'pending' || i.status === 'sending')) {
    const match = (e: T) => e.id === action.emailId && e.accountId === action.accountId;
    if (action.kind === 'move') result = result.filter(e => !match(e));
    else result = result.map(e => !match(e) ? e : { ...e, ...(action.kind === 'star' ? { starred: !!action.value } : { read: action.kind === 'read' }) });
  }
  return result;
}
