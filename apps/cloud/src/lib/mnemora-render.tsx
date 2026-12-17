/**
 * a minimal markdown renderer for the story files -- no new
 * dependency, because the files only ever use a small subset:
 * paragraphs, `**bold**`, `*italic*`, `![alt](images/...)` image
 * lines, fenced ``` code blocks (the image prompts), and `- ` lists.
 * anything outside that subset renders as plain paragraphs instead
 * of breaking the page.
 *
 * images are never inlined as data and never pointed at public/:
 * the caller rewrites `images/<file>.png` to the auth-checked api
 * route (/api/mnemora/image/<series>/<file>), so an image load is a
 * signed-in request like every other byte in this shell.
 */

import type { ReactNode } from 'react';

export type Block =
  | { type: 'para'; text: string }
  | { type: 'image'; alt: string; src: string }
  | { type: 'code'; text: string }
  | { type: 'list'; items: string[] };

const IMAGE_LINE = /^!\[([^\]]*)\]\(([^)]+)\)$/;

/** split markdown into blocks. pure, covered by test/mnemora-render.test.ts. */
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

/** `**bold**` and `*italic*` spans inside a paragraph. react escapes
 *  the text, so story prose can never inject markup. */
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

export function renderBlocks(blocks: Block[], imageUrl: (src: string) => string): ReactNode {
  return blocks.map((b, i) => {
    switch (b.type) {
      case 'para':
        // break-words + leading: a long unbroken bengali line must
        // wrap, never widen the page past the phone viewport.
        return (
          <p key={i} className="break-words text-[17px] leading-[1.9] text-[var(--color-ink)] sm:text-lg">
            {renderInline(b.text)}
          </p>
        );
      case 'image':
        // w-full h-auto: the image scales to the screen, never wider.
        return (
          <figure key={i} className="my-6 w-full min-w-0 sm:my-8">
            <img
              src={imageUrl(b.src)}
              alt={b.alt}
              loading="lazy"
              className="h-auto w-full rounded-xl border border-[var(--color-line)]"
            />
            {b.alt && (
              <figcaption className="mt-2 text-center text-xs text-[var(--color-ink-dim)]">{b.alt}</figcaption>
            )}
          </figure>
        );
      case 'code':
        // the image prompt: scrolls inside its own box, never pushes
        // the page sideways on a phone.
        return (
          <pre
            key={i}
            className="my-4 w-full min-w-0 overflow-x-auto rounded-xl border border-[var(--color-line)] bg-[var(--color-panel)] p-4 text-[13px] leading-relaxed whitespace-pre-wrap text-[var(--color-ink-dim)] break-words"
          >
            {b.text}
          </pre>
        );
      case 'list':
        return (
          <ul key={i} className="list-disc space-y-1 pl-5 text-[17px] leading-[1.9] sm:text-lg">
            {b.items.map((item, j) => (
              <li key={j} className="break-words">
                {renderInline(item)}
              </li>
            ))}
          </ul>
        );
    }
  });
}
