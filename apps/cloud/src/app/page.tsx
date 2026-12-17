import { redirect } from 'next/navigation';

/**
 * the homepage is a redirect, not a page: a signed-in visit to /
 * lands on mails -- TEMPORARY. mail is the only tab for now, so the
 * inbox is the landing page; the real home (an ecosystem overview)
 * gets built once databases/deployments land, and /overview today is
 * mail-shaped, not that home. see lib/sections.ts.
 *
 * the one exception is the enrollment result: the engine's oauth
 * callbacks still 302 to /?enrolled=<email> / ?enroll_error=<detail>,
 * and the notice renders on the overview sub-tab -- so those params
 * are carried over to /mails/overview instead of being dropped.
 */
export default async function HomePage({
  searchParams,
}: {
  searchParams: Promise<{ enrolled?: string; enroll_error?: string }>;
}) {
  const params = await searchParams;
  const q = new URLSearchParams();
  if (params.enrolled) q.set('enrolled', params.enrolled);
  if (params.enroll_error) q.set('enroll_error', params.enroll_error);
  const query = q.toString();
  redirect(query ? `/mails/overview?${query}` : '/mails');
}
