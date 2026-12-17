import { SubNav } from '@/components/SubNav';

/**
 * The Mails section shell: the sub-tab bar (Mails / Overview /
 * API Keys / Pulse) sits above every page in the section, with the
 * current one highlighted. The pages keep their own max-w-6xl
 * wrappers, so this one only carries the bar.
 */
export default function MailsLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="mx-auto w-full max-w-6xl">
      <SubNav />
      <div className="pt-4">{children}</div>
    </div>
  );
}
