import type { EventProps } from '../../shared/telemetry/telemetry-event-classification'
import type { RuntimeHostStatusSnapshot as Snap } from '../../shared/remote-runtime/host-status/runtime-host-status'
import type { OrcadManagedDeployResult } from '../../shared/remote-runtime/orcad-lifecycle/orcad-managed-runtime'
import {
  classifyManagedUpdateDeferral,
  REMOTE_OUTCOME_COUNTER_KEYS,
  REMOTE_OUTCOME_MAX_DAILY_COUNT as MAX_COUNT,
  type RemoteOutcomeCounterKey as Key,
  type RemoteOutcomeHostCounterKey as HostKey
} from '../../shared/telemetry/schemas/telemetry-remote-outcomes-event-schemas'
import type { Store } from '../persistence/loading-store/store'
import { consumeBurstToken } from './burst-cap'
import { isBeforeSharingResumed, resolveConsent } from './consent'

type StoreLike = Pick<Store, 'getSettings' | 'updateSettings'>
type Telemetry = NonNullable<ReturnType<Store['getSettings']>['telemetry']>
type Emit = (name: 'remote_outcomes_daily', row: EventProps<'remote_outcomes_daily'>) => boolean
const KEY_SET: ReadonlySet<string> = new Set(REMOTE_OUTCOME_COUNTER_KEYS)
const BLOCKED: Record<string, HostKey> = {
  'access-revoked': 'host_access_revoked',
  'server-replaced': 'host_server_replaced',
  incompatible: 'host_incompatible'
}
const utcDay = (now: number) => Math.floor(now / 86_400_000)
let bound: { store: Store; getId: () => string | null; emit: Emit } | null = null
export const bindRemoteOutcomeSession = (store: Store, getId: () => string | null, emit: Emit) =>
  void (bound = { store, getId, emit })
export const isRemoteOutcomeCohortInstall = (id: string | null | undefined) =>
  typeof id === 'string' && id.startsWith('0')
export const shouldDropRemoteOutcome = (name: string, id: string | null | undefined) =>
  name === 'remote_outcome_observed' && !isRemoteOutcomeCohortInstall(id)
const isKey = (k: unknown): k is Key => typeof k === 'string' && KEY_SET.has(k)

function sanitizeCounts(raw: unknown): Partial<Record<Key, number>> {
  const clean: Partial<Record<Key, number>> = {}
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw)) {
      if (isKey(k) && typeof v === 'number' && Number.isSafeInteger(v) && v > 0 && v <= MAX_COUNT) {
        clean[k] = v
      }
    }
  }
  return clean
}

function save(store: StoreLike, t: Telemetry, rollup: Telemetry['remoteOutcomeRollup']) {
  try {
    store.updateSettings({ telemetry: { ...t, remoteOutcomeRollup: rollup } })
    return true
  } catch (err) {
    console.warn('[telemetry] failed to save remote outcome counts', err)
    return false
  }
}

export function flushRemoteOutcomes(now: number, store: StoreLike | null, emit: Emit) {
  const t = store?.getSettings().telemetry
  const saved = t?.remoteOutcomeRollup
  const today = utcDay(now)
  if (!store || !t || !saved || saved.day === today) {
    return true
  }
  const sampled = isRemoteOutcomeCohortInstall(t.installId)
  const counts = sampled ? sanitizeCounts(saved.counts) : {}
  const hasCounts = Object.keys(counts).length > 0
  if (!save(store, t, sampled ? { day: today, counts: {} } : undefined)) {
    return !hasCounts
  }
  const day = new Date(saved.day * 86_400_000).toISOString().slice(0, 10)
  void (
    hasCounts &&
    !isBeforeSharingResumed(t, day) &&
    emit('remote_outcomes_daily', { usage_day: day, ...counts })
  )
  return true
}

export function rollUpRemoteOutcome(input: unknown, now: number, store: StoreLike, emit: Emit) {
  const key = typeof input === 'object' && input !== null && 'key' in input ? input.key : input
  const id = store.getSettings().telemetry?.installId
  if (!isKey(key) || !isRemoteOutcomeCohortInstall(id) || !flushRemoteOutcomes(now, store, emit)) {
    return false
  }
  const t = store.getSettings().telemetry
  const today = utcDay(now)
  const saved = t?.remoteOutcomeRollup
  const counts = saved?.day === today ? sanitizeCounts(saved.counts) : {}
  const next = (counts[key] ?? 0) + 1
  if (!t || next > MAX_COUNT) {
    return false
  }
  return save(store, t, { day: today, counts: { ...counts, [key]: next } })
}

export function recordRemoteOutcome(key: Key): boolean {
  const b = bound
  const ok = b && isKey(key) && isRemoteOutcomeCohortInstall(b.getId())
  if (!ok || !consumeBurstToken('remote_outcome_observed')) {
    return false
  }
  const enabled = resolveConsent(b.store.getSettings()).effective === 'enabled'
  return enabled && rollUpRemoteOutcome(key, Date.now(), b.store, b.emit)
}

export function observeManagedUpdatePromise<T extends OrcadManagedDeployResult>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  emit: (p: EventProps<'remote_server_update_result'>) => void
): Promise<T> {
  return promise.then(
    (r) => {
      const def = r.outcome === 'deferred'
      const result = def ? 'deferred' : r.outcome === 'already-current' ? 'current' : 'ok'
      const reason = def ? classifyManagedUpdateDeferral(r.code) : 'none'
      try {
        emit({ source: 'ssh_managed', result, reason })
      } catch {}
      return r
    },
    (e: unknown) => {
      if (!signal?.aborted && !(e instanceof Error && e.name === 'AbortError')) {
        try {
          emit({ source: 'ssh_managed', result: 'failed', reason: 'managed_update_failed' })
        } catch {}
      }
      throw e
    }
  )
}

export function createHostRecoveryTracker(record: (key: HostKey) => void = recordRemoteOutcome) {
  let ready = false,
    latched = false,
    lastT: Snap['transport'] = 'unknown',
    pending: { at: number; dropped: boolean } | null = null
  const settle = (key: HostKey | undefined, ok: boolean, nextReady: boolean) =>
    void ((pending = null), (latched = !ok), (ready = nextReady), key && record(key))
  return (s: Snap) => {
    const lost = lastT === 'ready' && s.transport !== 'ready'
    lastT = s.transport
    if (s.retired) {
      return settle(undefined, true, false)
    }
    if (!pending) {
      if (lost && ready && !latched) {
        pending = { at: s.checkedAt, dropped: s.verification !== 'verified' }
      } else if (s.verification === 'verified' && s.transport === 'ready') {
        settle(undefined, true, true)
      } else if (s.verification === 'blocked') {
        ready = false
      }
      return
    }
    const v = s.verification
    if (v === 'blocked') {
      settle(s.blockedReason ? BLOCKED[s.blockedReason] : undefined, false, false)
    } else if (v === 'verified' && (s.checkedAt > pending.at || pending.dropped)) {
      settle('host_ok', true, s.transport === 'ready')
    } else if (v === 'unavailable' && s.checkedAt > pending.at) {
      const key = s.transport === 'ready' ? 'host_status_unavailable' : 'host_transport_down'
      settle(key, false, false)
    } else {
      pending.dropped = true
    }
  }
}
