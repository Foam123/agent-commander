import { describe, expect, it } from 'vitest';
import {
  renderPromptTemplate,
  truncateWithHeadTail,
} from '../src/server/workflows/template.js';
import type { ChangedFileEntry, DiffSummary } from '../src/shared/types.js';

describe('workflow prompt template', () => {
  const changedFiles: ChangedFileEntry[] = [
    { path: 'src/a.ts', status: 'modified' },
    { path: 'src/b.ts', status: 'added' },
    { path: 'src/c.ts', status: 'deleted' },
  ];

  const diffSummary: DiffSummary = {
    changedFiles,
    statText: ' src/a.ts | 2 +-',
    diffPreview: 'diff --git a/src/a.ts b/src/a.ts',
    truncated: false,
  };

  it('renders dependency output, changed files, diff stat, and diff tokens', () => {
    const template = [
      'OUT: {{deps.a.output}}',
      'FILES:\n{{deps.a.changedFiles}}',
      'STAT: {{ deps.a.diffStat }}',
      'DIFF:\n{{deps.a.diff}}',
    ].join('\n');
    const output = renderPromptTemplate(template, {
      deps: {
        a: { outputText: 'finished work', changedFiles, diffSummary },
      },
    });
    expect(output).toBe(
      [
        'OUT: finished work',
        'FILES:\nmodified src/a.ts\nadded src/b.ts\ndeleted src/c.ts',
        'STAT:  src/a.ts | 2 +-',
        'DIFF:\ndiff --git a/src/a.ts b/src/a.ts',
      ].join('\n'),
    );
  });

  it('uses fallbacks for missing data and leaves unknown placeholders untouched', () => {
    expect(renderPromptTemplate('{{deps.a.changedFiles}}', { deps: { a: {} } })).toBe('(none)');
    expect(renderPromptTemplate('{{deps.a.diffStat}}', { deps: { a: {} } })).toBe('No changes.');
    expect(renderPromptTemplate('{{deps.a.output}}|{{deps.a.diff}}', { deps: {} })).toBe('|');
    expect(
      renderPromptTemplate(
        '{{unknown}} {{deps.a.unknown}} {{item.missing}} {{deps.a.output}}',
        { deps: { a: { outputText: 'x' } }, item: { name: 'n' } },
      ),
    ).toBe('{{unknown}} {{deps.a.unknown}} {{item.missing}} x');
  });

  it('renders item and nested item property placeholders', () => {
    expect(renderPromptTemplate('Task: {{item}}', { item: 'do it' })).toBe('Task: do it');
    expect(renderPromptTemplate('Name: {{item.name}}', { item: { name: 'alpha' } })).toBe(
      'Name: alpha',
    );
    expect(
      renderPromptTemplate('Nested: {{item.meta.id}}', { item: { meta: { id: 42 } } }),
    ).toBe('Nested: 42');
    expect(
      renderPromptTemplate('JSON: {{item}}', { item: { name: 'alpha', count: 2 } }),
    ).toBe('JSON: {"name":"alpha","count":2}');
    expect(
      renderPromptTemplate('Array: {{item.tags.1}}', { item: { tags: ['x', 'y'] } }),
    ).toBe('Array: y');
  });

  it('truncates dependency output with 60% head and 40% tail', () => {
    const text = `${'H'.repeat(60)}${'M'.repeat(100)}${'T'.repeat(40)}`;
    const expected = `${'H'.repeat(60)}\n... [truncated 100 chars] ...\n${'T'.repeat(40)}`;
    expect(truncateWithHeadTail(text, 100)).toBe(expected);
    expect(truncateWithHeadTail('short', 100)).toBe('short');
    expect(
      renderPromptTemplate(
        '{{deps.a.output}}',
        { deps: { a: { outputText: text } } },
        { maxDepChars: 100 },
      ),
    ).toBe(expected);
  });

  it('enforces a total injected character budget across placeholders', () => {
    const a = 'A'.repeat(40);
    const b = 'B'.repeat(200);
    const c = 'C'.repeat(200);
    const rendered = renderPromptTemplate(
      '{{deps.a.output}}|{{deps.b.output}}|{{deps.c.output}}',
      { deps: { a: { outputText: a }, b: { outputText: b }, c: { outputText: c } } },
      { maxDepChars: 150, maxTotalChars: 100 },
    );
    const [first, second, third] = rendered.split('|');
    expect(first).toBe(a);
    expect(second).toBe(truncateWithHeadTail(b, 60));
    expect(second).toContain('truncated 140 chars');
    expect(third).toBe('');
    // Only 100 injected content characters were allowed (40 from a, 60 from b).
    expect(first!.length + 60).toBe(100);
    expect(rendered).not.toContain('C');
  });

  it('does not re-expand placeholders that appear inside upstream output', () => {
    const rendered = renderPromptTemplate(
      'A={{deps.a.output}} B={{deps.b.output}} I={{item.name}}',
      {
        deps: {
          a: { outputText: 'literal {{deps.b.output}} and {{item.name}}' },
          b: { outputText: 'SECRET_B' },
        },
        item: { name: 'SECRET_ITEM' },
      },
    );
    expect(rendered).toBe(
      'A=literal {{deps.b.output}} and {{item.name}} B=SECRET_B I=SECRET_ITEM',
    );
  });
});
