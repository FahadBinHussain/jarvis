/**
 * Mapping Graph's message resource into the stored row shape (the
 * same MessageRow the gmail envelope produces, so the mirror and the
 * shell never learn which provider a row came from).
 *
 * Folder truth: graph labels nothing -- a message sits IN a folder and
 * carries parentFolderId. The synthesized labelIds put the gmail names
 * on it (INBOX / SPAM / TRASH / SENT / ARCHIVE) so the shell's folder
 * filter (@> ARRAY['INBOX']) works unchanged across providers, and
 * the flags ride the same names too: UNREAD when isRead is false,
 * STARRED when flag.flagStatus is 'flagged', IMPORTANT on high
 * importance.
 */

import type { MessageRow } from './envelope.js';
import type { GraphMessage } from './microsoft.js';

/** well-known folder name -> the label the shell's folders use. */
export const FOLDER_LABELS: Record<string, string> = {
  inbox: 'INBOX',
  junkemail: 'SPAM',
  deleteditems: 'TRASH',
  sentitems: 'SENT',
  archive: 'ARCHIVE',
  drafts: 'DRAFT',
};

/** every label that names a folder (a row carries at most one). */
export const FOLDER_LABEL_SET: ReadonlySet<string> = new Set(Object.values(FOLDER_LABELS));

/** should a folder-delta @removed marker delete the stored row? only
 *  when the row still lives in the folder being walked. a move reads
 *  as @removed in the source folder AND as an upsert in the
 *  destination folder; if the destination pass already landed, the
 *  row wears the destination's label and the source marker is the
 *  stale half of the move -- deleting on it would drop a live
 *  message. a row with no folder label is never deleted on a marker
 *  either: its folder is outside the walked set, so no marker in
 *  this pass can speak for it. */
export function shouldDropRemoved(currentLabelIds: string[], walkedFolderLabel: string): boolean {
  const current = currentLabelIds.find((l) => FOLDER_LABEL_SET.has(l));
  return current === walkedFolderLabel;
}

function formatAddress(a: { emailAddress?: { name?: string; address?: string } } | undefined): { name: string; email: string } {
  return { name: a?.emailAddress?.name ?? '', email: a?.emailAddress?.address ?? '' };
}

export function toMsRow(message: GraphMessage, folderNameById: Map<string, string>, withBody: boolean): MessageRow {
  const from = formatAddress(message.from);
  const to = (message.toRecipients ?? [])
    .map((r) => {
      const a = formatAddress(r);
      return a.name ? `${a.name} <${a.email}>` : a.email;
    })
    .filter((s) => s !== '')
    .join(', ');
  const labels: string[] = [];
  const folderLabel = message.parentFolderId ? FOLDER_LABELS[folderNameById.get(message.parentFolderId) ?? ''] : undefined;
  if (folderLabel) labels.push(folderLabel);
  if (message.isRead === false) labels.push('UNREAD');
  if (message.flag?.flagStatus === 'flagged') labels.push('STARRED');
  if (message.importance === 'high') labels.push('IMPORTANT');
  const received = message.receivedDateTime ? Date.parse(message.receivedDateTime) : NaN;
  let bodyText: string | null = null;
  let bodyHtml: string | null = null;
  if (withBody && message.body?.content) {
    if ((message.body.contentType ?? '').toLowerCase() === 'html') bodyHtml = message.body.content;
    else bodyText = message.body.content;
  }
  return {
    gmailId: message.id,
    threadId: message.conversationId ?? '',
    internalDate: Number.isFinite(received) && received > 0 ? received : 0,
    fromAddr: from.email,
    fromName: from.name,
    toAddr: to,
    subject: message.subject ?? '',
    snippet: message.bodyPreview ?? '',
    labelIds: labels,
    hasAttachment: message.hasAttachments ?? false,
    bodyText,
    bodyHtml,
  };
}

/** one write the modify endpoint decomposes into for an outlook
 *  message: a property patch, or a folder move. */
export type MsModifyOp =
  | { kind: 'patch'; patch: { isRead?: boolean; flag?: { flagStatus: string } } }
  | { kind: 'move'; destinationId: string };

/** translate the shell's gmail label verbs into graph writes. only
 *  UNREAD, STARRED and INBOX moves have outlook equivalents; anything
 *  else is a loud error, never a silent no-op -- the caller asked for
 *  a change graph cannot express in this engine. */
export function planMsModify(addLabelIds: string[], removeLabelIds: string[]): MsModifyOp[] {
  const ops: MsModifyOp[] = [];
  const patch: { isRead?: boolean; flag?: { flagStatus: string } } = {};
  for (const label of addLabelIds) {
    if (label === 'UNREAD') patch.isRead = false;
    else if (label === 'STARRED') patch.flag = { flagStatus: 'flagged' };
    else if (label === 'INBOX') ops.push({ kind: 'move', destinationId: 'inbox' });
    else throw new Error(`label "${label}" has no outlook equivalent in this engine (supported: UNREAD, STARRED, INBOX)`);
  }
  for (const label of removeLabelIds) {
    if (label === 'UNREAD') patch.isRead = true;
    else if (label === 'STARRED') patch.flag = { flagStatus: 'notFlagged' };
    else if (label === 'INBOX') ops.push({ kind: 'move', destinationId: 'archive' });
    else throw new Error(`label "${label}" has no outlook equivalent in this engine (supported: UNREAD, STARRED, INBOX)`);
  }
  if (Object.keys(patch).length > 0) ops.unshift({ kind: 'patch', patch });
  return ops;
}
