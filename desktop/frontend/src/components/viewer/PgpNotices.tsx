import { emailsApi } from '../../api/client'
import { useEmailStore } from '../../store/emailStore'
import { useT } from '../../lib/i18n'
import { promptUnlockPgp } from '../../lib/pgpUnlock'
import type { EmailSummary, PgpStatus } from '../../types/email'

/**
 * Warnings above an OpenPGP message's body: it could not be opened (with an
 * Unlock button when the key is only locked), its signature should not be
 * trusted, or the sender's advertised key has changed.
 */
export function PgpNotices({ email, pgp }: { email: EmailSummary; pgp: PgpStatus }) {
  const t = useT()
  const showNotification = useEmailStore(s => s.showNotification)
  return (
    <>
    {pgp.encrypted && !pgp.decrypted && (
      <div role="alert" className="mb-4 rounded-xl border border-danger/30 bg-danger/8 px-4 py-3 text-[12.5px] text-danger flex items-center gap-3">
        <span className="flex-1">{pgp.error || t('This message is encrypted, and none of your keys can open it.')}</span>
        {pgp.locked && (
          <button
            onClick={async () => {
              if (!(await promptUnlockPgp())) return
              // Open it again now that the key can be used.
                            try {
                const fresh = await emailsApi.getBody(email.accountId, email.id, email.folder)
                if (useEmailStore.getState().selectedEmail?.id === email.id) useEmailStore.getState().setSelectedEmailBody(fresh)
              } catch { showNotification('error', t('Could not reload this message')) }
            }}
            className="btn-accent text-[11.5px] font-semibold px-3 py-1.5 rounded-lg flex-shrink-0"
          >
            {t('Unlock')}
          </button>
        )}
      </div>
    )}
    {(pgp.status === 'bad' || pgp.status === 'mismatch') && (
      <div role="alert" className="mb-4 rounded-xl border border-danger/30 bg-danger/8 px-4 py-3 text-[12.5px] text-danger">
        {pgp.status === 'bad'
          ? t('The signature on this message does not match its content. It may have been altered.')
          : t('This message is signed with a key that belongs to {signer}, not the sender. Treat it with suspicion.', { signer: pgp.signer || t('someone else') })}
      </div>
    )}
    {pgp.partial && (
      <div role="alert" data-testid="pgp-partial" className="mb-4 rounded-xl border border-danger/30 bg-danger/8 px-4 py-3 text-[12.5px] text-danger">
        {pgp.encrypted
          ? t('Only part of this message was encrypted. What is shown is the encrypted part; the rest is set apart below, and it could have been read or changed on the way.')
          : t('Only part of this message is signed. The badge covers what is shown here; the rest is set apart below, and the signature says nothing about it.')}
      </div>
    )}
    {pgp.learned?.changed && (
      <div role="alert" className="mb-4 rounded-xl border border-danger/30 bg-danger/8 px-4 py-3 text-[12.5px] text-danger">
        {t('{sender} is now advertising a different encryption key. Hermes kept the one you had. Confirm with them before trusting the new key.', { sender: pgp.learned.changed })}
      </div>
    )}
    </>
  )
}

/**
 * An encryption key learned from (or a different one advertised by) the
 * Autocrypt header of any message, encrypted or not.
 */
export function KeyEventNotice({ event }: { event: { learned?: string; changed?: string } }) {
  const t = useT()
  if (event.changed) {
    return (
      <div role="alert" className="mb-4 rounded-xl border border-danger/30 bg-danger/8 px-4 py-3 text-[12.5px] text-danger">
        {t('{sender} is now advertising a different encryption key. Hermes kept the one you had. Confirm with them before trusting the new key.', { sender: event.changed })}
      </div>
    )
  }
  if (event.learned) {
    return (
      <div role="status" className="mb-4 rounded-xl bg-accent/12 px-3.5 py-2.5 text-[12.5px] text-ink-2">
        {t('Hermes saved the encryption key {sender} publishes in their mail, so you can now send them encrypted messages.', { sender: event.learned })}
      </div>
    )
  }
  return null
}
