import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { fetchMnemoraStory, RequestError, type MnemoraStory } from '../api';
import Notice from './Notice';
import { MnemoraImage } from './MnemoraSection';

/**
 * Mnemora reader: one story, full, images mid-story exactly where
 * the markdown embeds them.
 *
 * Port of Wopr's reader page (monitor/apps/cloud/src/app/mnemora/
 * [series]/[story]/page.tsx) + its markdown renderer
 * (src/lib/mnemora-render.tsx): a minimal parser for the subset the
 * story files actually use -- paragraphs, `**bold**`, `*italic*`,
 * `![alt](images/...)` image lines, fenced ``` code blocks (the image
 * prompts), and `- ` lists. anything outside that subset renders as
 * plain paragraphs instead of breaking the page.
 *
 * mobile-first: a narrow measure (max-w-2xl), 17px bengali body with
 * generous line height, images at full width, and a back link with a
 * 44px tap target. images go through the auth-checked image route, so
 * an image load is a signed-in request like every other byte in this
 * shell. react escapes the text, so story prose can never inject
 * markup.
 */

export type Block =
  | { type: 'para'; text: string }
  | { type: 'image'; alt: string; src: string }
  | { type: 'code'; text: string }
  | { type: 'list'; items: string[] };

const IMAGE_LINE = /^!\[([^\]]*)\]\(([^)]+)\)$/;

/** split markdown into blocks. pure, ported verbatim from Wopr. */
export function parseStoryMarkdown(md: string): Block[] {
  const blocks: Block[] = [];
  const lines = md.split('\n');
  let para: string[] = [];
  let list: string[] = [];
  let code: string[] | null = null;

  const flushPara = () => {
    if (para.length > 0) {
      blocks.push({ type: 'para', text: para.join(' ') });
      para = [];
    }
  };
  const flushList = () => {
    if (list.length > 0) {
      blocks.push({ type: 'list', items: list });
      list = [];
    }
  };

  for (const raw of lines) {
    const line = raw.trimEnd();
    if (code !== null) {
      if (line.trim() === '```') {
        blocks.push({ type: 'code', text: code.join('\n') });
        code = null;
      } else {
        code.push(line);
      }
      continue;
    }
    if (line.trim().startsWith('```')) {
      flushPara();
      flushList();
      code = [];
      continue;
    }
    if (line.trim() === '') {
      flushPara();
      flushList();
      continue;
    }
    const img = IMAGE_LINE.exec(line.trim());
    if (img) {
      flushPara();
      flushList();
      blocks.push({ type: 'image', alt: img[1] ?? '', src: img[2] ?? '' });
      continue;
    }
    if (line.trim().startsWith('- ')) {
      flushPara();
      list.push(line.trim().slice(2));
      continue;
    }
    flushList();
    para.push(line.trim());
  }
  flushPara();
  flushList();
  if (code !== null) {
    // an unclosed fence still renders instead of swallowing the rest.
    blocks.push({ type: 'code', text: code.join('\n') });
  }
  return blocks;
}

/** `**bold**` and `*italic*` spans inside a paragraph. */
export function renderInline(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const re = /\*\*([^*]+)\*\*|\*([^*]+)\*/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let k = 0;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) nodes.push(text.slice(last, m.index));
    if (m[1] !== undefined) nodes.push(<strong key={k++}>{m[1]}</strong>);
    else nodes.push(<em key={k++}>{m[2]}</em>);
    last = m.index + m[0].length;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

function renderBlocks(blocks: Block[], series: string): ReactNode {
  return blocks.map((b, i) => {
    switch (b.type) {
      case 'para':
        // break-words + leading: a long unbroken bengali line must
        // wrap, never widen the page past the phone viewport.
        return (
          <p key={i} className="mnemora-para">
            {renderInline(b.text)}
          </p>
        );
      case 'image':
        // w-full h-auto: the image scales to the screen, never wider.
        return (
          <figure key={i} className="mnemora-figure">
            <MnemoraImage series={series} src={b.src} alt={b.alt} className="mnemora-reader-img" />
            {b.alt && <figcaption className="dim mnemora-caption">{b.alt}</figcaption>}
          </figure>
        );
      case 'code':
        // the image prompt: scrolls inside its own box, never pushes
        // the page sideways on a phone.
        return (
          <pre key={i} className="mnemora-code">
            {b.text}
          </pre>
        );
      case 'list':
        return (
          <ul key={i} className="mnemora-list">
            {b.items.map((item, j) => (
              <li key={j} className="mnemora-para">
                {renderInline(item)}
              </li>
            ))}
          </ul>
        );
    }
  });
}

type State =
  | { phase: 'loading' }
  | { phase: 'error'; message: string; hint: string }
  | { phase: 'ready'; story: MnemoraStory };

export default function MnemoraReader({
  series,
  slug,
  seriesLabel,
  onBack,
}: {
  series: string;
  slug: string;
  seriesLabel: string;
  onBack: () => void;
}): ReactNode {
  const [state, setState] = useState<State>({ phase: 'loading' });

  const load = useCallback(async () => {
    setState({ phase: 'loading' });
    try {
      setState({ phase: 'ready', story: await fetchMnemoraStory(series, slug) });
    } catch (err) {
      const e = err as RequestError;
      setState({ phase: 'error', message: e.message, hint: e.hint });
    }
  }, [series, slug]);

  useEffect(() => {
    void load();
  }, [load]);

  if (state.phase === 'loading') {
    return <p className="dim mnemora-wrap">reading the story…</p>;
  }

  if (state.phase === 'error') {
    return (
      <div className="mnemora-wrap">
        <button type="button" className="mnemora-back" onClick={onBack}>
          ← Mnemora
        </button>
        <Notice kind="bad" title={state.message} body={state.hint} action={{ label: 'try again', onClick: () => void load() }} />
      </div>
    );
  }

  const story = state.story;
  return (
    <div className="mnemora-wrap mnemora-reader-wrap">
      <button type="button" className="mnemora-back" onClick={onBack}>
        ← Mnemora
      </button>
      <header className="mnemora-head">
        <p className="dim mnemora-kicker">{seriesLabel}</p>
        <h1 className="mnemora-reader-title">{story.title}</h1>
      </header>
      <article lang="bn" className="mnemora-article">
        {renderBlocks(parseStoryMarkdown(story.body), series)}
      </article>
      <footer className="mnemora-foot">
        <button type="button" className="mnemora-back" onClick={onBack}>
          ← সব গল্প
        </button>
      </footer>
    </div>
  );
}
