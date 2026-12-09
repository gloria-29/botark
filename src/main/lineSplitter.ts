/**
 * Incremental UTF-8 text line splitter.
 *
 * Scans only the incoming chunk for `\n` boundaries and buffers just the
 * incomplete trailing line, instead of concatenating onto a growing string and
 * rescanning/splitting it from index 0 on every chunk (which flattens V8 rope
 * strings and turns multi-chunk snapshots into O(n^2) copies).
 */
export class LineSplitter {
  private buffer = ''

  constructor(
    private readonly maxLineLength = Infinity,
    private readonly oversizedLine: () => Error = () => new Error('Stream line too large')
  ) {}

  *lines(chunk: string): Generator<string> {
    if (!chunk) return
    let start = 0
    let nl = chunk.indexOf('\n')
    while (nl !== -1) {
      this.checkLength(this.buffer.length + nl - start)
      const raw = this.buffer ? this.buffer + chunk.slice(start, nl) : chunk.slice(start, nl)
      this.buffer = ''
      yield raw.endsWith('\r') ? raw.slice(0, -1) : raw
      start = nl + 1
      nl = chunk.indexOf('\n', start)
    }
    this.checkLength(this.buffer.length + chunk.length - start)
    if (start < chunk.length) this.buffer += chunk.slice(start)
  }

  /** Take any remaining partial line (call after flushing the TextDecoder). */
  flush(): string {
    const tail = this.buffer
    this.buffer = ''
    return tail.endsWith('\r') ? tail.slice(0, -1) : tail
  }

  private checkLength(length: number): void {
    if (length > this.maxLineLength) {
      this.buffer = ''
      throw this.oversizedLine()
    }
  }
}
