import { readFile, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';

/**
 * Transcription history for the AI Studio audio workflow.
 *
 * `audio-results.json` is the batch's own record: one row per accepted job,
 * written by `audio-batch-use.py` (through `transcribe-audio.ps1`) after the
 * transcript settles. That file IS the history -- there is no second ledger to
 * keep in sync, and nothing here re-runs or re-reads the audio.
 *
 * The status probe only counts rows ("5 done"); this reads the same file for
 * the transcripts themselves, newest first, so the audio tab can show what the
 * scripts actually produced instead of a number.
 *
 * Two rules, same as `status.ts`:
 *  - a missing file names the exact fix instead of rendering an empty list.
 *  - a file that exists but cannot be parsed is a FAILURE with the path in the
 *    message, never "no transcriptions yet".
 */

export class AudioHistoryError extends Error {
  constructor(
    message: string,
    readonly hint: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export interface TranscriptEntry {
  readonly id: string;
  /** the batch's own acceptance stamp (ISO, +06:00). null on a legacy row. */
  readonly acceptedAt: string | null;
  /** basename of the transcribed file -- what the user recognises it by */
  readonly file: string | null;
  /** the recorded path, verbatim */
  readonly source: string | null;
  /** the job's instruction, when it carried one (blank = the default prompt) */
  readonly instruction: string | null;
  readonly chars: number;
  /** first ~220 chars on one line, for the collapsed row */
  readonly preview: string;
  /** the full transcript, verbatim */
  readonly text: string;
}

export interface AudioHistory {
  readonly resultsFile: string;
  readonly modifiedAt: string;
  readonly total: number;
  /** rows that carried no transcription text; counted, never silently dropped */
  readonly skipped: number;
  /** newest first */
  readonly entries: readonly TranscriptEntry[];
}

const PREVIEW_CHARS = 220;

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

export async function readAudioHistory(rootDir: string): Promise<AudioHistory> {
  const resultsFile = join(rootDir, 'audio-results.json');

  let info;
  try {
    info = await stat(resultsFile);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new AudioHistoryError(
        `${resultsFile} does not exist, so this workflow has not produced a transcript yet`,
        `queue one with transcribe-audio.ps1 in youtube.com/aistudio-title-batch (that is the script that writes this file), and check SECTION_AISTUDIO_AUDIO_ROOT points at the same folder`,
        404,
      );
    }
    throw new AudioHistoryError(
      `cannot stat ${resultsFile}: ${(err as Error).message}`,
      'check that SECTION_AISTUDIO_AUDIO_ROOT is a readable folder',
      502,
    );
  }

  let raw: string;
  try {
    raw = await readFile(resultsFile, 'utf8');
  } catch (err) {
    throw new AudioHistoryError(
      `cannot read ${resultsFile}: ${(err as Error).message}`,
      'the batch writes this file atomically; if another process holds it, retry in a moment',
      502,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new AudioHistoryError(
      `${resultsFile} is not valid json: ${(err as Error).message}`,
      'a truncated results file means a write died mid-flight; the next accepted job rewrites it, so re-run the batch',
      502,
    );
  }

  const rows = (parsed as { rows?: unknown } | null)?.rows;
  if (!Array.isArray(rows)) {
    throw new AudioHistoryError(
      `${resultsFile} has no rows[] array, so there is no transcription history to show`,
      'the batch writes { version, source, rows: [...] }; restore the file from git or let the next job rewrite it',
      502,
    );
  }

  let skipped = 0;
  const entries: TranscriptEntry[] = [];

  for (const row of rows) {
    const record = (row ?? {}) as Record<string, unknown>;
    const result = (record.result ?? {}) as Record<string, unknown>;
    const body = str(result.transcription).trim();
    if (!body) {
      skipped += 1;
      continue;
    }
    const audio = Array.isArray(record.audio) ? str(record.audio[0]) : '';
    entries.push({
      id: str(record.id) || `row-${entries.length + 1}`,
      acceptedAt: str(record.acceptedAt) || null,
      file: audio ? basename(audio) : null,
      source: audio || null,
      instruction: str(record.instruction).trim() || null,
      chars: body.length,
      preview: oneLine(body).slice(0, PREVIEW_CHARS),
      text: body,
    });
  }

  // newest first. a row without a stamp sorts last rather than jumping to the
  // top, so a legacy entry can never masquerade as the latest run.
  entries.sort((a, b) => stamp(b.acceptedAt) - stamp(a.acceptedAt));

  return {
    resultsFile,
    modifiedAt: new Date(info.mtimeMs).toISOString(),
    total: entries.length,
    skipped,
    entries,
  };
}

function stamp(iso: string | null): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? 0 : ms;
}
