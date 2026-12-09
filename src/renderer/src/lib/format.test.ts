import { describe, expect, it } from 'vitest'
import { previewTextSnippet } from './format'

describe('previewTextSnippet', () => {
  it('collapses whitespace identically to a full replace for short and multiline text', () => {
    const samples = [
      '',
      '   ',
      'Hello world',
      '  Leading and trailing  ',
      'Line one\n\nLine two\twith\ttabs',
      'Unicode\u3000space\u00a0and\u2028separator',
      '## Heading\n\nParagraph with **bold** and `code`.'
    ]
    for (const sample of samples) {
      expect(previewTextSnippet(sample)).toBe(sample.replace(/\s+/g, ' ').trim())
    }
  })

  it('bounds work on long streaming replies while keeping the exact visible prefix', () => {
    const long = `${'\n'.repeat(2_000)}${'word '.repeat(200)}${' '.repeat(5_000)}tail ${'x'.repeat(50_000)}`
    const full = long.replace(/\s+/g, ' ').trim()
    const snippet = previewTextSnippet(long, 200)
    expect(snippet).toBe(full.slice(0, 200).trimEnd())
    expect(full.startsWith(snippet)).toBe(true)
  })
})
