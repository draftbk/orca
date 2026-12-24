import { z } from 'zod'
import { lazyZodSchema } from '../../schema/lazy-zod-schema'
import {
  isOrcadUncountedTerminalsDeferral,
  isOrcadUpdateChatsDeferral,
  ORCAD_UPDATE_TERMINALS_RUNNING_CODE
} from '../../remote-runtime/orcad-lifecycle/orcad-managed-runtime'

const UPDATE_REASONS = [
  'none',
  'live_terminals',
  'chat_handoff',
  'managed_deferred',
  'runtime_changed',
  'version_mismatch',
  'status_unavailable',
  'check_failed',
  'updater_timeout',
  'download_failed',
  'download_incomplete',
  'install_failed',
  'reconnect_timeout',
  'managed_check_failed',
  'managed_update_failed',
  'other'
] as const
const UPLOAD_FAILS = [
  'old_host',
  'over_limit',
  'missing',
  'permission_denied',
  'skipped',
  'prepare_failed',
  'transfer_failed',
  'stalled'
] as const
const HOST_KEYS = [
  'host_ok',
  'host_transport_down',
  'host_status_unavailable',
  'host_access_revoked',
  'host_server_replaced',
  'host_incompatible'
] as const
const RENDERER_BASE = [
  'browser_ok',
  'browser_page_changed',
  'browser_page_missing',
  'browser_refused',
  'browser_unsupported',
  'browser_unavailable',
  'browser_retry_exhausted',
  'upload_ok',
  'upload_retry_ok',
  'upload_held',
  'upload_retry_held'
] as const

export type RemoteServerUpdateSource =
  | 'ssh_managed'
  | 'supervised_orcad'
  | 'interactive'
  | 'unknown'
export type RemoteServerUpdateReason = (typeof UPDATE_REASONS)[number]
export type RemoteUploadFailureCategory = (typeof UPLOAD_FAILS)[number]
export type RemoteOutcomeHostCounterKey = (typeof HOST_KEYS)[number]
export type RemoteOutcomeRendererCounterKey =
  | (typeof RENDERER_BASE)[number]
  | `upload_initial_${RemoteUploadFailureCategory}`
  | `upload_retry_${RemoteUploadFailureCategory}`
export type RemoteOutcomeCounterKey = RemoteOutcomeHostCounterKey | RemoteOutcomeRendererCounterKey

const [FIRST_RENDERER_KEY, ...REST_RENDERER_BASE] = RENDERER_BASE
const RENDERER_KEYS: [RemoteOutcomeRendererCounterKey, ...RemoteOutcomeRendererCounterKey[]] = [
  FIRST_RENDERER_KEY,
  ...REST_RENDERER_BASE,
  ...UPLOAD_FAILS.map((k): RemoteOutcomeRendererCounterKey => `upload_initial_${k}`),
  ...UPLOAD_FAILS.map((k): RemoteOutcomeRendererCounterKey => `upload_retry_${k}`)
]
export const REMOTE_OUTCOME_COUNTER_KEYS: readonly RemoteOutcomeCounterKey[] = [
  ...HOST_KEYS,
  ...RENDERER_KEYS
]
export const REMOTE_OUTCOME_MAX_DAILY_COUNT = 1_000_000
export const classifyManagedUpdateDeferral = (code: string): RemoteServerUpdateReason =>
  isOrcadUpdateChatsDeferral(code)
    ? 'chat_handoff'
    : code === ORCAD_UPDATE_TERMINALS_RUNNING_CODE || isOrcadUncountedTerminalsDeferral(code)
      ? 'live_terminals'
      : 'managed_deferred'

const optCount = () => z.number().int().positive().max(REMOTE_OUTCOME_MAX_DAILY_COUNT).optional()
type CounterShape = Record<RemoteOutcomeCounterKey, ReturnType<typeof optCount>>
export const remoteOutcomesEventSchemas = {
  remote_server_update_result: lazyZodSchema(() =>
    z
      .object({
        source: z.enum(['ssh_managed', 'supervised_orcad', 'interactive', 'unknown']),
        result: z.enum(['ok', 'failed', 'deferred', 'current']),
        reason: z.enum(UPDATE_REASONS)
      })
      .strict()
  ),
  remote_outcome_observed: lazyZodSchema(() => z.object({ key: z.enum(RENDERER_KEYS) }).strict()),
  remote_outcomes_daily: lazyZodSchema(() => {
    const entries = REMOTE_OUTCOME_COUNTER_KEYS.map((k) => [k, optCount()])
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: REMOTE_OUTCOME_COUNTER_KEYS exhaustively maps every RemoteOutcomeCounterKey to optCount().
    const c = Object.fromEntries(entries) as CounterShape
    return z.object({ usage_day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), ...c }).strict()
  })
} as const
