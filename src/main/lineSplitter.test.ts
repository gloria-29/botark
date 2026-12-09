import { describe, expect, it } from 'vitest'
import { LineSplitter } from './lineSplitter'

describe('LineSplitter', () => {
  it('yields identical lines across arbitrary chunk boundaries, CRLF, and empty chunks', () => {
    const text = 'first\r\nsecond\n\nthird with 中文 🚀\r\npartial-tail'
    const expected = text.split(/\r?\n/)
    for (let size = 1; size <= 17; size++) {
      const splitter = new LineSplitter()
      const out: string[] = []
      for (let i = 0; i < text.length; i += size) {
        out.push(...splitter.lines(text.slice(i, i + size)))
        out.push(...splitter.lines(''))
      }
      const tail = splitter.flush()
      if (tail) out.push(tail)
      expect(out).toEqual(expected)
    }
  })

  it('throws and resets when a line exceeds maxLineLength', () => {
    const splitter = new LineSplitter(10, () => new Error('too long'))
    expect(() => [...splitter.lines('0123456789X\n')]).toThrow('too long')
    expect(() => [...splitter.lines('01234567890')]).toThrow('too long')
    expect([...splitter.lines('ok\n')]).toEqual(['ok'])
  })
})
