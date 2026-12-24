import { errorMessage } from '../../../../shared/errors/error-message'
import { RemoteServerUpdaterStatusError } from '../../../../shared/remote-runtime/host-updates/remote-server-updater-polling'
import type {
  RemoteServerUpdateEntry as Entry,
  RemoteServerUpdatePhase as Phase,
  RemoteServerUpdateTransport as Transport
} from '../../../../shared/remote-runtime/host-updates/remote-server-update-entry'
import {
  classifyManagedUpdateDeferral,
  type RemoteOutcomeRendererCounterKey as CounterKey,
  type RemoteServerUpdateReason as Reason,
  type RemoteServerUpdateSource as Source,
  type RemoteUploadFailureCategory as UploadFailure
} from '../../../../shared/telemetry/schemas/telemetry-remote-outcomes-event-schemas'
import { RuntimeRpcCallError } from '@/runtime/rpc/calls/runtime-rpc-result'
import { track } from './telemetry'

const SENTINELS: Record<string, Reason> = {
  remote_update_runtime_changed: 'runtime_changed',
  remote_update_version_mismatch: 'version_mismatch',
  remote_update_updater_timeout: 'updater_timeout',
  remote_update_download_incomplete: 'download_incomplete',
  remote_update_reconnect_timeout: 'reconnect_timeout'
}
const STAGE_REASON: Partial<Record<Phase, Reason>> = {
  'checking-update': 'check_failed',
  downloading: 'download_failed',
  downloaded: 'install_failed',
  restarting: 'install_failed'
}
const observe = (key: CounterKey) => track('remote_outcome_observed', { key })
const updateSource = (e: Entry): Source =>
  e.managedOverSsh
    ? 'ssh_managed'
    : e.support?.installMode === 'supervised-headless-serve'
      ? 'supervised_orcad'
      : e.support?.installMode === 'interactive'
        ? 'interactive'
        : 'unknown'

export function classifyRemoteServerUpdateErrorReason(e: unknown, p: Phase, mgd: boolean): Reason {
  if (e instanceof RemoteServerUpdaterStatusError && e.status.failurePhase) {
    return e.status.failurePhase === 'download' ? 'download_failed' : 'install_failed'
  }
  const msg = e instanceof Error ? e.message : ''
  const hit =
    SENTINELS[msg] ??
    (msg.startsWith('remote_update_') || msg === 'method_not_found' ? 'status_unavailable' : null)
  if (hit) {
    return hit
  }
  return mgd
    ? p === 'restarting'
      ? 'managed_update_failed'
      : 'managed_check_failed'
    : (STAGE_REASON[p] ?? 'other')
}

export function createRemoteServerUpdateObserver(entry: Entry, base: Transport) {
  const source = updateSource(entry)
  const mgd = Boolean(entry.managedOverSsh)
  let phase: Phase = entry.phase
  let errReason: Reason | null = null
  let mgdReason: Reason | null = null
  let mgdCalled = false
  const emit = (result: 'ok' | 'failed' | 'deferred' | 'current', reason: Reason) =>
    track('remote_server_update_result', { source, result, reason })
  const transport: Transport = {
    ...base,
    describeError: (e) => (
      (errReason = classifyRemoteServerUpdateErrorReason(e, phase, mgd)),
      base.describeError?.(e) ?? errorMessage(e)
    ),
    ...(base.describeManagedOutcome && {
      describeManagedOutcome: (r, held) => (
        (mgdReason = classifyManagedUpdateDeferral(r.code)),
        base.describeManagedOutcome!(r, held)
      )
    }),
    ...(base.updateManaged && {
      updateManaged: (id, past) => ((mgdCalled = true), base.updateManaged!(id, past))
    })
  }
  const onSettled = (s: Entry, owned: boolean) => {
    if (mgdCalled || !owned) {
      return
    }
    if (s.phase === 'updated' || s.phase === 'current') {
      emit(s.phase === 'updated' ? 'ok' : 'current', 'none')
    } else if (s.phase === 'available' && mgdReason) {
      emit('deferred', mgdReason)
    } else if (s.phase === 'failed') {
      emit(
        'failed',
        errReason ?? mgdReason ?? classifyRemoteServerUpdateErrorReason(null, phase, mgd)
      )
    }
  }
  return {
    transport,
    noteProgress: (p: Entry) => void (p.phase in STAGE_REASON && (phase = p.phase)),
    watch: (run: Promise<Entry>, owned: () => boolean) =>
      run.then(
        (s) => (onSettled(s, owned()), s),
        (e: unknown) => {
          if (!mgdCalled && owned()) {
            emit('failed', classifyRemoteServerUpdateErrorReason(e, phase, mgd))
          }
          throw e
        }
      )
  }
}

export function createRemoteBrowserRecoveryTracker(record: (key: CounterKey) => void = observe) {
  let liveId: string | null = null
  let recId: string | null = null
  const settle = (key: CounterKey) => void (recId !== null && ((recId = null), record(key)))
  return {
    reset: () => void (liveId = recId = null),
    onReady: (id: string) => {
      liveId = id
      void (recId !== null && settle(id === recId ? 'browser_ok' : 'browser_page_changed'))
    },
    onDrop: () => void ((recId ??= liveId), (liveId = null)),
    onPageMissing: () => settle('browser_page_missing'),
    onStopped: (e: unknown) => {
      const c =
        e instanceof RuntimeRpcCallError
          ? e.code
          : e && typeof e === 'object' && 'code' in e
            ? e.code
            : undefined
      const u = c === 'remote_browser_stream_unsupported' || c === 'capability_unsupported'
      settle(
        c === 'forbidden' ? 'browser_refused' : u ? 'browser_unsupported' : 'browser_unavailable'
      )
    },
    onBudgetExhausted: () => settle('browser_retry_exhausted')
  }
}

const REFUSALS: Record<string, UploadFailure> = {
  'old-host': 'old_host',
  'over-limit': 'over_limit',
  missing: 'missing',
  'permission-denied': 'permission_denied'
}
export const remoteUploadRefusalCategory = (k: string | undefined): UploadFailure =>
  (k ? REFUSALS[k] : undefined) ?? 'skipped'
export const recordRemoteUploadOutcome = (retry: boolean, o: 'ok' | 'held' | UploadFailure) => {
  if (o === 'ok' || o === 'held') {
    observe(retry ? `upload_retry_${o}` : `upload_${o}`)
    return
  }
  observe(retry ? `upload_retry_${o}` : `upload_initial_${o}`)
}

const stagedRetryById = new Map<string, boolean>()
export const stagedUploadTelemetry = {
  begin: (id: string, prev?: string) => (
    stagedRetryById.set(id, prev === 'failed'),
    prev === 'failed'
  ),
  end: (id: string) => void stagedRetryById.delete(id),
  ok: (cur: boolean, retry: boolean) => void (cur && recordRemoteUploadOutcome(retry, 'ok')),
  failed: (
    cur: boolean,
    retry: boolean,
    next:
      | { status: string; unreachable?: true; retryable?: false; refusalKind?: string }
      | undefined,
    fb: 'prepare_failed' | 'transfer_failed'
  ) => {
    if (cur && next?.status === 'failed') {
      const cat = next.unreachable
        ? 'held'
        : next.retryable === false
          ? remoteUploadRefusalCategory(next.refusalKind)
          : fb
      recordRemoteUploadOutcome(retry, cat)
    }
  },
  stalled: (active: boolean, prev?: { status: string; requestId?: string }) => {
    if (active) {
      const retry =
        prev?.status === 'uploading' && prev.requestId
          ? (stagedRetryById.get(prev.requestId) ?? false)
          : prev?.status === 'failed'
      recordRemoteUploadOutcome(retry, 'stalled')
    }
  }
}
