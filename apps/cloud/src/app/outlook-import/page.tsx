import { OutlookImport } from '@/components/OutlookImport';

export const revalidate = 0;

/**
 * Add an outlook mailbox from the browser (device-code flow,
 * 2026-12-03). The engine's azure app can never consent personal
 * accounts, so this page signs in against the microsoft-owned public
 * client instead -- no laptop helper, no redirect URI, no tokens in
 * the browser.
 */
export default function OutlookImportPage() {
  return (
    <div className="mx-auto w-full max-w-2xl space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Add Outlook from your browser</h1>
        <p className="mono mt-1 text-xs leading-relaxed text-[var(--color-ink-dim)]">
          microsoft shows a code, you type it at microsoft.com/devicelogin, the mailbox lands in the mirror.
        </p>
      </div>
      <OutlookImport />
    </div>
  );
}
