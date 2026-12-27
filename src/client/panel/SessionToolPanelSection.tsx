import { useCallback, useEffect, useId, useRef, useState } from 'react'
import type {
  CrossWorkspaceMode,
  GetSessionToolPolicyResult,
} from '../../types.ts'
import type {
  PropsLocale,
  PropsRuntime,
} from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-session-panel/client'
import { getSessionToolPolicy, updateSessionToolPolicy } from '../api.ts'
import { errorMessage } from '../errors.ts'
import { toTranslator } from '../locale/index.ts'
import { Banner } from '../ui/Banner.tsx'

const CROSS_MODES: readonly CrossWorkspaceMode[] = [
  'inherit',
  'enabled',
  'disabled',
]

export type SessionToolPanelSectionProps = Pick<
  PropsRuntime<'conversation.session.panel.section'>,
  'sessionId'
> &
  PropsLocale<'sessionManager'>

/**
 * Standalone session-panel section for the per-session cross-workspace search
 * override. Returns `null` while loading, on failure, and whenever the host
 * reports `externalHostLinked: true` so an external plugin owns the only
 * entry (the host panel hides a section whose body renders nothing).
 */
export function SessionToolPanelSection({
  sessionId,
  t,
}: SessionToolPanelSectionProps) {
  const translate = toTranslator(t)
  const selectId = useId()
  const mountedRef = useRef(true)
  const requestSeqRef = useRef(0)
  const savingRef = useRef(false)
  const [policy, setPolicy] = useState<GetSessionToolPolicyResult | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<unknown>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    const seq = requestSeqRef.current + 1
    requestSeqRef.current = seq
    setPolicy(null)
    setSaveError(null)
    if (sessionId === '') return
    void (async () => {
      try {
        const next = await getSessionToolPolicy(sessionId)
        if (!mountedRef.current || seq !== requestSeqRef.current) return
        setPolicy(next)
      } catch {
        // Fail closed: the section renders nothing when the policy cannot be
        // loaded, leaving the host panel without a broken control.
        if (!mountedRef.current || seq !== requestSeqRef.current) return
        setPolicy(null)
      }
    })()
  }, [sessionId])

  const saveMode = useCallback(
    async (mode: CrossWorkspaceMode): Promise<void> => {
      if (savingRef.current) return
      savingRef.current = true
      setSaving(true)
      setSaveError(null)
      try {
        const next = await updateSessionToolPolicy({
          sessionId,
          crossWorkspaceMode: mode,
        })
        if (!mountedRef.current) return
        setPolicy(next)
      } catch (error) {
        if (!mountedRef.current) return
        setSaveError(error)
      } finally {
        savingRef.current = false
        if (mountedRef.current) setSaving(false)
      }
    },
    [sessionId],
  )

  if (
    policy === null ||
    policy.sessionId !== sessionId ||
    policy.externalHostLinked
  ) {
    return null
  }

  const { effective } = policy
  const onlyCurrentSession =
    !effective.baseToolsVisible && effective.currentSessionOnlyMode
  let summaryKey = 'search.sessionPanel.effective.baseOnly'
  if (onlyCurrentSession) {
    summaryKey = 'search.sessionPanel.effective.currentSessionOnly'
  } else if (!effective.baseToolsVisible) {
    summaryKey = 'search.sessionPanel.effective.hidden'
  } else if (effective.crossWorkspaceToolVisible) {
    summaryKey = 'search.sessionPanel.effective.crossEnabled'
  }

  return (
    <div
      className="dsm-session-tool"
      role="group"
      aria-label={translate('search.sessionPanel.title')}
    >
      <div className="dsm-session-tool-row">
        <label className="dsm-session-tool-label" htmlFor={selectId}>
          {translate('search.sessionPanel.crossMode.label')}
        </label>
        <select
          id={selectId}
          className="dsm-select dsm-session-tool-select"
          value={policy.session.crossWorkspaceMode}
          disabled={saving || onlyCurrentSession}
          title={
            onlyCurrentSession
              ? translate('search.sessionPanel.crossMode.unavailable')
              : undefined
          }
          onChange={(event) => {
            void saveMode(event.target.value as CrossWorkspaceMode)
          }}
        >
          {CROSS_MODES.map((mode) => (
            <option key={mode} value={mode}>
              {translate(`search.sessionPanel.crossMode.${mode}`)}
            </option>
          ))}
        </select>
      </div>
      <p className="dsm-session-tool-summary">{translate(summaryKey)}</p>
      {!effective.workspaceSearchIndexed && effective.baseToolsVisible ? (
        <p className="dsm-session-tool-summary">
          {translate('search.sessionPanel.effective.notIndexed')}
        </p>
      ) : null}
      {saveError !== null ? (
        <Banner
          variant="error"
          title={translate('search.sessionPanel.saveError', {
            message: errorMessage(saveError, translate),
          })}
        />
      ) : null}
    </div>
  )
}
