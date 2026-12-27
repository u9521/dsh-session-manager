// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useSyncExternalStore, type ReactNode } from 'react'
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import {
  API_ENDPOINTS,
  PLUGIN_ID,
  type AttachmentCleanResult,
  type AttachmentScanResult,
  type CleanAttachmentsRequest,
  type OldGenerationScanResult,
  type PluginTaskSnapshot,
  type PluginTasksStatusResult,
  type SessionManagerStatus,
  type UnreferencedAttachmentItem,
  type UpgradeScanResult,
} from '../src/types.ts'
import {
  attachmentPreviewUrl,
  cleanAttachments,
  getCachedAttachmentsScan,
  scanAttachments,
  startAttachmentsScan,
} from '../src/client/api.ts'
import { formatBytes, formatTimestamp } from '../src/client/format.ts'
import { createTranslator } from '../src/client/locale/index.ts'
import { en } from '../src/client/locale/en.ts'
import { zh } from '../src/client/locale/zh.ts'
import { AttachmentsSection } from '../src/client/panel/AttachmentsSection.tsx'
import {
  SessionManagerPage,
  type SessionManagerPageProps,
} from '../src/client/panel/SessionManagerPage.tsx'
import {
  createSessionManagerUiStore,
  type SessionManagerUiState,
} from '../src/client/panel/ui-store.ts'
import { createNavigationStore } from '../src/client/panel/navigation-store.ts'
import { CSS } from '../src/client/styles.ts'
import { Z_INDEX } from '../src/client/ui/z-index.ts'

const enT = createTranslator(en)
const PageTestPortal = ({ children }: { children?: ReactNode }) => (
  <>{children}</>
)
const usePageTestPortal = () => PageTestPortal

function pageTestProps(): SessionManagerPageProps {
  const instance = createSessionManagerUiStore().create()
  return {
    useStore: <Selected,>(
      selector: (state: SessionManagerUiState) => Selected,
    ) =>
      useSyncExternalStore(instance.subscribe, () =>
        selector(instance.getSnapshot()),
      ),
    actions: instance.actions,
    t: enT,
    useDocumentPortal: usePageTestPortal,
    refreshHostSessions: async () => {},
    navigationStore: createNavigationStore(),
    openHostSession: () => {},
    notify: () => {},
  }
}
const zhT = createTranslator(zh)

const IMG_ID = `sha256:${'595ed3e1'.padEnd(64, 'a')}`
const IMG2_ID = `sha256:${'a1b2c3d4'.padEnd(64, 'b')}`
const FILE_ID = `sha256:${'deadbeef'.padEnd(64, 'c')}`
const FILE2_ID = `sha256:${'01234567'.padEnd(64, 'e')}`
const PROTECTED_IMG_ID = `sha256:${'feedface'.padEnd(64, 'd')}`
const PROTECTED_FILE_ID = `sha256:${'cafebabe'.padEnd(64, 'f')}`

function makeItem(
  overrides: Partial<UnreferencedAttachmentItem> = {},
): UnreferencedAttachmentItem {
  return {
    attachmentId: IMG_ID,
    kind: 'image',
    sizeBytes: 1024,
    modifiedAt: 1_700_000_000_000,
    inGracePeriod: false,
    mediaType: null,
    width: null,
    height: null,
    fileNames: [],
    path: `/data/attachments/objects/${IMG_ID.slice(7, 9)}/${IMG_ID.slice(7)}`,
    previewable: false,
    ...overrides,
  }
}

const imageItem = makeItem({
  attachmentId: IMG_ID,
  kind: 'image',
  sizeBytes: 1536,
  modifiedAt: 1_700_000_000_000,
  mediaType: 'image/jpeg',
  width: 1621,
  height: 630,
  path: `/data/attachments/objects/59/${IMG_ID.slice(7)}`,
  previewable: true,
})

const pngItem = makeItem({
  attachmentId: IMG2_ID,
  kind: 'image',
  sizeBytes: 512,
  modifiedAt: 1_700_000_050_000,
  mediaType: 'image/png',
  path: `/data/attachments/objects/a1/${IMG2_ID.slice(7)}`,
  previewable: false,
})

const fileItem = makeItem({
  attachmentId: FILE_ID,
  kind: 'file',
  sizeBytes: 2048,
  modifiedAt: 1_700_000_100_000,
  fileNames: ['report.pdf', 'notes.txt'],
  path: `/data/attachments/files/de/${FILE_ID.slice(7)}/report.pdf`,
})

const unnamedFileItem = makeItem({
  attachmentId: FILE2_ID,
  kind: 'file',
  sizeBytes: 300,
  modifiedAt: 1_700_000_150_000,
  path: `/data/attachments/objects/01/${FILE2_ID.slice(7)}`,
})

const protectedImage = makeItem({
  attachmentId: PROTECTED_IMG_ID,
  kind: 'image',
  sizeBytes: 1024,
  modifiedAt: 1_700_000_500_000,
  inGracePeriod: true,
  mediaType: 'image/webp',
  width: 800,
  height: 600,
  path: `/data/attachments/objects/fe/${PROTECTED_IMG_ID.slice(7)}`,
  previewable: true,
})

const protectedFile = makeItem({
  attachmentId: PROTECTED_FILE_ID,
  kind: 'file',
  sizeBytes: 100,
  modifiedAt: 1_700_000_550_000,
  inGracePeriod: true,
  fileNames: ['draft.txt'],
  path: `/data/attachments/files/ca/${PROTECTED_FILE_ID.slice(7)}/draft.txt`,
})

const UNREFERENCED_BYTES = 1536 + 512 + 2048 + 300
const PROTECTED_BYTES = 1024 + 100

function makeScan(
  overrides: Partial<AttachmentScanResult> = {},
): AttachmentScanResult {
  return {
    supported: true,
    unsupportedReason: null,
    rootPath: '/data/attachments',
    gracePeriodMinutes: 60,
    totalObjects: 10,
    totalBytes: 20_000,
    referencedCount: 4,
    unreferenced: [imageItem, pngItem, fileItem, unnamedFileItem],
    protectedRecent: [protectedImage, protectedFile],
    unreferencedCount: 4,
    unreferencedBytes: UNREFERENCED_BYTES,
    protectedRecentCount: 2,
    protectedRecentBytes: PROTECTED_BYTES,
    scannedSessions: 12,
    runningSessionCount: 0,
    unreadableSessions: [],
    durationMs: 42,
    scannedAt: 1_700_000_300_000,
    ...overrides,
  }
}

function makeCleanResult(
  overrides: Partial<AttachmentCleanResult> = {},
): AttachmentCleanResult {
  return {
    deletedIds: [IMG_ID],
    deletedFiles: 2,
    freedBytes: 1536,
    skipped: [],
    errors: [],
    ...overrides,
  }
}

function makePluginTask(
  overrides: Partial<PluginTaskSnapshot> = {},
): PluginTaskSnapshot {
  const now = 1_700_000_000_000
  return {
    taskId: 'ptask-attachments',
    domain: 'attachments',
    kind: 'attachments_scan',
    phase: 'running',
    title: 'Scan unreferenced attachments',
    stage: 'enumerating',
    scopeLabel: null,
    workspaceId: null,
    completed: 0,
    total: 0,
    indeterminate: true,
    failedCount: 0,
    cancellable: true,
    error: null,
    createdAt: now,
    startedAt: now,
    updatedAt: now,
    finishedAt: null,
    ...overrides,
  }
}

function makeTasksStatus(
  overrides: Partial<PluginTasksStatusResult> = {},
): PluginTasksStatusResult {
  return {
    activeTasks: [],
    queuedTasks: [],
    recentTasks: [],
    alerts: [],
    searchDbStats: null,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  }
}

const baseStatus: SessionManagerStatus = {
  pluginId: PLUGIN_ID,
  version: '0.1.0',
  backend: 'jsonl',
  backendDetail: null,
  capabilities: {
    upgrade: true,
    oldGenerationsCleanup: true,
    archiveDelete: true,
    attachmentCleanup: true,
    rollback: false,
    workspaceSearch: false,
  },
  upgradeJob: null,
}

const emptyUpgradeScan: UpgradeScanResult = {
  backend: 'jsonl',
  candidates: [],
  totalSessions: 0,
  currentSessions: 0,
  inUseCount: 0,
  targetVersion: 4,
  scannedAt: 1_700_000_000_000,
}

const emptyOldGenScan: OldGenerationScanResult = {
  backend: 'jsonl',
  sessions: [],
  totalFiles: 0,
  totalBytes: 0,
  scannedAt: 1_700_000_000_000,
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

type Route = (url: URL, init?: RequestInit) => Response | Promise<Response>

interface FetchCall {
  url: URL
  raw: string
  init: RequestInit | undefined
}

function installFetch(routes: Partial<Record<string, Route>>) {
  const calls: FetchCall[] = []
  const fetchMock = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const raw =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url
      const url = new URL(raw, 'http://localhost')
      calls.push({ url, raw, init })
      const handler = routes[url.pathname]
      if (handler === undefined) {
        throw new Error(`Unexpected fetch URL: ${url.pathname}`)
      }
      return handler(url, init)
    },
  )
  vi.stubGlobal('fetch', fetchMock)
  return { fetchMock, calls }
}

function rowTitles(): (string | null)[] {
  return Array.from(
    document.querySelectorAll('.dsm-list-row--attachments .dsm-row-title'),
  ).map((element) => element.textContent)
}

describe('attachment cleanup client', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  it('keeps en and zh dictionaries key-for-key symmetric and covers attachment keys', () => {
    const enKeys = Object.keys(en).sort()
    const zhKeys = Object.keys(zh).sort()
    expect(zhKeys).toEqual(enKeys)
    for (const key of enKeys) {
      expect(en[key as keyof typeof en]).not.toBe('')
      expect(zh[key as keyof typeof zh]).not.toBe('')
    }
    for (const key of [
      'tabs.attachments',
      'attachments.title',
      'attachments.description',
      'attachments.confirm.unreadableAck',
      'attachments.result.summary',
      'error.attachment_cleanup_in_progress',
      'error.unreadable_sessions',
      'error.attachment_not_found',
    ] as const) {
      expect(en).toHaveProperty(key)
      expect(zh).toHaveProperty(key)
    }
    expect(enT('tabs.attachments')).toBe('Attachment Cleanup')
    expect(zhT('tabs.attachments')).toBe('附件清理')
    expect(zhT('error.attachment_cleanup_in_progress')).toContain('附件清理')
    expect(enT('error.unreadable_sessions')).toContain('unreadable')
    // Short kind labels are localized instead of hardcoded.
    expect(en['attachments.kind.imageShort']).toBe('IMG')
    expect(en['attachments.kind.fileShort']).toBe('FILE')
    expect(zh['attachments.kind.imageShort']).toBe('图片')
    expect(zh['attachments.kind.fileShort']).toBe('文件')
    // Deprecated placeholder keys are fully removed.
    expect(Object.keys(en).some((key) => key.startsWith('upcoming.'))).toBe(
      false,
    )
    expect(Object.keys(zh).some((key) => key.startsWith('upcoming.'))).toBe(
      false,
    )
    for (const removed of ['tabs.comingSoon', 'tabs.phase2', 'tabs.phase3']) {
      expect(en).not.toHaveProperty(removed)
      expect(zh).not.toHaveProperty(removed)
    }
  })

  it('builds preview URLs and scans/cleans through the shared endpoints', async () => {
    const { calls, fetchMock } = installFetch({
      [API_ENDPOINTS.scanAttachments]: () =>
        jsonResponse({ ok: true, data: makeScan() }),
      [API_ENDPOINTS.cleanAttachments]: () =>
        jsonResponse({ ok: true, data: makeCleanResult() }),
    })

    const plain = await scanAttachments()
    expect(plain.totalObjects).toBe(10)
    expect(calls[0]?.raw).toBe(API_ENDPOINTS.scanAttachments)
    expect(calls[0]?.init).toMatchObject({
      method: 'GET',
      credentials: 'same-origin',
      headers: { Accept: 'application/json' },
    })

    await scanAttachments(15)
    expect(calls[1]?.raw).toBe(
      `${API_ENDPOINTS.scanAttachments}?graceMinutes=15`,
    )
    await scanAttachments(0)
    expect(calls[2]?.raw).toBe(
      `${API_ENDPOINTS.scanAttachments}?graceMinutes=0`,
    )

    const body: CleanAttachmentsRequest = {
      attachmentIds: [IMG_ID],
      graceMinutes: 60,
      allowUnreadableSessions: true,
    }
    const cleaned = await cleanAttachments(body)
    expect(cleaned.deletedIds).toEqual([IMG_ID])
    const cleanCall = calls[3]
    expect(cleanCall?.raw).toBe(API_ENDPOINTS.cleanAttachments)
    expect(cleanCall?.init).toMatchObject({
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
    })
    expect(JSON.parse(String(cleanCall?.init?.body))).toEqual(body)

    expect(attachmentPreviewUrl(IMG_ID)).toBe(
      `${API_ENDPOINTS.previewAttachment}?id=${encodeURIComponent(IMG_ID)}`,
    )
    expect(fetchMock).toHaveBeenCalledTimes(4)

    const abortError = new DOMException('aborted', 'AbortError')
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw abortError
      }),
    )
    await expect(scanAttachments(60)).rejects.toBe(abortError)
  })

  it('reads cached attachment scans and starts background scans through unified endpoints', async () => {
    const { calls } = installFetch({
      [API_ENDPOINTS.scanAttachments]: (url) =>
        jsonResponse({
          ok: true,
          data: url.searchParams.get('cached') === 'only' ? makeScan() : null,
        }),
      [API_ENDPOINTS.startAttachmentsScan]: () =>
        jsonResponse({
          ok: true,
          data: { task: makePluginTask(), reused: false },
        }),
    })

    const cached = await getCachedAttachmentsScan(15)
    expect(cached?.totalObjects).toBe(10)
    expect(calls[0]?.url.pathname).toBe(API_ENDPOINTS.scanAttachments)
    expect(calls[0]?.url.searchParams.get('cached')).toBe('only')
    expect(calls[0]?.url.searchParams.get('graceMinutes')).toBe('15')
    expect(calls[0]?.init).toMatchObject({
      method: 'GET',
      credentials: 'same-origin',
    })

    await getCachedAttachmentsScan()
    expect(calls[1]?.raw).toBe(`${API_ENDPOINTS.scanAttachments}?cached=only`)

    const started = await startAttachmentsScan({
      graceMinutes: 60,
      force: true,
    })
    expect(started.reused).toBe(false)
    expect(calls[2]?.raw).toBe(API_ENDPOINTS.startAttachmentsScan)
    expect(calls[2]?.init).toMatchObject({
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
    })
    expect(JSON.parse(String(calls[2]?.init?.body))).toEqual({
      graceMinutes: 60,
      force: true,
    })
  })

  it('styles thumbnails, filter chips, protected lists, and the lightbox with theme tokens', () => {
    for (const selector of [
      '.dsm-att-grace',
      '.dsm-att-thumb',
      '.dsm-att-thumb-img',
      '.dsm-att-protected',
      '.dsm-att-ack',
      '.dsm-att-unreadable-box',
      '.dsm-att-row-main',
      '.dsm-list-row--attachments',
      '.dsm-filter-chip',
      '.dsm-batch-bar',
      '.dsm-modal-dialog--lightbox',
      '.dsm-lightbox-body',
      '.dsm-lightbox-img',
    ]) {
      expect(CSS).toContain(selector)
    }
    expect(CSS).toMatch(
      /\.dsm-att-thumb\s*\{[^}]*width:\s*40px;[^}]*height:\s*40px;/,
    )
    expect(CSS).toContain('var(--dsw-alias-')
    for (const removed of [
      '.dsm-att-grace-select',
      '.dsm-att-scan-meta',
      '.dsm-att-filter-group',
      '.dsm-att-filter-btn',
      '.dsm-att-select',
    ]) {
      expect(CSS).not.toContain(removed)
    }
  })

  describe('AttachmentsSection', () => {
    it('renders metrics, preview thumbnails, file metadata, and the collapsed protected list', async () => {
      const { calls } = installFetch({
        [API_ENDPOINTS.scanAttachments]: () =>
          jsonResponse({ ok: true, data: makeScan() }),
      })
      render(<AttachmentsSection t={enT} />)
      await screen.findByText('JPEG · 1621 × 630')

      expect(
        screen.getByRole('region', { name: 'Unreferenced Attachments' }),
      ).toBeTruthy()
      expect(
        screen.getByRole('heading', { name: 'Unreferenced Attachments' }),
      ).toBeTruthy()
      expect(document.querySelector('.dsm-section-title')).not.toBeNull()
      expect(
        screen.getByRole('button', { name: 'Rescan attachments' }),
      ).toBeTruthy()
      const sortSelect = screen.getByRole('combobox', {
        name: 'Sort list',
      }) as HTMLSelectElement
      expect(sortSelect.value).toBe('size-desc')
      expect(
        Array.from(sortSelect.options).map((option) => [
          option.value,
          option.textContent,
        ]),
      ).toEqual([
        ['size-desc', 'Sorted by size (desc)'],
        ['size-asc', 'Size (asc)'],
        ['modified-desc', 'Modified (newest first)'],
        ['modified-asc', 'Modified (oldest first)'],
        ['title-asc', 'Title (A–Z)'],
        ['title-desc', 'Title (Z–A)'],
      ])
      expect(
        screen.getByText(/Scan the local content-addressed attachment store/),
      ).toBeTruthy()

      const metrics = Array.from(document.querySelectorAll('.dsm-metric-cell'))
      expect(metrics).toHaveLength(4)
      expect(
        metrics.map(
          (metric) => metric.querySelector('.dsm-metric-label')?.textContent,
        ),
      ).toEqual([
        'Total attachments',
        'Unreferenced attachments',
        'Reclaimable space',
        'In grace period',
      ])
      expect(
        metrics.map(
          (metric) => metric.querySelector('.dsm-metric-value')?.textContent,
        ),
      ).toEqual(['10', '4', formatBytes(UNREFERENCED_BYTES), '2'])
      const meta = document.querySelector('.dsm-search-summary')
      expect(meta?.textContent).toContain('Scanned 12 session(s)')
      expect(meta?.textContent).toContain('Took 42 ms')
      expect(meta?.textContent).toContain('4 attachment(s) referenced')

      // Default order is size descending: file (2 KB) → image (1.5 KB) → png → unnamed.
      const rows = Array.from(
        document.querySelectorAll('.dsm-list-row--attachments'),
      )
      expect(rows).toHaveLength(4)
      const fileRow = rows[0] as HTMLElement
      expect(within(fileRow).getByText('report.pdf, notes.txt')).toBeTruthy()
      expect(within(fileRow).getByText('File')).toBeTruthy()
      expect(within(fileRow).getByText('2 KB')).toBeTruthy()
      expect(within(fileRow).getByText('FILE')).toBeTruthy()
      expect(within(fileRow).getByTitle(fileItem.path).textContent).toBe(
        'report.pdf',
      )
      expect(
        within(fileRow).getByText('sha256:deadbeef…').getAttribute('title'),
      ).toBe(FILE_ID)

      const imageRow = rows[1] as HTMLElement
      expect(within(imageRow).getByText('JPEG · 1621 × 630')).toBeTruthy()
      expect(within(imageRow).getByText('Image')).toBeTruthy()
      expect(within(imageRow).getByText('1.5 KB')).toBeTruthy()
      expect(
        within(imageRow).getByText('sha256:595ed3e1…').getAttribute('title'),
      ).toBe(IMG_ID)
      expect(
        within(imageRow).getByText(formatTimestamp(imageItem.modifiedAt)),
      ).toBeTruthy()
      expect(within(imageRow).getByTitle(imageItem.path).textContent).toBe(
        imageItem.path.split('/').pop(),
      )
      const thumbButton = within(imageRow).getByRole('button', {
        name: 'Open full preview for JPEG · 1621 × 630',
      })
      const thumbImg = thumbButton.querySelector('img.dsm-att-thumb-img')
      expect(thumbImg?.getAttribute('src')).toBe(attachmentPreviewUrl(IMG_ID))
      expect(thumbImg?.getAttribute('loading')).toBe('lazy')
      expect(thumbImg?.getAttribute('alt')).toBe('Preview of JPEG · 1621 × 630')
      expect(
        within(imageRow).getByRole('button', {
          name: 'Clean attachment JPEG · 1621 × 630',
        }),
      ).toBeTruthy()

      const pngRow = rows[2] as HTMLElement
      expect(within(pngRow).getByText('PNG')).toBeTruthy()
      expect(within(pngRow).getByText('IMG')).toBeTruthy()
      expect(pngRow.querySelector('img')).toBeNull()

      const unnamedRow = rows[3] as HTMLElement
      expect(unnamedRow.querySelector('.dsm-row-title')?.textContent).toBe(
        'sha256:01234567…',
      )
      expect(within(unnamedRow).getByTitle(unnamedFileItem.path)).toBeTruthy()

      // Protected recent objects start collapsed and stay read-only when opened.
      expect(
        screen.getByText(
          '2 recently uploaded or modified unreferenced attachment(s) are within the grace period',
        ),
      ).toBeTruthy()
      expect(screen.queryByText('WEBP · 800 × 600')).toBeNull()
      const protectedBox = document.querySelector('.dsm-att-protected')
      expect(protectedBox).not.toBeNull()
      const toggle = screen.getByRole('button', {
        name: 'Show protected attachments',
      })
      expect(toggle.getAttribute('aria-expanded')).toBe('false')
      expect(toggle.textContent).toContain('Protected within grace window (2)')
      fireEvent.click(toggle)
      expect(await screen.findByText('WEBP · 800 × 600')).toBeTruthy()
      expect(screen.getByText('draft.txt')).toBeTruthy()
      expect(
        screen
          .getByRole('button', { name: 'Hide protected attachments' })
          .getAttribute('aria-expanded'),
      ).toBe('true')
      expect(
        within(protectedBox as HTMLElement).queryByRole('button', {
          name: /Clean/,
        }),
      ).toBeNull()
      fireEvent.click(
        screen.getByRole('button', { name: 'Hide protected attachments' }),
      )
      expect(screen.queryByText('WEBP · 800 × 600')).toBeNull()

      expect(calls[0]?.url.pathname).toBe(API_ENDPOINTS.scanAttachments)
      expect(calls[0]?.url.searchParams.get('graceMinutes')).toBe('60')
      expect(calls[0]?.init).toMatchObject({
        method: 'GET',
        credentials: 'same-origin',
      })
    })

    it('switches sort order for unreferenced and protected attachments together', async () => {
      installFetch({
        [API_ENDPOINTS.scanAttachments]: () =>
          jsonResponse({ ok: true, data: makeScan() }),
      })
      render(<AttachmentsSection t={enT} />)
      await screen.findByText('JPEG · 1621 × 630')
      const sortSelect = () =>
        screen.getByRole('combobox', { name: 'Sort list' }) as HTMLSelectElement
      const protectedTitles = () =>
        Array.from(
          document.querySelectorAll(
            '.dsm-att-protected-item .dsm-att-protected-name',
          ),
        ).map((element) => element.textContent)

      expect(sortSelect().value).toBe('size-desc')
      expect(rowTitles()).toEqual([
        'report.pdf, notes.txt',
        'JPEG · 1621 × 630',
        'PNG',
        'sha256:01234567…',
      ])
      fireEvent.click(
        screen.getByRole('button', { name: 'Show protected attachments' }),
      )
      expect(await screen.findByText('WEBP · 800 × 600')).toBeTruthy()
      expect(protectedTitles()).toEqual(['WEBP · 800 × 600', 'draft.txt'])

      const cases: readonly [string, readonly string[], readonly string[]][] = [
        [
          'size-asc',
          [
            'sha256:01234567…',
            'PNG',
            'JPEG · 1621 × 630',
            'report.pdf, notes.txt',
          ],
          ['draft.txt', 'WEBP · 800 × 600'],
        ],
        [
          'modified-desc',
          [
            'sha256:01234567…',
            'report.pdf, notes.txt',
            'PNG',
            'JPEG · 1621 × 630',
          ],
          ['draft.txt', 'WEBP · 800 × 600'],
        ],
        [
          'modified-asc',
          [
            'JPEG · 1621 × 630',
            'PNG',
            'report.pdf, notes.txt',
            'sha256:01234567…',
          ],
          ['WEBP · 800 × 600', 'draft.txt'],
        ],
        [
          'title-asc',
          [
            'JPEG · 1621 × 630',
            'PNG',
            'report.pdf, notes.txt',
            'sha256:01234567…',
          ],
          ['draft.txt', 'WEBP · 800 × 600'],
        ],
        [
          'title-desc',
          [
            'sha256:01234567…',
            'report.pdf, notes.txt',
            'PNG',
            'JPEG · 1621 × 630',
          ],
          ['WEBP · 800 × 600', 'draft.txt'],
        ],
        [
          'size-desc',
          [
            'report.pdf, notes.txt',
            'JPEG · 1621 × 630',
            'PNG',
            'sha256:01234567…',
          ],
          ['WEBP · 800 × 600', 'draft.txt'],
        ],
      ]
      for (const [value, expectedRows, expectedProtected] of cases) {
        fireEvent.change(sortSelect(), { target: { value } })
        expect(sortSelect().value).toBe(value)
        expect(rowTitles()).toEqual(expectedRows)
        expect(protectedTitles()).toEqual(expectedProtected)
      }
    })

    it('filters by text and type, shows the BatchBar tri-state select-all, inverts selection, and toggles rows', async () => {
      installFetch({
        [API_ENDPOINTS.scanAttachments]: () =>
          jsonResponse({ ok: true, data: makeScan() }),
      })
      render(<AttachmentsSection t={enT} />)
      await screen.findByText('JPEG · 1621 × 630')

      // Default order is size descending.
      expect(rowTitles()).toEqual([
        'report.pdf, notes.txt',
        'JPEG · 1621 × 630',
        'PNG',
        'sha256:01234567…',
      ])

      const search = screen.getByLabelText(
        'Filter unreferenced attachments',
      ) as HTMLInputElement
      fireEvent.change(search, { target: { value: 'jpeg' } })
      expect(rowTitles()).toEqual(['JPEG · 1621 × 630'])
      fireEvent.change(search, { target: { value: 'image/png' } })
      expect(rowTitles()).toEqual(['PNG'])
      fireEvent.change(search, { target: { value: 'report.pdf' } })
      expect(rowTitles()).toEqual(['report.pdf, notes.txt'])
      fireEvent.change(search, { target: { value: 'sha256:dead' } })
      expect(rowTitles()).toEqual(['report.pdf, notes.txt'])
      fireEvent.change(search, { target: { value: 'no-such-attachment' } })
      expect(
        screen.getByText(
          'No unreferenced attachments match the current filter.',
        ),
      ).toBeTruthy()
      expect(screen.getByText('No attachments match your filter')).toBeTruthy()
      expect(screen.getByRole('button', { name: 'Reset filters' })).toBeTruthy()
      fireEvent.change(search, { target: { value: '' } })
      expect(rowTitles()).toHaveLength(4)

      const imagesFilter = screen.getByRole('button', { name: 'Images' })
      fireEvent.click(imagesFilter)
      expect(imagesFilter.getAttribute('aria-pressed')).toBe('true')
      expect(rowTitles()).toEqual(['JPEG · 1621 × 630', 'PNG'])
      fireEvent.click(screen.getByRole('button', { name: 'Files' }))
      expect(rowTitles()).toEqual(['report.pdf, notes.txt', 'sha256:01234567…'])
      fireEvent.click(screen.getByRole('button', { name: 'All' }))
      expect(rowTitles()).toHaveLength(4)

      // BatchBar is only rendered while a selection exists.
      expect(screen.queryByRole('region', { name: 'Batch actions' })).toBeNull()
      expect(screen.queryByLabelText('Select all visible')).toBeNull()

      // Clicking non-interactive row content toggles the checkbox.
      fireEvent.click(screen.getByText('JPEG · 1621 × 630'))
      expect(screen.getByText('1 of 4 selected')).toBeTruthy()
      const batchRegion = screen.getByRole('region', { name: 'Batch actions' })
      const selectAll = within(batchRegion).getByLabelText(
        'Select all visible',
      ) as HTMLInputElement
      expect(selectAll.checked).toBe(false)
      expect(selectAll.indeterminate).toBe(true)
      expect(
        (
          within(batchRegion).getByRole('button', {
            name: 'Clean selected (1)',
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(false)

      fireEvent.click(selectAll)
      expect(screen.getByText('4 of 4 selected')).toBeTruthy()
      expect(selectAll.checked).toBe(true)
      expect(selectAll.indeterminate).toBe(false)

      fireEvent.click(selectAll)
      expect(screen.queryByRole('region', { name: 'Batch actions' })).toBeNull()

      fireEvent.click(
        screen.getByRole('checkbox', {
          name: 'Select attachment JPEG · 1621 × 630',
        }),
      )
      fireEvent.click(
        screen.getByRole('checkbox', { name: 'Select attachment PNG' }),
      )
      expect(screen.getByText('2 of 4 selected')).toBeTruthy()
      fireEvent.click(screen.getByRole('button', { name: 'Invert selection' }))
      expect(screen.getByText('2 of 4 selected')).toBeTruthy()
      expect(
        (
          screen.getByRole('checkbox', {
            name: 'Select attachment JPEG · 1621 × 630',
          }) as HTMLInputElement
        ).checked,
      ).toBe(false)
      expect(
        (
          screen.getByRole('checkbox', {
            name: 'Select attachment PNG',
          }) as HTMLInputElement
        ).checked,
      ).toBe(false)
      expect(
        (
          screen.getByRole('checkbox', {
            name: 'Select attachment report.pdf, notes.txt',
          }) as HTMLInputElement
        ).checked,
      ).toBe(true)
      expect(
        (
          screen.getByRole('checkbox', {
            name: 'Select attachment sha256:01234567…',
          }) as HTMLInputElement
        ).checked,
      ).toBe(true)
      const invertedSelectAll = screen.getByLabelText(
        'Select all visible',
      ) as HTMLInputElement
      expect(invertedSelectAll.indeterminate).toBe(true)
      fireEvent.click(invertedSelectAll)
      expect(screen.getByText('4 of 4 selected')).toBeTruthy()
      fireEvent.click(screen.getByRole('button', { name: 'Invert selection' }))
      expect(screen.queryByRole('region', { name: 'Batch actions' })).toBeNull()

      // Select-all within a filtered view toggles only the visible items.
      fireEvent.click(screen.getByRole('button', { name: 'Images' }))
      fireEvent.click(
        screen.getByRole('checkbox', {
          name: 'Select attachment JPEG · 1621 × 630',
        }),
      )
      fireEvent.click(screen.getByLabelText('Select all visible'))
      expect(screen.getByText('2 of 2 selected')).toBeTruthy()
      const filteredSelectAll = screen.getByLabelText(
        'Select all visible',
      ) as HTMLInputElement
      expect(filteredSelectAll.checked).toBe(true)
      expect(filteredSelectAll.indeterminate).toBe(false)

      // Switching filters prunes hidden selected items so BatchBar hides.
      fireEvent.click(screen.getByRole('button', { name: 'Files' }))
      expect(screen.queryByRole('region', { name: 'Batch actions' })).toBeNull()
    })

    it('confirms a single cleanup, shows result details, and rescans the list', async () => {
      let scanCalls = 0
      const cleanBodies: CleanAttachmentsRequest[] = []
      const onTasksActivity = vi.fn()
      installFetch({
        [API_ENDPOINTS.scanAttachments]: () => {
          scanCalls += 1
          const next =
            scanCalls === 1
              ? makeScan()
              : makeScan({
                  unreferenced: [pngItem, fileItem, unnamedFileItem],
                  unreferencedCount: 3,
                  unreferencedBytes: 512 + 2048 + 300,
                })
          return jsonResponse({ ok: true, data: next })
        },
        [API_ENDPOINTS.cleanAttachments]: (_url, init) => {
          cleanBodies.push(
            JSON.parse(String(init?.body ?? '{}')) as CleanAttachmentsRequest,
          )
          return jsonResponse({
            ok: true,
            data: makeCleanResult({
              deletedIds: [IMG_ID],
              deletedFiles: 2,
              freedBytes: 1536,
              skipped: [
                {
                  attachmentId: FILE_ID,
                  reason: 'in_grace_period',
                  message: 'Object is inside the grace period',
                },
              ],
              errors: [
                {
                  attachmentId: IMG2_ID,
                  path: '/data/attachments/objects/a1/object',
                  message: 'EACCES: permission denied',
                },
              ],
            }),
          })
        },
      })
      render(<AttachmentsSection t={enT} onTasksActivity={onTasksActivity} />)
      await screen.findByText('JPEG · 1621 × 630')

      fireEvent.click(
        screen.getByRole('button', {
          name: 'Clean attachment JPEG · 1621 × 630',
        }),
      )
      const dialog = await screen.findByRole('dialog')
      expect(
        within(dialog).getByText('Clean unreferenced attachments?'),
      ).toBeTruthy()
      expect(
        within(dialog).getByText(
          'Permanently delete 1 unreferenced attachment(s) and free 1.5 KB.',
        ),
      ).toBeTruthy()
      expect(within(dialog).getByText('Attachments to clean')).toBeTruthy()
      expect(within(dialog).getByText('Images')).toBeTruthy()
      expect(within(dialog).getByText('Files')).toBeTruthy()
      expect(
        within(dialog).getByText(
          /Deleted attachment objects and filename links/,
        ),
      ).toBeTruthy()
      // L2: plain confirmation copy and no L1 countdown.
      expect(
        within(dialog).getByRole('button', { name: 'Keep attachments' }),
      ).toBeTruthy()
      expect(dialog.querySelector('.dsm-btn--countdown')).toBeNull()
      const confirm = within(dialog).getByRole('button', {
        name: 'Delete 1 attachment(s)',
      }) as HTMLButtonElement
      expect(confirm.disabled).toBe(false)
      expect(confirm.textContent).toBe('Delete 1 attachment(s)')
      fireEvent.click(confirm)

      await waitFor(() => {
        expect(cleanBodies).toHaveLength(1)
      })
      expect(cleanBodies[0]).toEqual({
        attachmentIds: [IMG_ID],
        graceMinutes: 60,
      })
      await waitFor(() => {
        expect(screen.queryByRole('dialog')).toBeNull()
      })
      const banner = (await screen.findByText('Cleanup complete')).closest(
        '.dsm-banner',
      ) as HTMLElement
      expect(banner.className).toContain('dsm-banner--error')
      expect(within(banner).getByText('Cleanup complete')).toBeTruthy()
      expect(
        within(banner).getByText(
          'Deleted 1 attachment(s) (2 file(s)) and freed 1.5 KB.',
        ),
      ).toBeTruthy()
      expect(within(banner).getByText('Skipped attachments')).toBeTruthy()
      expect(within(banner).getByText('In grace period')).toBeTruthy()
      expect(
        within(banner).getByText('Object is inside the grace period'),
      ).toBeTruthy()
      expect(within(banner).getByText('File errors')).toBeTruthy()
      expect(within(banner).getByText('EACCES: permission denied')).toBeTruthy()
      expect(banner.querySelectorAll('.dsm-outcome-list')).toHaveLength(2)
      await waitFor(() => {
        expect(scanCalls).toBeGreaterThanOrEqual(2)
      })
      expect(onTasksActivity).toHaveBeenCalled()
      await waitFor(() => {
        expect(screen.queryByText('JPEG · 1621 × 630')).toBeNull()
      })
    })

    it('keeps an error Banner inside the dialog when cleanup fails', async () => {
      installFetch({
        [API_ENDPOINTS.scanAttachments]: () =>
          jsonResponse({ ok: true, data: makeScan() }),
        [API_ENDPOINTS.cleanAttachments]: () =>
          jsonResponse(
            { ok: false, code: 'internal_error', error: 'disk exploded' },
            500,
          ),
      })
      render(<AttachmentsSection t={enT} />)
      await screen.findByText('JPEG · 1621 × 630')
      fireEvent.click(
        screen.getByRole('button', {
          name: 'Clean attachment JPEG · 1621 × 630',
        }),
      )
      const dialog = await screen.findByRole('dialog')
      fireEvent.click(
        within(dialog).getByRole('button', { name: 'Delete 1 attachment(s)' }),
      )
      const alert = await screen.findByRole('alert')
      expect(alert.className).toContain('dsm-banner--error')
      expect(
        within(alert).getByText(
          'Attachment cleanup failed: The host reported an internal error.',
        ),
      ).toBeTruthy()
      expect(screen.getByRole('dialog')).toBeTruthy()
    })

    it('batch-cleans selected items and closes the dialog with Escape', async () => {
      const cleanBodies: CleanAttachmentsRequest[] = []
      const notify = vi.fn()
      installFetch({
        [API_ENDPOINTS.scanAttachments]: () =>
          jsonResponse({ ok: true, data: makeScan() }),
        [API_ENDPOINTS.cleanAttachments]: (_url, init) => {
          cleanBodies.push(
            JSON.parse(String(init?.body ?? '{}')) as CleanAttachmentsRequest,
          )
          return jsonResponse({
            ok: true,
            data: makeCleanResult({
              deletedIds: [IMG_ID, FILE_ID],
              deletedFiles: 3,
              freedBytes: 3584,
            }),
          })
        },
      })
      render(<AttachmentsSection t={enT} notify={notify} />)
      await screen.findByText('JPEG · 1621 × 630')

      fireEvent.click(
        screen.getByRole('checkbox', {
          name: 'Select attachment JPEG · 1621 × 630',
        }),
      )
      fireEvent.click(
        screen.getByRole('checkbox', {
          name: 'Select attachment report.pdf, notes.txt',
        }),
      )
      expect(screen.getByText('2 of 4 selected')).toBeTruthy()
      const batch = screen.getByRole('button', {
        name: 'Clean selected (2)',
      })
      fireEvent.click(batch)
      let dialog = await screen.findByRole('dialog')
      expect(
        within(dialog).getByText(
          'Permanently delete 2 unreferenced attachment(s) and free 3.5 KB.',
        ),
      ).toBeTruthy()
      fireEvent.keyDown(document, { key: 'Escape' })
      await waitFor(() => {
        expect(screen.queryByRole('dialog')).toBeNull()
      })

      fireEvent.click(
        screen.getByRole('button', { name: 'Clean selected (2)' }),
      )
      dialog = await screen.findByRole('dialog')
      fireEvent.click(
        within(dialog).getByRole('button', { name: 'Delete 2 attachment(s)' }),
      )
      await waitFor(() => {
        expect(cleanBodies).toHaveLength(1)
      })
      expect(cleanBodies[0]).toEqual({
        attachmentIds: [FILE_ID, IMG_ID],
        graceMinutes: 60,
      })
      await waitFor(() => {
        expect(screen.queryByRole('dialog')).toBeNull()
      })
      const banner = await screen.findByRole('status')
      expect(
        within(banner).getByText(
          'Deleted 2 attachment(s) (3 file(s)) and freed 3.5 KB.',
        ),
      ).toBeTruthy()
      expect(notify).toHaveBeenCalledWith(
        enT('attachments.notifyDone', {
          count: 2,
          bytes: formatBytes(3584),
        }),
        true,
      )
    })

    it('rescans with the selected grace period when the selector changes', async () => {
      const scans: URL[] = []
      installFetch({
        [API_ENDPOINTS.scanAttachments]: (url) => {
          scans.push(url)
          return jsonResponse({ ok: true, data: makeScan() })
        },
      })
      render(<AttachmentsSection t={enT} />)
      await screen.findByText('JPEG · 1621 × 630')
      expect(scans).toHaveLength(1)
      expect(scans[0]?.searchParams.get('graceMinutes')).toBe('60')

      const graceGroup = screen.getByRole('group', { name: 'Grace period' })
      expect(
        within(graceGroup)
          .getAllByRole('button')
          .map((chip) => chip.textContent),
      ).toEqual([
        'No grace period',
        '15 minutes',
        '1 hour',
        '24 hours',
        '7 days',
      ])
      expect(
        within(graceGroup)
          .getByRole('button', { name: '1 hour' })
          .getAttribute('aria-pressed'),
      ).toBe('true')

      fireEvent.click(
        within(graceGroup).getByRole('button', { name: 'No grace period' }),
      )
      await waitFor(() => {
        expect(scans).toHaveLength(2)
      })
      expect(scans[1]?.search).toBe('?cached=only&graceMinutes=0')
      expect(
        within(graceGroup)
          .getByRole('button', { name: 'No grace period' })
          .getAttribute('aria-pressed'),
      ).toBe('true')

      fireEvent.click(
        within(graceGroup).getByRole('button', { name: '24 hours' }),
      )
      await waitFor(() => {
        expect(scans).toHaveLength(3)
      })
      expect(scans[2]?.searchParams.get('graceMinutes')).toBe('1440')

      await waitFor(() => {
        const button = screen.getByRole('button', {
          name: 'Rescan attachments',
        }) as HTMLButtonElement
        expect(button.disabled).toBe(false)
      })
      fireEvent.click(
        screen.getByRole('button', { name: 'Rescan attachments' }),
      )
      await waitFor(() => {
        expect(scans).toHaveLength(4)
      })
      expect(scans[3]?.searchParams.get('graceMinutes')).toBe('1440')
    })

    it('opens and closes the image lightbox with the button, Escape, and the backdrop', async () => {
      installFetch({
        [API_ENDPOINTS.scanAttachments]: () =>
          jsonResponse({ ok: true, data: makeScan() }),
      })
      render(<AttachmentsSection t={enT} />)
      await screen.findByText('JPEG · 1621 × 630')

      const thumb = screen.getByRole('button', {
        name: 'Open full preview for JPEG · 1621 × 630',
      })
      thumb.focus()
      fireEvent.click(thumb)
      let dialog = await screen.findByRole('dialog')
      expect(dialog.className).toContain('dsm-modal-dialog--lightbox')
      expect(
        (dialog.closest('.dsm-modal-root') as HTMLElement).style.zIndex,
      ).toBe(String(Z_INDEX.LIGHTBOX))
      expect(within(dialog).getByText('Image preview')).toBeTruthy()
      expect(within(dialog).getByText('Attachment ID')).toBeTruthy()
      expect(within(dialog).getByText(IMG_ID)).toBeTruthy()
      expect(within(dialog).getByText('MIME type')).toBeTruthy()
      expect(within(dialog).getByText('image/jpeg')).toBeTruthy()
      expect(within(dialog).getByText('Dimensions')).toBeTruthy()
      expect(within(dialog).getByText('1621 × 630')).toBeTruthy()
      expect(within(dialog).getByText('Size')).toBeTruthy()
      expect(within(dialog).getByText('1.5 KB')).toBeTruthy()
      expect(within(dialog).getByText('Modified')).toBeTruthy()
      expect(
        within(dialog).getByText(formatTimestamp(imageItem.modifiedAt)),
      ).toBeTruthy()
      const previewImg = dialog.querySelector('img.dsm-lightbox-img')
      expect(previewImg?.getAttribute('src')).toBe(attachmentPreviewUrl(IMG_ID))
      expect(previewImg?.getAttribute('alt')).toBe(
        'Preview of JPEG · 1621 × 630',
      )
      const close = within(dialog).getByRole('button', {
        name: 'Close image preview',
      })
      expect(document.activeElement).toBe(close)
      fireEvent.click(close)
      await waitFor(() => {
        expect(screen.queryByRole('dialog')).toBeNull()
      })
      expect(document.activeElement).toBe(thumb)

      fireEvent.click(thumb)
      dialog = await screen.findByRole('dialog')
      fireEvent.keyDown(document, { key: 'Escape' })
      await waitFor(() => {
        expect(screen.queryByRole('dialog')).toBeNull()
      })

      fireEvent.click(thumb)
      dialog = await screen.findByRole('dialog')
      const mask = document.querySelector('.dsm-modal-mask')
      expect(mask).not.toBeNull()
      expect(document.querySelector('.dsm-lightbox-overlay')).toBeNull()
      fireEvent.click(mask as HTMLElement)
      await waitFor(() => {
        expect(screen.queryByRole('dialog')).toBeNull()
      })
    })

    it('requires acknowledgment of unreadable sessions and warns about running sessions', async () => {
      const cleanBodies: CleanAttachmentsRequest[] = []
      const scan = makeScan({
        runningSessionCount: 2,
        unreadableSessions: [
          {
            sessionId: 'sess-broken-1',
            path: '/sessions/sess-broken-1/session.jsonl',
            message: 'Unexpected token in header',
          },
        ],
      })
      installFetch({
        [API_ENDPOINTS.scanAttachments]: () =>
          jsonResponse({ ok: true, data: scan }),
        [API_ENDPOINTS.cleanAttachments]: (_url, init) => {
          cleanBodies.push(
            JSON.parse(String(init?.body ?? '{}')) as CleanAttachmentsRequest,
          )
          return jsonResponse({ ok: true, data: makeCleanResult() })
        },
      })
      render(<AttachmentsSection t={enT} />)
      await screen.findByText('JPEG · 1621 × 630')

      expect(screen.getByText('2 running session(s) detected')).toBeTruthy()
      expect(
        screen.getByText(/Cleaning will be blocked while sessions are running/),
      ).toBeTruthy()
      expect(screen.getByText('1 session(s) could not be read')).toBeTruthy()
      expect(
        screen.getByText(/Attachments referenced only by these sessions/),
      ).toBeTruthy()
      expect(screen.getByText('Unexpected token in header')).toBeTruthy()
      expect(
        screen.getByText('/sessions/sess-broken-1/session.jsonl'),
      ).toBeTruthy()

      fireEvent.click(
        screen.getByRole('button', {
          name: 'Clean attachment JPEG · 1621 × 630',
        }),
      )
      const dialog = await screen.findByRole('dialog')
      expect(
        within(dialog).getByText('1 session(s) could not be read'),
      ).toBeTruthy()
      expect(
        within(dialog).getByText('Unexpected token in header'),
      ).toBeTruthy()
      const ack = within(dialog).getByRole('checkbox', {
        name: /I understand 1 session\(s\) could not be read/,
      }) as HTMLInputElement
      expect(ack.checked).toBe(false)
      const confirm = within(dialog).getByRole('button', {
        name: 'Delete 1 attachment(s)',
      }) as HTMLButtonElement
      expect(confirm.disabled).toBe(true)
      fireEvent.click(ack)
      expect(confirm.disabled).toBe(false)
      fireEvent.click(confirm)

      await waitFor(() => {
        expect(cleanBodies).toHaveLength(1)
      })
      expect(cleanBodies[0]).toEqual({
        attachmentIds: [IMG_ID],
        graceMinutes: 60,
        allowUnreadableSessions: true,
      })
      await waitFor(() => {
        expect(screen.queryByRole('dialog')).toBeNull()
      })
    })

    it('shows the unsupported banner and hides cleanup actions', async () => {
      installFetch({
        [API_ENDPOINTS.scanAttachments]: () =>
          jsonResponse({
            ok: true,
            data: makeScan({
              supported: false,
              unsupportedReason:
                'Local attachment store is not available on this host',
            }),
          }),
      })
      render(<AttachmentsSection t={enT} />)
      await screen.findByText(
        'Attachment cleanup is not supported on this host.',
      )

      expect(
        screen
          .getByText('Attachment cleanup is not supported on this host.')
          .closest('.dsm-banner')?.className,
      ).toContain('dsm-banner--warn')
      expect(
        screen.getByText(
          'Local attachment store is not available on this host',
        ),
      ).toBeTruthy()
      // The unsupported state does not render the unreferenced list or any cleanup control.
      expect(screen.queryByText('JPEG · 1621 × 630')).toBeNull()
      expect(screen.queryByLabelText('Select all visible')).toBeNull()
      expect(screen.queryByRole('region', { name: 'Batch actions' })).toBeNull()
      expect(
        screen.queryByRole('checkbox', { name: /^Select attachment / }),
      ).toBeNull()
      expect(
        screen.queryByRole('button', { name: /^Clean attachment / }),
      ).toBeNull()
    })

    it('shows the unsupported banner when the scan rejects with unsupported_backend', async () => {
      installFetch({
        [API_ENDPOINTS.scanAttachments]: () =>
          jsonResponse(
            {
              ok: false,
              code: 'unsupported_backend',
              error: 'SQLite backend is not supported',
            },
            400,
          ),
      })
      render(<AttachmentsSection t={enT} />)
      await screen.findByText(
        'Attachment cleanup is not supported on this host.',
      )
      expect(
        screen.getByText(
          'This storage backend is not supported for this operation.',
        ),
      ).toBeTruthy()
      expect(
        screen.queryByText(/Failed to load unreferenced attachments/),
      ).toBeNull()
      expect(screen.queryByText('JPEG · 1621 × 630')).toBeNull()
      expect(screen.queryByLabelText('Select all visible')).toBeNull()
    })

    it('renders a cached scan immediately without starting a background scan', async () => {
      const { calls } = installFetch({
        [API_ENDPOINTS.scanAttachments]: (url) => {
          expect(url.searchParams.get('cached')).toBe('only')
          return jsonResponse({
            ok: true,
            data: makeScan({ fromCache: true }),
          })
        },
        [API_ENDPOINTS.startAttachmentsScan]: () => {
          throw new Error('startAttachmentsScan should not be called')
        },
      })
      render(<AttachmentsSection t={enT} />)
      await screen.findByText('JPEG · 1621 × 630')
      expect(screen.getByText(/^Last scanned /)).toBeTruthy()
      expect(
        calls.some(
          (call) => call.url.pathname === API_ENDPOINTS.startAttachmentsScan,
        ),
      ).toBe(false)
    })

    it('starts a background scan on a cache miss and renders the cached result after refresh', async () => {
      const onTasksActivity = vi.fn()
      let scanStarted = false
      const startBodies: unknown[] = []
      installFetch({
        [API_ENDPOINTS.scanAttachments]: (url) => {
          if (url.searchParams.get('cached') === 'only') {
            return jsonResponse({
              ok: true,
              data: scanStarted ? makeScan({ fromCache: true }) : null,
            })
          }
          return jsonResponse({ ok: true, data: makeScan() })
        },
        [API_ENDPOINTS.startAttachmentsScan]: (_url, init) => {
          scanStarted = true
          startBodies.push(JSON.parse(String(init?.body ?? '{}')))
          return jsonResponse({
            ok: true,
            data: { task: makePluginTask(), reused: false },
          })
        },
      })
      const { rerender } = render(
        <AttachmentsSection t={enT} onTasksActivity={onTasksActivity} />,
      )
      await screen.findByText('Scanning attachments in the background…')
      expect(startBodies).toEqual([{ graceMinutes: 60 }])
      expect(onTasksActivity).toHaveBeenCalledTimes(1)
      expect(screen.queryByText('JPEG · 1621 × 630')).toBeNull()

      rerender(
        <AttachmentsSection
          t={enT}
          refreshToken={1}
          onTasksActivity={onTasksActivity}
        />,
      )
      await screen.findByText('JPEG · 1621 × 630')
      expect(screen.getByText(/^Last scanned /)).toBeTruthy()
      expect(startBodies).toHaveLength(1)
    })

    it('forces a background rescan from the refresh button', async () => {
      const onTasksActivity = vi.fn()
      const startBodies: unknown[] = []
      installFetch({
        [API_ENDPOINTS.scanAttachments]: () =>
          jsonResponse({ ok: true, data: makeScan() }),
        [API_ENDPOINTS.startAttachmentsScan]: (_url, init) => {
          startBodies.push(JSON.parse(String(init?.body ?? '{}')))
          return jsonResponse({
            ok: true,
            data: { task: makePluginTask(), reused: false },
          })
        },
      })
      render(<AttachmentsSection t={enT} onTasksActivity={onTasksActivity} />)
      await screen.findByText('JPEG · 1621 × 630')
      fireEvent.click(
        screen.getByRole('button', { name: 'Rescan attachments' }),
      )
      await waitFor(() => {
        expect(startBodies).toHaveLength(1)
      })
      expect(startBodies[0]).toEqual({ graceMinutes: 60, force: true })
      expect(onTasksActivity).toHaveBeenCalledTimes(1)
      await screen.findByText('Scanning attachments in the background…')
    })
  })

  describe('SessionManagerPage attachments tab', () => {
    it('does not scan attachments until the tab is selected and refreshes with the page', async () => {
      let attachmentScanCalls = 0
      const { calls } = installFetch({
        [API_ENDPOINTS.getStatus]: () =>
          jsonResponse({ ok: true, data: baseStatus }),
        [API_ENDPOINTS.scanUpgrade]: () =>
          jsonResponse({ ok: true, data: emptyUpgradeScan }),
        [API_ENDPOINTS.scanOldGenerations]: () =>
          jsonResponse({ ok: true, data: emptyOldGenScan }),
        [API_ENDPOINTS.scanAttachments]: (_url) => {
          attachmentScanCalls += 1
          return jsonResponse({ ok: true, data: makeScan() })
        },
      })
      render(<SessionManagerPage {...pageTestProps()} t={enT} />)
      await screen.findByText('Format upgrade')
      await waitFor(() => {
        expect(
          calls.some((call) => call.url.pathname === API_ENDPOINTS.scanUpgrade),
        ).toBe(true)
      })
      expect(
        calls.some(
          (call) => call.url.pathname === API_ENDPOINTS.scanOldGenerations,
        ),
      ).toBe(false)
      expect(attachmentScanCalls).toBe(0)
      expect(
        calls.some(
          (call) => call.url.pathname === API_ENDPOINTS.scanAttachments,
        ),
      ).toBe(false)

      const tabs = screen.getAllByRole('tab')
      expect(tabs).toHaveLength(5)
      expect(tabs.map((tab) => tab.getAttribute('aria-selected'))).toEqual([
        'true',
        'false',
        'false',
        'false',
        'false',
      ])
      expect(tabs[0]?.textContent).toBe('Format Upgrade')
      expect(tabs[1]?.textContent).toBe('Legacy Cleanup')
      expect(tabs[2]?.textContent).toBe('Archive Cleanup')
      expect(tabs[3]?.textContent).toBe('Attachment Cleanup')
      expect(tabs[3]?.textContent).not.toContain('Coming soon')
      expect(tabs[4]?.textContent).toContain('Search & Index')
      expect(tabs[4]?.textContent).not.toContain('Coming soon')

      fireEvent.click(tabs[3] as HTMLElement)
      await screen.findByText('Unreferenced Attachments')
      await screen.findByText('JPEG · 1621 × 630')
      expect(attachmentScanCalls).toBe(1)
      const firstScan = calls.find(
        (call) => call.url.pathname === API_ENDPOINTS.scanAttachments,
      )
      expect(firstScan?.url.searchParams.get('graceMinutes')).toBe('60')

      fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
      await waitFor(() => {
        expect(attachmentScanCalls).toBeGreaterThanOrEqual(2)
      })
    })

    it('starts a background scan on a cache miss and refreshes when the task converges', async () => {
      let scanStarted = false
      let activeSeen = false
      let cachedAvailable = false
      const startBodies: unknown[] = []
      const scanTask = makePluginTask()
      installFetch({
        [API_ENDPOINTS.getStatus]: () =>
          jsonResponse({ ok: true, data: baseStatus }),
        [API_ENDPOINTS.scanUpgrade]: () =>
          jsonResponse({ ok: true, data: emptyUpgradeScan }),
        [API_ENDPOINTS.scanOldGenerations]: () =>
          jsonResponse({ ok: true, data: emptyOldGenScan }),
        [API_ENDPOINTS.scanAttachments]: (url) => {
          if (url.searchParams.get('cached') === 'only') {
            return jsonResponse({
              ok: true,
              data: cachedAvailable ? makeScan({ fromCache: true }) : null,
            })
          }
          return jsonResponse({ ok: true, data: makeScan() })
        },
        [API_ENDPOINTS.startAttachmentsScan]: (_url, init) => {
          scanStarted = true
          startBodies.push(JSON.parse(String(init?.body ?? '{}')))
          return jsonResponse({
            ok: true,
            data: { task: scanTask, reused: false },
          })
        },
        [API_ENDPOINTS.getTasks]: () => {
          if (!scanStarted) {
            return jsonResponse({ ok: true, data: makeTasksStatus() })
          }
          if (!activeSeen) {
            activeSeen = true
            return jsonResponse({
              ok: true,
              data: makeTasksStatus({ activeTasks: [scanTask] }),
            })
          }
          cachedAvailable = true
          return jsonResponse({ ok: true, data: makeTasksStatus() })
        },
      })
      render(<SessionManagerPage {...pageTestProps()} t={enT} />)
      await screen.findByText('Format upgrade')
      fireEvent.click(screen.getByRole('tab', { name: 'Attachment Cleanup' }))
      await screen.findByText('Scanning attachments in the background…')
      expect(startBodies).toEqual([{ graceMinutes: 60 }])
      await screen.findByText('JPEG · 1621 × 630', {}, { timeout: 3000 })
      expect(cachedAvailable).toBe(true)
      expect(screen.getByText(/^Last scanned /)).toBeTruthy()
    })
  })
})
