/** the loud failure panel: a thing that is down says what it is, why, and
 *  what to do about it -- in red, on purpose. there is no quiet variant. */

export function ErrorPanel({ title, detail }: { title: string; detail: string }) {
  return (
    <div role="alert" className="rounded-[1.1rem] border border-[var(--color-danger)] bg-[oklch(0.25_0.08_25/0.35)] p-5">
      <p className="font-semibold text-[var(--color-danger)]">{title}</p>
      <p className="mt-1.5 text-sm leading-relaxed text-[var(--color-ink)]">{detail}</p>
    </div>
  );
}
