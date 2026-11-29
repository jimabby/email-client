// Incremental inbox sync, the provider side.
//
// Each provider service may offer two functions:
//
//   syncCursor(account)                 where the inbox stands right now
//   inboxChangesSince(account, cursor,  inbox messages added since that point,
//                     { watermark })    and the new position: { emails, cursor }
//
// Gmail answers from its history API, IMAP from UIDNEXT, Outlook from the
// server-stamped receive time. mailWatchService falls back to a full inbox scan
// when a provider has neither, when a cursor is missing, and when one throws
// the error below (a history id that aged out, a changed UIDVALIDITY, or more
// changes than an incremental pass should carry).

function syncCursorExpired(reason = 'The saved sync position is no longer valid') {
  return Object.assign(new Error(reason), { code: 'SYNC_CURSOR_EXPIRED' });
}

function isCursorExpired(err) {
  return err?.code === 'SYNC_CURSOR_EXPIRED';
}

module.exports = { syncCursorExpired, isCursorExpired };
