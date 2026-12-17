import { redirect } from 'next/navigation';

/**
 * the old /overview address is a redirect, not a page: Overview is a
 * sub-tab of Mails now (2026-11-28), at /mails/overview. the query
 * string is carried over verbatim -- the enrollment result
 * (?enrolled= / ?enroll_error=) lands on the overview sub-tab, and
 * old links/bookmarks keep working instead of 404ing.
 */
export default async function OverviewRedirect({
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
  redirect(query ? `/mails/overview?${query}` : '/mails/overview');
}
