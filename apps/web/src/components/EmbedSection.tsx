import { memo, useEffect, useRef, useState, type ReactNode } from 'react';
import type { SectionDescriptor } from '@monitor/contracts';

function syncThemeToFrame(iframe: HTMLIFrameElement | null) {
  if (!iframe) return;
  try {
    const t = document.documentElement.getAttribute('data-theme') || 'dark';
    iframe.contentWindow?.postMessage({ type: 'monitor:theme', theme: t }, '*');
    const doc = iframe.contentDocument;
    if (doc && doc.documentElement) {
      doc.documentElement.setAttribute('data-theme', t);
      if (t === 'light') {
        doc.documentElement.classList.add('light');
        doc.documentElement.classList.remove('dark');
      } else {
        doc.documentElement.classList.add('dark');
        doc.documentElement.classList.remove('light');
      }
    }
  } catch {}
}

/**
 * A section is framed rather than reimplemented: the service keeps serving
 * its own UI, and this shell only decides where it lives.
 *
 * Memoised on identity so the 20s health poll never reloads the frame -- the
 * iframe src must not change unless the user asks for a reload.
 *
 * `bare` exists for the composite case, not for taste. A composite already
 * draws a strip of its own (the workflow chips) directly above the frame, and
 * this one stacked a second 32px row on top of it whose only content was the
 * mount path and a reload button -- 32px of debug chrome on every mail, which
 * is exactly the vertical space a reading pane cannot spare. With `bare` the
 * parent owns the strip and passes `frameKey` (its reload counter) down; the
 * frame still has exactly ONE strip above it either way, never zero and never
 * two.
 */
const EmbedSection = memo(function EmbedSection({
  section,
  frameKey,
  bare,
}: {
  section: SectionDescriptor;
  /** parent-owned reload generation; omit for the built-in reload button */
  frameKey?: number;
  /** parent already draws the strip above this frame */
  bare?: boolean;
}): ReactNode {
  const [generation, setGeneration] = useState(0);
  const shown = frameKey ?? generation;
  const frameRef = useRef<HTMLIFrameElement>(null);

  useEffect(() => {
    const apply = () => syncThemeToFrame(frameRef.current);
    const obs = new MutationObserver((mutations) => {
      for (const m of mutations) {
        if (m.type === 'attributes' && m.attributeName === 'data-theme') {
          apply();
        }
      }
    });
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    apply();
    return () => obs.disconnect();
  }, []);

  if (!section.embedPath) {
    return (
      <div className="native-missing">
        <p>
          <strong>{section.label}</strong> is declared kind:native but has no renderer yet.
        </p>
        <p className="dim">implement it in apps/web/src, or mark it kind:embed in the manifest.</p>
      </div>
    );
  }

  return (
    <>
      {!bare && (
        <div className="frame-bar">
          <span className="frame-url">
            {section.embedPath}
            {shown > 0 ? ` (reload ${shown})` : ''}
          </span>
          <button
            type="button"
            className="frame-reload"
            onClick={() => setGeneration((g) => g + 1)}
            title={`reload the ${section.label} frame`}
          >
            reload
          </button>
        </div>
      )}
      <iframe
        ref={frameRef}
        key={shown}
        className="frame-body"
        src={section.embedPath}
        title={`${section.label} section`}
        onLoad={() => syncThemeToFrame(frameRef.current)}
      />
    </>
  );
});

export default EmbedSection;
