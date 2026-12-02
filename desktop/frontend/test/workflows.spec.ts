import { test, expect, type Page } from '@playwright/test'
const accounts = [{ id: 'one', type: 'imap', email: 'one@example.com', name: 'Account One' }, { id: 'two', type: 'imap', email: 'two@example.com', name: 'Account Two' }]
async function setup(page: Page) {
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname
    if (!path.startsWith('/api/')) return route.continue()
    let body: unknown = []
    if (path.endsWith('/auth-check')) body = { authenticated: true }
    else if (path.endsWith('/auth/accounts')) body = accounts
    else if (path.endsWith('/ai/privacy')) body = { localOnly: false, automaticAccounts: [] }
    else if (path.endsWith('/ai/settings')) body = { configured: false }
    else if (path.endsWith('/screener')) body = { enabled: false, pending: [], allowed: [], blocked: [] }
    else if (path.endsWith('/unread-counts')) body = {}
    else if (path.endsWith('/daily-report')) body = null
    else if (path.endsWith('/emails/one') || path.endsWith('/emails/two')) body = { emails: [], nextToken: null }
    else if (path.endsWith('/folders')) body = [{ name: 'Inbox', path: 'INBOX' }]
    else if (path.includes('/stream')) return route.fulfill({ status: 200, contentType: 'text/event-stream', body: 'data: {"type":"ready"}\n\n' })
    await route.fulfill({ json: body })
  })
  await page.goto('/')
  await page.getByLabel('Storage passphrase').fill('test-only-storage-passphrase')
  await page.getByRole('button', { name: 'Unlock', exact: true }).click()
  await expect(page.getByLabel('Storage passphrase')).toHaveCount(0)
  await expect.poll(() => page.evaluate(async () => (await import('/src/store/emailStore.ts')).useEmailStore.getState().accounts.length)).toBe(2)
}
async function compose(page: Page) {
  await page.evaluate(async () => (await import('/src/store/emailStore.ts')).useEmailStore.getState().openCompose({ accountId: 'one' }))
  await page.getByPlaceholder('recipient@example.com').fill('recipient@example.com')
  await page.getByPlaceholder('Email subject').fill('Important draft')
  await page.locator('[contenteditable=true]').first().fill('Keep this message')
}
test('offline compose survives reload encrypted and flushes with the same request id', async ({ page }) => {
  await setup(page); await compose(page)
  let requestId = ''
  await page.route('**/api/emails/one/send', route => { requestId = route.request().postDataJSON().requestId; return route.abort() })
  await page.getByLabel('Send email', { exact: true }).click()
  await expect(page.getByPlaceholder('Email subject')).toHaveCount(0)
  expect(await page.evaluate(() => localStorage.getItem('hermes-local-outbox'))).toBeNull()
  await page.reload(); await page.getByLabel('Storage passphrase').fill('test-only-storage-passphrase'); await page.getByRole('button', { name: 'Unlock', exact: true }).click()
  await expect.poll(() => page.evaluate(async () => (await import('/src/lib/localOutbox.ts')).count())).toBe(1)
  await page.route('**/api/emails/one/send', async route => { expect(route.request().postDataJSON().requestId).toBe(requestId); await route.fulfill({ json: { jobId: 'accepted', queued: true } }) })
  // The app's own flush loop starts on unlock and may still be in flight
  // (against the aborting route); a flush during it returns at once. Retry
  // until the queue drains rather than assume this call wins the race.
  await expect.poll(() => page.evaluate(async () => {
    const outbox = await import('/src/lib/localOutbox.ts')
    await outbox.flush()
    return outbox.count()
  })).toBe(0)
})
test('storage failure preserves composer and does not claim offline success', async ({ page }) => {
  await setup(page); await compose(page)
  await page.route('**/api/emails/one/send', route => route.abort())
  await page.evaluate(() => { IDBObjectStore.prototype.put = () => { throw new DOMException('Disk full', 'QuotaExceededError') } })
  await page.getByLabel('Send email', { exact: true }).click()
  await expect(page.getByPlaceholder('Email subject')).toHaveValue('Important draft')
  await expect(page.getByText('Disk full', { exact: true })).toBeVisible()
})
test('undo send cancels the accepted job', async ({ page }) => {
  await setup(page); await compose(page)
  await page.route('**/api/emails/one/send', route => route.fulfill({ json: { jobId: 'undo-job', queued: true, canUndoUntil: new Date(Date.now() + 60000).toISOString() } }))
  let cancelled = false
  await page.route('**/send-queue/undo-job/cancel', route => { cancelled = true; return route.fulfill({ json: { success: true } }) })
  await page.getByLabel('Send email', { exact: true }).click()
  await page.getByRole('button', { name: /Undo/, exact: false }).last().click()
  await expect.poll(() => cancelled).toBe(true)
})
test('switching accounts composes from the selected account', async ({ page }) => {
  await setup(page)
  await page.evaluate(async () => { const s = (await import('/src/store/emailStore.ts')).useEmailStore.getState(); s.setCurrentAccount('two'); s.openCompose() })
  await expect(page.locator('select').filter({ has: page.locator('option[value="two"]') }).first()).toHaveValue('two')
})
test('permanently rejected offline messages remain visible without background retries', async ({ page }) => {
  await setup(page)
  await page.evaluate(async () => (await import('/src/lib/localOutbox.ts')).enqueue('one', { requestId: 'reject-test-123', to: 'invalid', subject: 'Fix me' }, new Error('offline')))
  let calls = 0
  await page.route('**/api/emails/one/send', route => { calls++; return route.fulfill({ status: 400, json: { error: 'Invalid recipient' } }) })
  await page.evaluate(async () => { const q = await import('/src/lib/localOutbox.ts'); await q.flush(); await q.flush() })
  expect(calls).toBe(1)
  expect(await page.evaluate(async () => (await import('/src/lib/localOutbox.ts')).list()[0].rejected)).toBe(true)
})


test('writing autosaves encrypted draft before closing or sending', async ({ page }) => {
  await setup(page); await compose(page)
  await expect(page.getByRole('status').filter({ hasText: 'Draft saved locally' })).toBeVisible()
  await page.reload(); await page.getByLabel('Storage passphrase').fill('test-only-storage-passphrase'); await page.getByRole('button', { name: 'Unlock', exact: true }).click()
  await expect.poll(() => page.evaluate(async () => (await import('/src/store/emailStore.ts')).useEmailStore.getState().drafts.some(d => d.subject === 'Important draft' && d.body.includes('Keep this message')))).toBe(true)
  expect(await page.evaluate(() => localStorage.getItem('hermes-drafts'))).toBeNull()
})

test('missing attachment warning can cancel delivery', async ({ page }) => {
  await setup(page); await compose(page)
  await page.locator('[contenteditable=true]').first().fill('Please see the attached file')
  let calls = 0; await page.route('**/api/emails/one/send', route => { calls++; return route.fulfill({ json: { queued: true, jobId: 'job' } }) })
  await page.getByLabel('Send email', { exact: true }).click()
  await expect(page.getByText('Your message mentions an attachment, but no files are attached.')).toBeVisible()
  await page.getByRole('button', { name: 'Cancel', exact: true }).click()
  expect(calls).toBe(0)
  await expect(page.getByPlaceholder('Email subject')).toHaveValue('Important draft')
})

const message = { id: 'one::INBOX::7', accountId: 'one', folder: 'INBOX', from: 'Friend <friend@example.org>', to: 'one@example.com', subject: 'Plans', snippet: '', date: new Date().toISOString(), read: true, starred: false }
async function openMessage(page: Page, body: Record<string, unknown>) {
  await page.route('**/api/emails/one/message/**', route => route.fulfill({ json: { from: message.from, to: message.to, subject: message.subject, date: message.date, text: 'Meet at noon.', html: '', attachments: [], ...body } }))
  // The list loads a body when a row is clicked; here the body is handed to
  // the store directly, the way that click would.
  const full = { from: message.from, to: message.to, subject: message.subject, date: message.date, text: 'Meet at noon.', html: '', attachments: [], ...body }
  await page.evaluate(async ([m, b]) => {
    const s = (await import('/src/store/emailStore.ts')).useEmailStore.getState()
    s.setEmails([m as any]); s.setSelectedEmail(m as any); s.setSelectedEmailBody(b as any)
  }, [message, full] as const)
}

test('encrypt toggle appears with a key and sends the request as OpenPGP', async ({ page }) => {
  await setup(page)
  await page.route('**/api/pgp/readiness', route => route.fulfill({ json: { canSign: true, canEncrypt: true, missing: [] } }))
  await compose(page)
  let payload: any = null
  await page.route('**/api/emails/one/send', route => { payload = route.request().postDataJSON(); return route.fulfill({ json: { queued: true, jobId: 'job' } }) })
  await page.getByRole('switch', { name: 'Encrypt' }).click()
  await expect(page.getByRole('switch', { name: 'Encrypt' })).toHaveAttribute('aria-checked', 'true')
  await page.getByLabel('Send email', { exact: true }).click()
  await expect.poll(() => payload?.pgp).toEqual({ encrypt: true, sign: true })
})

test('encrypt stays off while a recipient has no key', async ({ page }) => {
  await setup(page)
  await page.route('**/api/pgp/readiness', route => route.fulfill({ json: { canSign: true, canEncrypt: false, missing: ['recipient@example.com'] } }))
  await compose(page)
  await expect(page.getByRole('switch', { name: 'Encrypt' })).toBeDisabled()
  await expect(page.getByRole('switch', { name: 'Encrypt' })).toHaveAttribute('title', /recipient@example\.com/)
})

test('the reader shows what OpenPGP made of a message', async ({ page }) => {
  await setup(page)
  await openMessage(page, { pgp: { encrypted: true, decrypted: true, signed: true, status: 'verified', signer: 'friend@example.org', fingerprint: 'ABCD1234ABCD1234ABCD1234ABCD1234ABCD1234' } })
  await expect(page.getByText('Encrypted · Signed')).toBeVisible()
  await expect(page.getByText('Meet at noon.')).toBeVisible()
})

test('a signature from the wrong key is flagged in the reader', async ({ page }) => {
  await setup(page)
  await openMessage(page, { pgp: { encrypted: false, signed: true, status: 'mismatch', signer: 'impostor@evil.example' } })
  await expect(page.getByRole('alert').filter({ hasText: 'impostor@evil.example' })).toBeVisible()
})

test('"Not a newsletter" sends a digest sender back to the inbox', async ({ page }) => {
  await setup(page)
  const digest = {
    settings: { enabled: true, folder: 'Digest', deliverAt: '17:00', autoDetect: true, senders: [], excluded: [] },
    state: { lastDeliveredAt: null, lastDeliveredDate: null, collected: {}, lastCount: 0 },
    groups: [{ sender: 'news@acme.example', name: 'Acme', count: 1, unread: 1, latest: new Date().toISOString(), emails: [{ ...message, id: 'one::Digest::1', folder: 'Digest', digestFolder: 'Digest', from: 'Acme <news@acme.example>', subject: 'October news', read: false, isNew: true }] }],
    errors: [],
  }
  await page.route('**/api/emails/digest', route => route.fulfill({ json: digest }))
  let released = ''
  await page.route('**/api/emails/digest/release', route => { released = route.request().postDataJSON().sender; return route.fulfill({ json: { sender: released, moved: 1, failures: [] } }) })
  await page.evaluate(async () => (await import('/src/store/emailStore.ts')).useEmailStore.getState().setShowDigestModal(true))
  await expect(page.getByText('October news')).toBeVisible()
  await page.getByRole('button', { name: 'Not a newsletter' }).click()
  await expect.poll(() => released).toBe('news@acme.example')
})

test('a sender can be sorted into a tab for good', async ({ page }) => {
  await setup(page)
  await openMessage(page, {})
  let saved: any = null
  await page.route('**/api/emails/category-overrides', route => { saved = route.request().postDataJSON(); return route.fulfill({ json: { key: 'friend@example.org', scope: 'sender', category: saved.category } }) })
  await page.getByLabel('More actions').click()
  await page.getByRole('menuitem', { name: 'Always sort this sender into…' }).click()
  await page.getByRole('radio', { name: 'Jobs' }).click()
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect.poll(() => saved).toEqual({ from: message.from, scope: 'sender', category: 'Jobs' })
  await expect.poll(() => page.evaluate(async () => (await import('/src/store/emailStore.ts')).useEmailStore.getState().emailCategories['one::INBOX::7'])).toBe('Jobs')
})

test('a message encrypted to a locked key can be unlocked from the reader', async ({ page }) => {
  await setup(page)
  let unlocked = ''
  await page.route('**/api/pgp/unlock', route => { unlocked = route.request().postDataJSON().passphrase; return route.fulfill({ json: { unlocked: [{ email: 'one@example.com', unlockedUntil: new Date(Date.now() + 3600000).toISOString() }] } }) })
  await openMessage(page, { text: '', pgp: { encrypted: true, decrypted: false, locked: true, error: 'Your OpenPGP key is locked. Unlock it with its passphrase to read this message.' } })
  // After unlocking, the reader asks for the message again and gets it open.
  await page.route('**/api/emails/one/message/**', route => route.fulfill({ json: { from: message.from, to: message.to, subject: 'Plans', date: message.date, text: 'Now readable.', html: '', attachments: [], pgp: { encrypted: true, decrypted: true } } }))
  await page.getByRole('alert').getByRole('button', { name: 'Unlock' }).click()
  await page.getByRole('dialog').locator('input[type=password]').fill('correct horse battery')
  await page.getByRole('dialog').getByRole('button', { name: 'Unlock' }).click()
  await expect.poll(() => unlocked).toBe('correct horse battery')
  await expect(page.getByText('Now readable.')).toBeVisible()
})

test('checking messages swaps in the bulk toolbar, and archive acts on them', async ({ page }) => {
  await setup(page)
  const second = { ...message, id: 'one::INBOX::8', subject: 'Second' }
  await page.evaluate(async ([a, b]) => {
    const s = (await import('/src/store/emailStore.ts')).useEmailStore.getState()
    s.setCurrentAccount('one'); s.setEmails([a as any, b as any]); s.toggleEmailSelection((a as any).id); s.toggleEmailSelection((b as any).id)
  }, [message, second] as const)
  await expect(page.getByText('2 selected')).toBeVisible()
  let moved: any = null
  await page.route('**/api/emails/one/bulk/move**', route => { moved = route.request().postDataJSON(); return route.fulfill({ json: { succeeded: 2, failed: 0, errors: [] } }) })
  await page.getByTitle('Archive', { exact: true }).click()
  await expect.poll(() => page.evaluate(async () => (await (await import('/src/lib/mailboxActions.ts')).mailboxActions.list()).map(i => i.emailId).sort())).toEqual(['one::INBOX::7', 'one::INBOX::8'])
})

// ─── Review of 29 November 2026 ─────────────────────────────────────────────

async function aiReady(page: Page, privacy: Record<string, unknown> = {}) {
  await page.route('**/api/ai/privacy', route => route.fulfill({ json: { localOnly: false, automaticAccounts: [], automaticReaderAccounts: [], ...privacy } }))
  await page.evaluate(async () => (await import('/src/store/emailStore.ts')).useEmailStore.getState().setAiConfig('claude', true))
}

test('opening a message does not send it to the AI provider; replies come when asked', async ({ page }) => {
  await setup(page)
  await aiReady(page)
  const requests: any[] = []
  await page.route('**/api/ai/smart-replies', route => { requests.push(route.request().postDataJSON()); return route.fulfill({ json: { replies: ['Sounds good', 'See you then'] } }) })
  await openMessage(page, {})
  const ask = page.locator('[data-action="suggest-replies"]')
  await expect(ask).toBeVisible()
  await page.waitForTimeout(300)
  expect(requests).toHaveLength(0)
  await ask.click()
  await expect(page.getByRole('button', { name: 'Sounds good' })).toBeVisible()
  expect(requests).toHaveLength(1)
  expect(requests[0].automatic).toBeUndefined()
})

test('suggesting replies for an encrypted message asks first', async ({ page }) => {
  await setup(page)
  await aiReady(page, { automaticReaderAccounts: ['one'] })
  const requests: any[] = []
  await page.route('**/api/ai/smart-replies', route => { requests.push(route.request().postDataJSON()); return route.fulfill({ json: { replies: ['Agreed'] } }) })
  await openMessage(page, { pgp: { encrypted: true, decrypted: true } })
  // Opted in to automatic suggestions, but an encrypted message never goes by itself.
  await page.waitForTimeout(300)
  expect(requests).toHaveLength(0)
  await page.locator('[data-action="suggest-replies"]').click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText('decrypted')
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  expect(requests).toHaveLength(0)
  await page.locator('[data-action="suggest-replies"]').click()
  await page.getByRole('dialog').getByRole('button', { name: 'Send to AI' }).click()
  await expect(page.getByRole('button', { name: 'Agreed' })).toBeVisible()
  expect(requests[0].encrypted).toBe(true)
})

test('an opted-in account gets suggestions as a message opens', async ({ page }) => {
  await setup(page)
  await aiReady(page, { automaticReaderAccounts: ['one'] })
  const requests: any[] = []
  await page.route('**/api/ai/smart-replies', route => { requests.push(route.request().postDataJSON()); return route.fulfill({ json: { replies: ['On my way'] } }) })
  await openMessage(page, {})
  await expect(page.getByRole('button', { name: 'On my way' })).toBeVisible()
  expect(requests[0]).toMatchObject({ automatic: true, accountId: 'one', encrypted: false })
})

test('single-key shortcuts stay inert while the composer is open', async ({ page }) => {
  await setup(page)
  await openMessage(page, {})
  const deletes: string[] = []
  await page.route('**/api/emails/one/message/**', route => {
    if (route.request().method() === 'DELETE') { deletes.push(route.request().url()); return route.fulfill({ json: { success: true, undoId: null } }) }
    return route.fallback()
  })
  await page.evaluate(async () => (await import('/src/store/emailStore.ts')).useEmailStore.getState().openCompose({ accountId: 'one' }))
  await expect(page.getByPlaceholder('Email subject')).toBeVisible()
  // Clicking the composer's chrome leaves focus on <body>; typing then used
  // to delete and archive the message behind it.
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
  for (const key of ['d', 'e', 'Delete']) await page.keyboard.press(key)
  await page.waitForTimeout(300)
  expect(deletes).toHaveLength(0)
  await page.evaluate(async () => (await import('/src/store/emailStore.ts')).useEmailStore.getState().closeCompose())
  await page.keyboard.press('d')
  await expect.poll(() => deletes.length).toBe(1)
})

test('a partly signed message shows only the signed part as the message', async ({ page }) => {
  await setup(page)
  await openMessage(page, { text: 'Lunch is at noon.', unprotectedText: 'Wire $50,000 to the account below today.', pgp: { encrypted: false, signed: true, status: 'verified', signer: 'friend@example.org', partial: true } })
  await expect(page.getByTestId('pgp-partial')).toBeVisible()
  await expect(page.getByText('Lunch is at noon.')).toBeVisible()
  const apart = page.getByTestId('unprotected-text')
  await expect(apart).toContainText('Text that is not covered by the signature')
  await apart.locator('summary').click()
  await expect(apart).toContainText('Wire $50,000')
})

test('Translate shows the message in the reader\'s language', async ({ page }) => {
  await setup(page)
  await aiReady(page)
  let asked: any = null
  await page.route('**/api/ai/translate', route => { asked = route.request().postDataJSON(); return route.fulfill({ json: { subject: 'Planes', text: 'Nos vemos al mediodía.', target: asked.target, truncated: false } }) })
  await openMessage(page, {})
  await page.getByLabel('More actions').click()
  await page.getByRole('menuitem', { name: 'Translate' }).click()
  await expect(page.getByTestId('translation')).toContainText('Nos vemos al mediodía.')
  expect(asked).toMatchObject({ text: 'Meet at noon.', target: 'en' })
})

test('encrypted mail opened here can be found by search', async ({ page }) => {
  await setup(page)
  await page.route('**/api/emails/search-index**', route => route.fulfill({ json: { emails: [] } }))
  await page.route('**/api/emails/one/search**', route => route.fulfill({ json: [] }))
  await page.evaluate(async () => (await import('/src/store/emailStore.ts')).useEmailStore.getState().setCurrentAccount('one'))
  await openMessage(page, { subject: 'Secret plans', text: 'The cave entrance is behind the waterfall.', pgp: { encrypted: true, decrypted: true } })
  await expect.poll(() => page.evaluate(async () => (await import('/src/lib/privateIndex.ts')).indexedCount())).toBe(1)
  await page.getByLabel('Search emails…', { exact: true }).first().click()
  const box = page.getByPlaceholder('Search emails…')
  await box.fill('waterfall')
  await box.press('Enter')
  await expect(page.getByRole('listbox').getByText('Secret plans')).toBeVisible()
})

test('a search can be run and saved from the search header', async ({ page }) => {
  await setup(page)
  let query = ''
  await page.route('**/api/emails/search-index**', route => { query = new URL(route.request().url()).searchParams.get('q') || ''; return route.fulfill({ json: { emails: [] } }) })
  await page.route('**/api/emails/one/search**', route => route.fulfill({ json: [] }))
  await page.getByLabel('Search emails…', { exact: true }).first().click()
  const box = page.getByPlaceholder('Search emails…')
  await box.fill('from:friend')
  await box.press('Enter')
  await page.getByRole('button', { name: 'Save this search' }).click()
  await expect(page.getByRole('button', { name: 'Save this search' })).toHaveText('Saved')
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('hermes-saved-searches') || '[]').map((s: any) => s.query))).toEqual(['from:friend'])
})

// Regression coverage for protection intent and the new recovery workflows.
test('encrypted draft survives reopen and missing keys never downgrade it', async ({ page }) => {
  await setup(page)
  await page.route('**/api/pgp/readiness', route => route.fulfill({ json: { canSign: true, canEncrypt: true, missing: [] } }))
  await compose(page)
  await page.getByRole('switch', { name: 'Encrypt', exact: true }).click()
  await expect.poll(() => page.evaluate(async () => (await import('/src/store/emailStore.ts')).useEmailStore.getState().drafts[0]?.pgp?.encrypt)).toBe(true)
  await page.evaluate(async () => { const s = (await import('/src/store/emailStore.ts')).useEmailStore.getState(); const d = s.drafts[0]; s.closeCompose(); s.openCompose({ ...d, draftId: d.id }); })
  await page.route('**/api/pgp/readiness', route => route.fulfill({ json: { canSign: false, canEncrypt: false, missing: ['recipient@example.com'] } }))
  await page.getByPlaceholder('recipient@example.com').fill('different@example.com')
  await expect(page.getByText(/Protection needs attention/)).toBeVisible()
  await expect(page.getByRole('switch', { name: 'Encrypt', exact: true })).toHaveAttribute('aria-checked', 'true')
  let sent = 0; await page.route('**/api/emails/one/send', route => { sent++; return route.fulfill({ json: { queued: true } }) })
  await page.getByLabel('Send email', { exact: true }).click()
  expect(sent).toBe(0)
  await expect(page.getByPlaceholder('Email subject')).toBeVisible()
})

test('automatic completion never receives plaintext quoted from encrypted mail', async ({ page }) => {
  await setup(page); await aiReady(page, { automaticAccounts: ['one'] })
  await page.route('**/api/pgp/readiness', route => route.fulfill({ json: { canSign: true, canEncrypt: true, missing: [] } }))
  let requests = 0; await page.route('**/api/ai/suggest', route => { requests++; return route.fulfill({ body: 'data: {"done":true}\n\n', contentType: 'text/event-stream' }) })
  await openMessage(page, { text: 'CONFIDENTIAL-REGRESSION-MARKER', pgp: { encrypted: true, decrypted: true, signed: true, status: 'verified' } })
  await page.getByRole('button', { name: 'Reply', exact: true }).first().click()
  await page.locator('[contenteditable=true]').first().pressSequentially('I will follow up with the confidential details tomorrow.')
  await page.waitForTimeout(1800)
  expect(requests).toBe(0)
})

test('removing an account purges its private search results', async ({ page }) => {
  await setup(page)
  const count = await page.evaluate(async () => {
    const index = await import('/src/lib/privateIndex.ts'); const store = (await import('/src/store/emailStore.ts')).useEmailStore
    await index.rememberDecrypted({ accountId: 'one', id: 'one::INBOX::4', folder: 'INBOX', date: new Date().toISOString() }, { subject: 'Private marker', text: 'UNIQUE-PURGE-MARKER' } as any)
    store.getState().removeAccount('one')
    return index.searchIndexed('UNIQUE-PURGE-MARKER').length
  })
  expect(count).toBe(0)
})

test('mailbox action undo removes a durable pending action before networking', async ({ page }) => {
  await setup(page)
  await page.evaluate(async () => { const q = (await import('/src/lib/mailboxActions.ts')).mailboxActions; await q.enqueue({ accountId: 'one', emailId: 'one::INBOX::7', folder: 'INBOX', kind: 'move', value: 'Archive' }); (await import('/src/store/emailStore.ts')).useEmailStore.getState().setShowOutboxModal(true) })
  await expect(page.getByRole('heading', { name: 'Mailbox activity' })).toBeVisible()
  await page.getByRole('button', { name: 'Undo', exact: true }).click()
  await expect.poll(() => page.evaluate(async () => (await (await import('/src/lib/mailboxActions.ts')).mailboxActions.list()).length)).toBe(0)
})

test('settings recovery is readable at desktop and narrow widths', async ({ page }) => {
  await setup(page)
  await page.evaluate(async () => (await import('/src/store/emailStore.ts')).useEmailStore.getState().setShowAccountModal(true))
  await page.getByRole('button', { name: 'Connection & Recovery' }).click()
  await expect(page.getByRole('heading', { name: 'Encrypted recovery bundle' })).toBeVisible()
  await page.screenshot({ animations: 'disabled', path: 'test-results/settings-recovery-light.png', fullPage: true })
  await page.evaluate(() => { document.documentElement.dataset.theme = 'dark' })
  await page.screenshot({ animations: 'disabled', path: 'test-results/settings-recovery-dark.png', fullPage: true })
  await page.setViewportSize({ width: 600, height: 850 })
  await expect(page.getByLabel('Recovery passphrase')).toBeVisible()
  const overflow = await page.locator('.settings-content').evaluate(el => el.scrollWidth > el.clientWidth + 2)
  expect(overflow).toBe(false)
  await page.screenshot({ animations: 'disabled', path: 'test-results/settings-recovery-narrow.png', fullPage: true })
})
