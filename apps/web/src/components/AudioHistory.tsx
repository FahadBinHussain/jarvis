import { useCallback, useEffect, useState, type ReactNode } from 'react';
import {
  fetchAudioTranscripts,
  RequestError,
  type AudioTranscriptsPayload,
  type TranscriptEntry,
} from '../api';
import { cx } from '../cx';

/**
 * Left half of the audio workflow tab: every transcription the scripts have
 * produced, newest first.
 *
 * The status probe above this panel can only say "5 done" -- it counts rows in
 * `audio-results.json`. This reads the same file for the transcripts
 * themselves, so the tab answers "what did it actually transcribe" instead of
 * "something ran". Nothing is cached on the server and nothing is derived: the
 * batch's results file is the single record, and a refresh re-reads it.
 *
 * Failure is printed, never implied: a missing env var, a missing results file
 * or a truncated json arrives as { error, fix } from the api and renders
 * verbatim in red. An empty file is a different, honest state ("nothing queued
 * yet") and says how to produce the first row.
 */

const POLL_MS = 15_000;

interface PanelError {
  message: string;
  hint: string;
}

export default function AudioHistory({ active }: { active: boolean }): ReactNode {
  const [payload, setPayload] = useState<AudioTranscriptsPayload | null>(null);
  const [error, setError] = useState<PanelError | null>(null);
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
  const [copied, setCopied] = useState<string | null>(null);
  const [copyError, setCopyError] = useState<string | null>(null);

  const pull = useCallback(async (): Promise<void> => {
    try {
      setPayload(await fetchAudioTranscripts());
      setError(null);
    } catch (err) {
      const req = err as RequestError;
      setError({ message: req.message, hint: req.hint });
    }
  }, []);

  useEffect(() => {
    void pull();
  }, [pull]);

  // the batch appends a row per accepted job, so a finished run shows up on the
  // next tick without the user reloading. paused while another chip is shown.
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => void pull(), POLL_MS);
    return () => clearInterval(timer);
  }, [active, pull]);

  const toggle = useCallback((id: string) => {
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const copy = useCallback(async (entry: TranscriptEntry) => {
    setCopyError(null);
    try {
      await navigator.clipboard.writeText(entry.text);
      setCopied(entry.id);
      setTimeout(() => setCopied((c) => (c === entry.id ? null : c)), 1600);
    } catch (err) {
      // a silent copy is the one failure this panel must not have: the user
      // would paste stale clipboard content and blame the transcript.
      setCopied(null);
      setCopyError(`copy failed: ${(err as Error).message} -- select the text and copy it by hand`);
    }
  }, []);

  const entries = payload?.entries ?? [];

  return (
    <section className="ah" aria-label="transcription history">
      <header className="ah-head">
        <span className="ah-title">transcripts</span>
        {payload && <span className="ah-count">{payload.total}</span>}
        <span className="grow" />
        {payload && (
          <span className="ah-file" title={payload.resultsFile}>
            {payload.resultsFile.split(/[\\/]/).pop()}
          </span>
        )}
        <button type="button" className="ah-refresh" onClick={() => void pull()} title="re-read audio-results.json">
          refresh
        </button>
      </header>

      {error && (
        <div className="ah-error" role="alert">
          <strong>{error.message}</strong>
          <span>{error.hint}</span>
        </div>
      )}

      {copyError && (
        <div className="ah-error" role="alert">
          <strong>{copyError}</strong>
        </div>
      )}

      {payload && payload.skipped > 0 && (
        <p className="ah-note">
          {payload.skipped} row{payload.skipped === 1 ? '' : 's'} carried no transcription text and {payload.skipped === 1 ? 'is' : 'are'} not listed
        </p>
      )}

      {!error && !payload && <p className="ah-note">reading the workflow's results file…</p>}

      {payload && entries.length === 0 && (
        <p className="ah-note">
          no transcriptions recorded yet — queue one with <code>transcribe-audio.ps1</code> in
          youtube.com/aistudio-title-batch, and it lands here as soon as the batch accepts it.
        </p>
      )}

      <ul className="ah-list">
        {entries.map((entry) => {
          const isOpen = open.has(entry.id);
          return (
            <li key={entry.id} className={cx('ah-row', isOpen && 'is-open')}>
              <button
                type="button"
                className="ah-sum"
                aria-expanded={isOpen}
                onClick={() => toggle(entry.id)}
                title={isOpen ? 'collapse this transcript' : 'show the full transcript'}
              >
                <span className={cx('ah-caret', isOpen && 'is-open')} aria-hidden="true">
                  ▸
                </span>
                <span className="ah-when">{when(entry.acceptedAt)}</span>
                <span className="ah-src" title={entry.source ?? entry.id}>
                  {entry.file ?? entry.id}
                </span>
                <span className="ah-chars">{entry.chars.toLocaleString()} chars</span>
              </button>
              <p className="ah-preview">{entry.preview}</p>
              {isOpen && (
                <div className="ah-body">
                  {entry.instruction && (
                    <p className="ah-instr">
                      instruction: <span>{entry.instruction}</span>
                    </p>
                  )}
                  <pre className="ah-text">{entry.text}</pre>
                  <div className="ah-actions">
                    <button type="button" className="ah-copy" onClick={() => void copy(entry)}>
                      {copied === entry.id ? 'copied' : 'copy transcript'}
                    </button>
                    <span className="ah-id" title={entry.id}>
                      {entry.id}
                    </span>
                  </div>
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** the batch stamps +06:00 ISO; the panel prints it in the reader's own zone
 *  (same machine, so it matches the log tail beside it). */
function when(iso: string | null): string {
  if (!iso) return 'no timestamp';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}
