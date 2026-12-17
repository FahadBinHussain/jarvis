import { redirect } from 'next/navigation';

/**
 * the old /mail address is a redirect, not a page: the mail tab moved
 * to /mails when the shell became the Monitor (2026-11-28). the query
 * string is carried over verbatim, so old links, bookmarks and the
 * laptop monitor's embed (which framed the shell root) keep landing
 * on the Mails tab instead of a 404.
 */
export default async function MailRedirect({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined) continue;
    if (Array.isArray(v)) v.forEach((x) => q.append(k, x));
    else q.set(k, v);
  }
  const query = q.toString();
  redirect(query ? `/mails?${query}` : '/mails');
}
