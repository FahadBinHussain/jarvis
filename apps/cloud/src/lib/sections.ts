/**
 * The tab registry for the cloud shell -- the whole Monitor's nav in
 * one place.
 *
 * TOP-LEVEL tabs (CLOUD_SURFACES) are the Monitor's sections: Mails,
 * Sheets, Checklists and Mnemora (the stories blog) so far -- databases etc.
 * become top-level tabs when they arrive. the mail accounts live
 * inside Sheets (the Mail Accounts sheet IS the mail table, with
 * live enrollment + the old Accounts tab's counts and filters on the
 * sheet itself) -- there is no separate Accounts tab anymore
 * (merged 2026-12-03; one tab, no second view).
 * Overview, API Keys and Pulse are NOT top-level: they are all
 * mail-related (mailboxes + sync, the mail mirror's keys, the mail
 * engine's grafana), so they live as SUB-TABS inside the Mails
 * section (MAILS_SUBTABS), rendered by the mails layout's sub-nav.
 * the offline monitor never had them as main tabs either, and a
 * monitor-inside-mail nesting is what the top nav is for avoiding.
 *
 * adding a top-level tab is one line in CLOUD_SURFACES plus its
 * page.tsx; adding a mails sub-tab is one line in MAILS_SUBTABS plus
 * its page under app/mails/. Nav, the sub-nav, the command palette
 * and the layout all read these lists and nothing else, so a new tab
 * never needs a component edit.
 *
 * root -> /mails is TEMPORARY: mail is the only tab for now. the real
 * home -- an ecosystem overview aggregating every tab's state -- gets
 * built once databases/deployments land. /mails/overview today is
 * mail-shaped (mailboxes, watch expiry, sync errors) and must not
 * harden as the home's name.
 */

export interface CloudSurface {
  id: string;
  label: string;
  href: string;
  /** key into the icon map in components/Nav.tsx. an id with no icon
   *  there gets the generic animated mark, never another tab's icon. */
  icon: string;
}

export const CLOUD_SURFACES: readonly CloudSurface[] = [
  { id: 'mails', label: 'Mails', href: '/mails', icon: 'mails' },
  // Sheets: the user's own editable spreadsheet (cloud-backed via
  // /api/sheets + Supabase tables from migration 0007; no bundled
  // seed -- the database is the only copy). NOT a fixed read-only tab --
  // he edits cells, adds rows/columns/sheets and rearranges it
  // himself. the Mail Accounts sheet inside it is the mail table
  // (email, provider, status, live enrolled, recovery) -- that is
  // where the old Accounts tab went. behind the same sign-in wall.
  { id: 'sheets', label: 'Sheets', href: '/sheets', icon: 'sheets' },
  // Checklists: the user's own generalized checklists, one per
  // project (seed from src/data/checklists-seed.json; cloud save via
  // /api/checklists + Supabase tables from migration 0008). NOT a
  // fixed read-only tab -- he edits entries, adds sub-entries,
  // checks things off and duplicates a checklist per project himself.
  // the Android app checklist inside it is the standard the other
  // apps get designed from. behind the same sign-in wall.
  { id: 'checklists', label: 'Checklists', href: '/checklists', icon: 'checklists' },
  // Mnemora: the stories blog (build-time content from stories/).
  // a top-level tab like Mails, not a mails sub-tab -- it has nothing
  // to do with mail. its pages + images sit behind the same sign-in
  // wall as everything else in the shell.
  { id: 'mnemora', label: 'Mnemora', href: '/mnemora', icon: 'mnemora' },
];

export interface MailsSubTab {
  id: string;
  label: string;
  href: string;
}

export const MAILS_SUBTABS: readonly MailsSubTab[] = [
  { id: 'mails', label: 'Mails', href: '/mails' },
  { id: 'overview', label: 'Overview', href: '/mails/overview' },
  { id: 'apikeys', label: 'API Keys', href: '/mails/apikeys' },
  { id: 'pulse', label: 'Pulse', href: '/mails/pulse' },
];
