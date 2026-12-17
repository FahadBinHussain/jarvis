import { redirect } from 'next/navigation';

/**
 * the old /pulse address is a redirect, not a page: Pulse is a
 * sub-tab of Mails now (2026-11-28), at /mails/pulse -- it is the
 * grafana dashboard for the mail engine, so it belongs with mail,
 * not beside it. the query string is carried over verbatim so old
 * links/bookmarks keep working instead of 404ing.
 */
export default async function PulseRedirect({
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
  redirect(query ? `/mails/pulse?${query}` : '/mails/pulse');
}
