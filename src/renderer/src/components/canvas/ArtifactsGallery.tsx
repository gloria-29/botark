import { useCallback, useMemo, useState } from 'react'
import { ChevronDown, Search, SearchX } from 'lucide-react'
import type { NativeDocumentTarget } from '@/components/chat/NativeDocumentDialog'
import { SegmentedControl, type SegmentedOption } from '@/components/ui/SegmentedControl'
import { ArkProjectStackSvg } from '@/components/ui/ArkGlyphs'
import { desktopCopy, useDesktopLocale } from '@/lib/desktopCopy'
import { useBotStore } from '@/store/botStore'
import { useRooms } from '@/rooms/roomStore'
import {
  filterArtifacts,
  type ArtifactItem,
  type ArtifactKind
} from '@/workspace/canvasModel'
import { ArtifactCard } from './ArtifactCard'
import { openCanvasSource } from './canvasNavigation'
import {
  artifactSource,
  buildArtifactDocumentTarget,
  collectArtifactAuthors,
  resolveArtifactAccountId,
  resolveArtifactAgentId,
  resolveArtifactSourceName
} from './canvasView'

export interface ArtifactsGalleryProps {
  artifacts: readonly ArtifactItem[]
}

type KindFilter = ArtifactKind | 'all'

const KIND_ORDER: readonly ArtifactKind[] = ['final', 'document', 'code', 'html', 'image', 'file']

const KIND_FILTER_LABEL: Record<KindFilter, { zh: string; en: string }> = {
  all: { zh: '全部', en: 'All' },
  final: { zh: '交付', en: 'Final' },
  document: { zh: '文档', en: 'Docs' },
  code: { zh: '代码', en: 'Code' },
  html: { zh: '网页', en: 'HTML' },
  image: { zh: '图片', en: 'Images' },
  file: { zh: '文件', en: 'Files' }
}

export function ArtifactsGallery({ artifacts }: ArtifactsGalleryProps) {
  useDesktopLocale()
  const [query, setQuery] = useState('')
  const [kind, setKind] = useState<KindFilter>('all')
  const [authorBotId, setAuthorBotId] = useState<string>('all')
  const bots = useBotStore((s) => s.bots)
  const rooms = useRooms((s) => s.rooms)
  const setActiveDocument = useBotStore((s) => s.setActiveDocument)

  const authors = useMemo(() => collectArtifactAuthors(artifacts), [artifacts])
  const kindOptions = useMemo<ReadonlyArray<SegmentedOption<KindFilter>>>(() => {
    const counts = new Map<ArtifactKind, number>()
    for (const item of artifacts) counts.set(item.kind, (counts.get(item.kind) ?? 0) + 1)
    const options: SegmentedOption<KindFilter>[] = [
      {
        value: 'all',
        label: desktopCopy(KIND_FILTER_LABEL.all.zh, KIND_FILTER_LABEL.all.en),
        badge: <span className="text-[10.5px] text-ink-muted tabular-nums">{artifacts.length}</span>
      }
    ]
    for (const candidate of KIND_ORDER) {
      const count = counts.get(candidate) ?? 0
      options.push({
        value: candidate,
        label: desktopCopy(KIND_FILTER_LABEL[candidate].zh, KIND_FILTER_LABEL[candidate].en),
        ...(count > 0
          ? { badge: <span className="text-[10.5px] text-ink-muted tabular-nums">{count}</span> }
          : {})
      })
    }
    return options
  }, [artifacts])

  const filtered = useMemo(
    () =>
      filterArtifacts(artifacts, {
        kind,
        query,
        ...(authorBotId !== 'all' ? { authorBotId } : {})
      }),
    [artifacts, kind, query, authorBotId]
  )

  const authorByBot = useMemo(() => new Map(bots.map((bot) => [bot.id, bot])), [bots])

  const handleOpen = useCallback(
    (artifact: ArtifactItem) => {
      const target = buildArtifactDocumentTarget(artifact, {
        accountId: resolveArtifactAccountId(artifact, bots, rooms),
        agentId: resolveArtifactAgentId(artifact, bots, rooms)
      })
      if (target) setActiveDocument(target)
    },
    [bots, rooms, setActiveDocument]
  )

  const handleOpenDoc = useCallback(
    (artifact: ArtifactItem, doc: NativeDocumentTarget) => {
      setActiveDocument({
        ...doc,
        platformId: doc.platformId ?? artifact.platformId,
        agentId: doc.agentId ?? resolveArtifactAgentId(artifact, bots, rooms)
      })
    },
    [bots, rooms, setActiveDocument]
  )

  const handleOpenSource = useCallback((artifact: ArtifactItem) => {
    openCanvasSource(artifactSource(artifact))
  }, [])

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center gap-2.5 border-b border-line px-5 py-3">
        <label className="relative flex min-w-[200px] flex-1 items-center sm:max-w-[300px]">
          <Search className="pointer-events-none absolute left-3 size-3.5 text-ink-muted" aria-hidden />
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={desktopCopy('搜索产物、代码或作者…', 'Search artifacts, code, or authors…')}
            aria-label={desktopCopy('搜索产物', 'Search artifacts')}
            className="h-8 w-full rounded-full border border-line bg-surface pr-3 pl-8 text-[12.5px] text-ink shadow-soft outline-none placeholder:text-ink-faint focus:border-accent-300 focus:ring-3 focus:ring-accent-100"
          />
        </label>
        <SegmentedControl
          size="xs"
          value={kind}
          onValueChange={setKind}
          options={kindOptions}
          aria-label={desktopCopy('产物类型', 'Artifact type')}
        />
        <label className="relative ml-auto inline-flex items-center">
          <span className="sr-only">{desktopCopy('按作者筛选', 'Filter by author')}</span>
          <select
            value={authorBotId}
            onChange={(event) => setAuthorBotId(event.target.value)}
            aria-label={desktopCopy('按作者筛选', 'Filter by author')}
            className="h-8 max-w-[180px] appearance-none truncate rounded-full border border-line bg-surface pr-7 pl-3 text-[12px] font-medium text-ink shadow-soft outline-none hover:bg-hover focus:border-accent-300"
          >
            <option value="all">{desktopCopy('全部作者', 'All authors')}</option>
            {authors.map((author) => (
              <option key={author.botId} value={author.botId}>
                {author.name}
              </option>
            ))}
          </select>
          <ChevronDown className="pointer-events-none absolute right-2.5 size-3.5 text-ink-muted" aria-hidden />
        </label>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-5">
        {filtered.length === 0 ? (
          <div className="flex h-full min-h-[280px] flex-col items-center justify-center text-center">
            <span className="grid size-12 place-items-center rounded-full bg-sunken text-ink-muted">
              {artifacts.length === 0 ? <ArkProjectStackSvg className="size-6" /> : <SearchX className="size-5" aria-hidden />}
            </span>
            <p className="mt-3 text-[14px] font-medium text-ink">
              {artifacts.length === 0
                ? desktopCopy('还没有产物', 'No artifacts yet')
                : desktopCopy('没有匹配的产物', 'No matching artifacts')}
            </p>
            <p className="mt-1 max-w-[320px] text-[12.5px] leading-5 text-ink-muted">
              {artifacts.length === 0
                ? desktopCopy(
                    '当 Bot 或协作房间生成报告、代码、网页或图片时，会在这里汇总展示。',
                    'Reports, code, pages, and images produced by your bots and rooms will appear here.'
                  )
                : desktopCopy('试试调整搜索关键词或筛选条件。', 'Try adjusting your search or filters.')}
            </p>
          </div>
        ) : (
          <div className="mx-auto grid max-w-[1120px] gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {filtered.map((artifact) => {
              const authorId = artifact.authorBotId ?? artifact.botId
              return (
                <ArtifactCard
                  key={artifact.id}
                  artifact={artifact}
                  bot={authorId ? authorByBot.get(authorId) : undefined}
                  ownerAccountId={resolveArtifactAccountId(artifact, bots, rooms)}
                  sourceName={resolveArtifactSourceName(artifact, bots, rooms)}
                  onOpen={handleOpen}
                  onOpenDoc={(doc) => handleOpenDoc(artifact, doc)}
                  onOpenSource={handleOpenSource}
                />
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}
