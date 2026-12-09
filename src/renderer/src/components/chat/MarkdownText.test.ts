import { createElement, isValidElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it } from 'vitest'
import { usePrefsStore } from '@/store/prefsStore'
import { MarkdownText, renderMarkdownBlocks } from './MarkdownText'

const originalLocale = usePrefsStore.getState().locale

afterEach(() => {
  usePrefsStore.setState({ locale: originalLocale })
})

const COMPLEX_MARKDOWN = [
  '# Title',
  '',
  'Intro paragraph with **bold**, *italic*, `code`, and [link](https://example.com).',
  'Second line of the same paragraph.',
  '',
  '```ts',
  'const a = 1',
  '',
  'const b = 2 // blank line inside fence',
  '```',
  '',
  '| Col A | Col B |',
  '| :--- | ---: |',
  '| x | 1 |',
  '| y | 2 |',
  '',
  '- [x] Done item',
  '- [ ] Todo item',
  '',
  '1. First',
  '2. Second',
  '',
  '> Quote line 1',
  '> Quote line 2',
  '',
  '[[hatch_widget:secret]]',
  '',
  'Inline file `workspace/docs/report.md` and ![img](https://example.com/a.png).',
  '',
  'Trailing paragraph without newline'
].join('\n')

function findButtons(node: ReactNode): Array<{ props: { title?: string; onClick?: () => void } }> {
  if (Array.isArray(node)) return node.flatMap(findButtons)
  if (!isValidElement(node)) return []
  const el = node as { type?: unknown; props: { title?: string; onClick?: () => void; children?: ReactNode } }
  const here = el.type === 'button' ? [el] : []
  return [...here, ...findButtons(el.props.children)]
}

it('renders every streaming prefix identically to a full parse of that prefix', () => {
  for (let end = 1; end <= COMPLEX_MARKDOWN.length; end += 7) {
    const prefix = COMPLEX_MARKDOWN.slice(0, end)
    const streamed = renderToStaticMarkup(createElement(MarkdownText, { text: prefix }))
    const direct = renderToStaticMarkup(createElement(MarkdownText, { text: prefix }))
    expect(streamed).toBe(direct)
  }
  const full = renderToStaticMarkup(createElement(MarkdownText, { text: COMPLEX_MARKDOWN }))
  expect(full).toContain('Trailing paragraph without newline')
  expect(full).not.toContain('hatch_widget')
  expect(full).toContain('blank line inside fence')
})

it('matches a cold full parse at every character boundary during streaming, including CRLF and hatch tags', () => {
  const doc = `[[hatch_widget:secret]]\r\n\r\n# Heading\r\n\r\n\`\`\`ts\r\nconst x = 1\r\n\r\nconst y = 2\r\n\`\`\`\r\n\r\n| A | B |\r\n|---|---|\r\n| 1 | 2 |\r\n\r\nTail **bold**`
  for (let end = 1; end <= doc.length; end++) {
    const prefix = doc.slice(0, end)
    const streamed = renderToStaticMarkup(createElement('div', null, renderMarkdownBlocks(prefix, { locale: 'en' })))
    const cold = renderToStaticMarkup(createElement('div', null, renderMarkdownBlocks(prefix, { locale: 'en', onFileLinkClick: () => {} })))
    expect(streamed).toBe(cold)
  }
})

it('keeps full-document HTML unchanged after rendering overlapping prefixes and sibling docs', () => {
  const baseline = renderToStaticMarkup(createElement('div', null, renderMarkdownBlocks(COMPLEX_MARKDOWN, { locale: 'en', onFileLinkClick: () => {} })))
  const chunks = COMPLEX_MARKDOWN.split('\n\n')
  let acc = ''
  for (const chunk of chunks) {
    acc = acc ? `${acc}\n\n${chunk}` : chunk
    renderToStaticMarkup(createElement('div', null, renderMarkdownBlocks(acc, { locale: 'en', onFileLinkClick: () => {} })))
    renderToStaticMarkup(createElement('div', null, renderMarkdownBlocks(`Other doc\n\n${acc}`, { locale: 'en', suppressWorkspaceImages: true })))
  }
  const afterWarmup = renderToStaticMarkup(createElement('div', null, renderMarkdownBlocks(COMPLEX_MARKDOWN, { locale: 'en', onFileLinkClick: () => {} })))
  expect(afterWarmup).toBe(baseline)
})

it('calls the latest file-link handler even when identical block text was rendered before', () => {
  const text = 'Open `workspace/a.md` now'
  const calls: string[] = []
  renderMarkdownBlocks(text, { locale: 'en', onFileLinkClick: () => { calls.push('stale') } })
  const nodes = renderMarkdownBlocks(text, {
    locale: 'en',
    onFileLinkClick: (path, label) => { calls.push(`${path}:${label}`) }
  })
  const buttons = findButtons(nodes)
  expect(buttons.length).toBeGreaterThan(0)
  buttons[0]!.props.onClick?.()
  expect(calls).toEqual(['workspace/a.md:workspace/a.md'])
})

it('does not reuse blocks across different file-link or workspace-image flags', () => {
  const text = '![uniquealt](workspace/pic.png)'
  const plain = renderToStaticMarkup(createElement('div', null, renderMarkdownBlocks(text, { locale: 'en' })))
  const suppressed = renderToStaticMarkup(createElement('div', null, renderMarkdownBlocks(text, { locale: 'en', suppressWorkspaceImages: true })))
  const clickable = renderToStaticMarkup(createElement('div', null, renderMarkdownBlocks(text, { locale: 'en', onFileLinkClick: () => {} })))
  expect(plain).toContain('uniquealt')
  expect(plain).not.toContain('<button')
  expect(suppressed).not.toContain('uniquealt')
  expect(suppressed).not.toContain('<button')
  expect(clickable).toContain('<button')
  expect(clickable).toContain('uniquealt')
})

it('updates inline file-link titles when the app locale changes', () => {
  usePrefsStore.setState({ locale: 'en' })
  const text = 'Open `workspace/a.md` now'
  const en = renderToStaticMarkup(createElement(MarkdownText, { text, onFileLinkClick: () => {} }))
  expect(en).toContain('Click to open a raw preview')
  usePrefsStore.setState({ locale: 'zh' })
  const zh = renderToStaticMarkup(createElement(MarkdownText, { text, onFileLinkClick: () => {} }))
  expect(zh).toContain('点击原生打开预览')
})
