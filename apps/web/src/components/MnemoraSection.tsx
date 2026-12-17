import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { fetchAuthedBlobUrl, fetchMnemora, RequestError, type MnemoraListPayload } from '../api';
import Notice from './Notice';
import MnemoraReader from './MnemoraReader';

/**
 * Mnemora -- the stories blog. a memory that returns every night.
 *
 * Port of Wopr's mnemora list page (monitor/apps/cloud/src/app/mnemora/
 * page.tsx): every series with its stories, cover = the first image in
 * the story file. mobile-first: one column of full-width cards on a
 * phone, two on a tablet, three on a desktop -- the whole card is the
 * tap target, so a thumb never has to hunt for a small link.
 *
 * The list comes from GET /api/mnemora (repo files, not the DB). a tap
 * opens the reader inline (same tab, no route) -- the reader fetches
 * its story from GET /api/mnemora/:series/:slug.
 */

export function mnemoraImagePath(series: string, src: string): string {
  return `/api/mnemora/image/${series}/${encodeURIComponent(src.replace(/^images\//, ''))}`;
}

/**
 * A story image behind the auth wall. an <img src> cannot carry the
 * session Bearer token, so the bytes come through fetch (the token rides
 * the header) as a blob URL -- the image never sits on a public path.
 * a refused image renders its placeholder, never a broken-image icon.
 */
export function MnemoraImage({
  series,
  src,
  alt,
  className,
}: {
  series: string;
  src: string;
  alt: string;
  className?: string;
}): ReactNode {
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let alive = true;
    let objectUrl: string | null = null;
    setUrl(null);
    setFailed(false);
    void fetchAuthedBlobUrl(mnemoraImagePath(series, src))
      .then((u) => {
        if (!alive) {
          URL.revokeObjectURL(u);
          return;
        }
        objectUrl = u;
        setUrl(u);
      })
      .catch(() => {
        if (alive) setFailed(true);
      });
    return () => {
      alive = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [series, src]);
  if (failed || !url) {
    return (
      <div className={className} role="img" aria-label={alt || 'story image'}>
        <span className="mnemora-ph" aria-hidden="true">
          ✦
        </span>
      </div>
    );
  }
  return <img src={url} alt={alt} loading="lazy" className={className} />;
}

type State =
  | { phase: 'loading' }
  | { phase: 'error'; message: string; hint: string }
  | { phase: 'ready'; data: MnemoraListPayload };

export default function MnemoraSection({ active }: { active: boolean }): ReactNode {
  const [state, setState] = useState<State>({ phase: 'loading' });
  const [selected, setSelected] = useState<{ series: string; slug: string; label: string } | null>(null);

  const load = useCallback(async () => {
    setState({ phase: 'loading' });
    try {
      setState({ phase: 'ready', data: await fetchMnemora() });
    } catch (err) {
      const e = err as RequestError;
      setState({ phase: 'error', message: e.message, hint: e.hint });
    }
  }, []);

  useEffect(() => {
    if (active) void load();
  }, [active, load]);

  if (selected) {
    return (
      <MnemoraReader
        series={selected.series}
        slug={selected.slug}
        seriesLabel={selected.label}
        onBack={() => setSelected(null)}
      />
    );
  }

  if (state.phase === 'loading') {
    return <p className="dim mnemora-wrap">reading the stories…</p>;
  }

  if (state.phase === 'error') {
    return (
      <div className="mnemora-wrap">
        <Notice kind="bad" title={state.message} body={state.hint} action={{ label: 'try again', onClick: () => void load() }} />
      </div>
    );
  }

  const groups = state.data.series;
  return (
    <div className="mnemora-wrap">
      <header className="mnemora-head">
        <h1 className="mnemora-title">Mnemora</h1>
        <p className="dim">একটা স্মৃতি, যেটা প্রতি রাতে ফিরে আসে — {state.data.total}টি গল্প।</p>
      </header>

      {groups.map(({ series, stories }) =>
        stories.length === 0 ? null : (
          <section key={series.id} aria-label={series.label} className="mnemora-series">
            <h2 className="mnemora-series-title">{series.label}</h2>
            <p className="dim mnemora-blurb">{series.blurb}</p>
            <div className="mnemora-grid">
              {stories.map((story) => (
                <button
                  key={story.slug}
                  type="button"
                  className="mnemora-card"
                  onClick={() => setSelected({ series: series.id, slug: story.slug, label: series.label })}
                >
                  {story.cover ? (
                    <MnemoraImage series={series.id} src={story.cover} alt="" className="mnemora-cover" />
                  ) : (
                    <div className="mnemora-cover" role="img" aria-label="no cover image">
                      <span className="mnemora-ph" aria-hidden="true">
                        ✦
                      </span>
                    </div>
                  )}
                  <span className="mnemora-card-title">{story.title}</span>
                </button>
              ))}
            </div>
          </section>
        ),
      )}
    </div>
  );
}
