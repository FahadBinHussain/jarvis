/**
 * mnemora markdown subset: paragraphs, bold/italic, image lines,
 * fenced code blocks, lists -- and the title/cover extraction the
 * list page leans on. pure functions, no filesystem.
 */
import { describe, expect, it } from 'vitest';
import { extractCover, extractTitle, stripTitle } from '@/lib/mnemora';
import { parseStoryMarkdown } from '@/lib/mnemora-render';

const SAMPLE = `**বৃষ্টির রাতে রিয়া ভাবি**

প্রথম প্যারা, *ইটালিক* আর **বোল্ড** সহ।

![রিয়া — ছবি ১](images/riya-part1-1.png)

Prompt:
\`\`\`
A busty married Bengali woman, rainy night
\`\`\`
Model: Qwen-Image-2.1

- একটা লাইন
- আরেকটা লাইন
`;

describe('extractTitle', () => {
  it('takes the opening bold line', () => {
    expect(extractTitle(SAMPLE, 'riya-part1')).toBe('বৃষ্টির রাতে রিয়া ভাবি');
  });
  it('falls back to the override for title-less files', () => {
    expect(extractTitle('রাত প্রায় এগারোটা।\n\nআরো লেখা।', 'ammur-dudh')).toBe('আম্মুর দুধ');
  });
  it('falls back to the prettified slug', () => {
    expect(extractTitle('কোনো টাইটেল নাই।', 'some-story')).toBe('some story');
  });
});

describe('extractCover', () => {
  it('takes the first image reference', () => {
    expect(extractCover(SAMPLE)).toBe('images/riya-part1-1.png');
  });
  it('is null without images', () => {
    expect(extractCover('শুধু লেখা।')).toBeNull();
  });
});

describe('stripTitle', () => {
  it('drops the opening bold line only', () => {
    const body = stripTitle(SAMPLE);
    expect(body).not.toContain('বৃষ্টির রাতে রিয়া ভাবি');
    expect(body).toContain('প্রথম প্যারা');
  });
});

describe('parseStoryMarkdown', () => {
  it('splits paragraphs, images, code and lists in order', () => {
    const blocks = parseStoryMarkdown(SAMPLE);
    // the title line is a paragraph here -- getStory strips it
    // before rendering, the parser itself stays title-agnostic.
    expect(blocks.map((b) => b.type)).toEqual(['para', 'para', 'image', 'para', 'code', 'para', 'list']);
    const img = blocks[2];
    if (img?.type !== 'image') throw new Error('expected image block');
    expect(img.src).toBe('images/riya-part1-1.png');
    expect(img.alt).toBe('রিয়া — ছবি ১');
    const code = blocks[4];
    if (code?.type !== 'code') throw new Error('expected code block');
    expect(code.text).toContain('A busty married Bengali woman');
    const list = blocks[6];
    if (list?.type !== 'list') throw new Error('expected list block');
    expect(list.items).toEqual(['একটা লাইন', 'আরেকটা লাইন']);
  });

  it('keeps an unclosed fence from swallowing the page', () => {
    const blocks = parseStoryMarkdown('লেখা।\n\n```\nখোলা কোড');
    expect(blocks.some((b) => b.type === 'code')).toBe(true);
  });
});
