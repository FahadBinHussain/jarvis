import type { SectionKind } from './manifest';

/**
 * The uniform health shape every section reports, however it is implemented.
 *
 * `detail` is mandatory and must never be empty or a bare "error": it names
 * the endpoint, the status, and what to do. The UI turns `up:false` into a
 * loud banner -- never a blank section, never a silent spinner.
 */
export interface SectionHealth {
  readonly id: string;
  readonly up: boolean;
  readonly detail: string;
  readonly checkedAt: string;
  /** items waiting on a human, reported by sections that can count them
   *  (the AI Studio gates expose `rows` on their health path). absent
   *  elsewhere on purpose: a count is never guessed and never defaulted to 0. */
  readonly pending?: number;
}

/** What the api serves to the shell: identity + resolved location + health. */
export interface SectionDescriptor {
  readonly id: string;
  readonly label: string;
  /** the compact label for a crowded tab strip. absent means "use the label".
   * the strip shows thirteen tabs in one header row, and a full label that
   * does not fit is a TRUNCATED name -- worse than a short one. the full
   * label stays in the tab's tooltip and in the palette. */
  readonly short?: string;
  readonly kind: SectionKind;
  /** api-relative path to frame. same in every environment, on purpose:
   *  the api proxies the section, so only the api ever needs a tunnel. */
  readonly embedPath: string | null;
  /** manifest intent: render a log tail panel beside this section. the file
   *  path is resolved by the api from SECTION_<ID>_LOG, so a missing var is
   *  reported by GET /logs instead of hiding the panel. */
  readonly logs: boolean;
  readonly health: SectionHealth;
  /** child sections rendered inside this one's tab. empty for a leaf, so the
   *  shell can tell a composite from a misconfigured native section without
   *  any extra flag. */
  readonly children: readonly SectionDescriptor[];
}
