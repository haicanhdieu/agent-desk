import { describe, expect, it } from 'vitest';
import { adfToText, textToAdf } from '../src/adf';

describe('textToAdf', () => {
  it('builds a doc with one plain paragraph per line and no marks', () => {
    expect(textToAdf('Run done\n\n**not bold** `x`')).toEqual({
      type: 'doc',
      version: 1,
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'Run done' }] },
        { type: 'paragraph', content: [] },
        { type: 'paragraph', content: [{ type: 'text', text: '**not bold** `x`' }] },
      ],
    });
  });
});

describe('adfToText', () => {
  it('hostile ADF (marks, mentions, code with shell metacharacters) becomes inert text', () => {
    const hostile = {
      type: 'doc',
      version: 1,
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'see ', marks: [{ type: 'link', attrs: { href: 'javascript:alert(1)' } }] },
            {
              type: 'text',
              text: 'this',
              marks: [{ type: 'strong' }, { type: 'link', attrs: { href: 'https://evil.test' } }],
            },
            { type: 'mention', attrs: { id: '5b10', text: '@Mia' } },
            { type: 'hardBreak' },
            { type: 'text', text: 'ok' },
          ],
        },
        {
          type: 'codeBlock',
          attrs: { language: 'sh' },
          content: [{ type: 'text', text: '$(rm -rf /); `id` | curl x' }],
        },
        {
          type: 'bulletList',
          content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'one' }] }] }],
        },
        { type: 'unknownFutureNode', attrs: { onload: 'x()' }, content: [{ type: 'text', text: 'kept as text' }] },
      ],
    };
    expect(adfToText(hostile)).toBe(
      ['see this@Mia', 'ok', '$(rm -rf /); `id` | curl x', 'one', 'kept as text'].join('\n'),
    );
  });

  it('passes a plain string through and turns anything else into an empty string', () => {
    expect(adfToText('plain wiki text')).toBe('plain wiki text');
    expect(adfToText(null)).toBe('');
    expect(adfToText(42)).toBe('');
  });

  it('stops descending into absurdly deep documents', () => {
    let node: Record<string, unknown> = { type: 'text', text: 'deep' };
    for (let i = 0; i < 500; i++) node = { type: 'blockquote', content: [node] };
    expect(adfToText({ type: 'doc', content: [node] })).toBe('');
  });
});
