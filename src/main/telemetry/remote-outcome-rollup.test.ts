import { describe, expect, it } from 'vitest'
import { getDefaultSettings } from '../../shared/orca-profiles/constants'
import type { GlobalSettings } from '../../shared/settings/global-settings-types'
import type { RuntimeHostStatusSnapshot } from '../../shared/remote-runtime/host-status/runtime-host-status'
import type { Store } from '../persistence/loading-store/store'
import {
  createHostRecoveryTracker,
  flushRemoteOutcomes,
  isRemoteOutcomeCohortInstall,
  observeManagedUpdatePromise,
  rollUpRemoteOutcome
} from './remote-outcome-rollup'

const DAY = 86_400_000

function fakeStore(installId = '0abc-install', failSave = false) {
  let settings: GlobalSettings = {
    ...getDefaultSettings('/home'),
    telemetry: { optedIn: true, installId, existedBeforeTelemetryRelease: false }
  }
  const store: Pick<Store, 'getSettings' | 'updateSettings'> = {
    getSettings: () => settings,
    updateSettings: (patch) => {
      if (failSave) {
        throw new Error('disk full')
      }
      settings = { ...settings, ...patch }
      return settings
    }
  }
  return { store, setFailSave: (v: boolean) => (failSave = v) }
}

const snap = (patch: Partial<RuntimeHostStatusSnapshot>): RuntimeHostStatusSnapshot => ({
  environmentId: 'env-1',
  pairingRevision: 1,
  sequence: 1,
  checkedAt: 100,
  status: null,
  verification: 'verified',
  transport: 'ready',
  ...patch
})

describe('remote-outcome-rollup', () => {
  it('enforces 1/16 hex-0 cohort gate, sparse counters, UTC rollover, sharingResumedDay, and clear-before-send', () => {
    expect(isRemoteOutcomeCohortInstall('0f12')).toBe(true)
    expect(isRemoteOutcomeCohortInstall('1f12')).toBe(false)

    const unsampled = fakeStore('a123')
    const sent: unknown[] = []
    const emit = (_n: string, row: unknown) => sent.push(row) > 0
    const day = 20_000 * DAY

    expect(rollUpRemoteOutcome('host_ok', day + 1, unsampled.store, emit)).toBe(false)
    expect(unsampled.store.getSettings().telemetry?.remoteOutcomeRollup).toBeUndefined()

    const { store, setFailSave } = fakeStore('0123')
    expect(rollUpRemoteOutcome('invalid_key', day + 1, store, emit)).toBe(false)
    expect(rollUpRemoteOutcome('host_ok', day + 1, store, emit)).toBe(true)
    expect(rollUpRemoteOutcome({ key: 'browser_ok' }, day + 2, store, emit)).toBe(true)
    expect(rollUpRemoteOutcome('host_ok', day + 3, store, emit)).toBe(true)
    flushRemoteOutcomes(day + 4, store, emit)
    expect(sent).toEqual([])

    // Inject invalid persisted counts/keys to confirm sanitization on rollover.
    const t = store.getSettings().telemetry!
    store.updateSettings({
      telemetry: {
        ...t,
        remoteOutcomeRollup: {
          day: 20_000,
          counts: Object.assign(
            { ...t.remoteOutcomeRollup?.counts, upload_ok: -1, upload_held: 1.5 },
            { bogus: 5 }
          )
        }
      }
    })

    // Clear failure must skip sending to avoid duplicate rows.
    setFailSave(true)
    expect(flushRemoteOutcomes(day + DAY, store, emit)).toBe(false)
    expect(sent).toEqual([])

    setFailSave(false)
    expect(flushRemoteOutcomes(day + DAY, store, emit)).toBe(true)
    expect(sent).toEqual([{ usage_day: '2024-10-04', host_ok: 2, browser_ok: 1 }])

    // Empty day never emits; sharingResumedDay suppresses earlier days.
    expect(flushRemoteOutcomes(day + 2 * DAY, store, emit)).toBe(true)
    expect(sent).toHaveLength(1)

    expect(rollUpRemoteOutcome('upload_ok', day + 2 * DAY + 1, store, emit)).toBe(true)
    const t2 = store.getSettings().telemetry!
    store.updateSettings({ telemetry: { ...t2, sharingResumedDay: '2024-10-06' } })
    expect(flushRemoteOutcomes(day + 3 * DAY, store, emit)).toBe(true)
    expect(sent).toHaveLength(1)

    // Opt-out discard drops pending counts so they never flush.
    expect(rollUpRemoteOutcome('upload_ok', day + 3 * DAY + 1, store, emit)).toBe(true)
    const t3 = store.getSettings().telemetry!
    store.updateSettings({ telemetry: { ...t3, optedIn: false, remoteOutcomeRollup: undefined } })
    expect(flushRemoteOutcomes(day + 4 * DAY, store, emit)).toBe(true)
    expect(sent).toHaveLength(1)
  })

  it('tracks paired host first-recovery and latches failures across repeated polls', () => {
    const keys: string[] = []
    const track = createHostRecoveryTracker((k) => keys.push(k))

    // Initial connect verified ready -> no event.
    track(snap({ verification: 'checking', transport: 'unknown', checkedAt: 0 }))
    track(snap({ verification: 'verified', transport: 'ready', checkedAt: 100 }))
    expect(keys).toEqual([])

    // Drop -> immediate invalidation (same checkedAt) ignored -> replacement ready check succeeds.
    track(snap({ verification: 'verified', transport: 'disconnected', checkedAt: 100 }))
    track(snap({ verification: 'unavailable', transport: 'disconnected', checkedAt: 100 }))
    track(snap({ verification: 'checking', transport: 'ready', checkedAt: 100 }))
    track(snap({ verification: 'verified', transport: 'ready', checkedAt: 200 }))
    expect(keys).toEqual(['host_ok'])

    // Drop -> first completed check fails -> latched across repeated failed polls until verified ready again.
    track(snap({ verification: 'verified', transport: 'disconnected', checkedAt: 200 }))
    track(snap({ verification: 'unavailable', transport: 'disconnected', checkedAt: 200 }))
    track(snap({ verification: 'unavailable', transport: 'disconnected', checkedAt: 300 }))
    track(snap({ verification: 'unavailable', transport: 'disconnected', checkedAt: 400 }))
    track(snap({ verification: 'unavailable', transport: 'ready', checkedAt: 500 }))
    expect(keys).toEqual(['host_ok', 'host_transport_down'])

    // Eventual recovery unlatches without recounting failed episode; next drop records definitive block.
    track(snap({ verification: 'verified', transport: 'ready', checkedAt: 600 }))
    track(snap({ verification: 'verified', transport: 'disconnected', checkedAt: 600 }))
    track(
      snap({
        verification: 'blocked',
        blockedReason: 'access-revoked',
        transport: 'disconnected',
        checkedAt: 600
      })
    )
    expect(keys).toEqual(['host_ok', 'host_transport_down', 'host_access_revoked'])

    // Retirement clears pending without emitting.
    track(snap({ verification: 'verified', transport: 'ready', checkedAt: 700 }))
    track(snap({ verification: 'verified', transport: 'disconnected', checkedAt: 700 }))
    track(
      snap({ retired: true, verification: 'blocked', transport: 'disconnected', checkedAt: 700 })
    )
    expect(keys).toEqual(['host_ok', 'host_transport_down', 'host_access_revoked'])
  })

  it('records managed SSH update promise outcomes once and stays silent on abort', async () => {
    const events: unknown[] = []
    const emit = (p: unknown) => events.push(p)
    await observeManagedUpdatePromise(
      Promise.resolve({
        outcome: 'updated',
        activeVersion: '1.0.0',
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: observeManagedUpdatePromise only reads outcome and code.
        environment: {} as never
      }),
      undefined,
      emit
    )
    await observeManagedUpdatePromise(
      Promise.resolve({
        outcome: 'deferred',
        candidateVersion: '1.0.0',
        code: 'orcad_update_terminals_running',
        reason: 'busy'
      }),
      undefined,
      emit
    )
    await expect(
      observeManagedUpdatePromise(Promise.reject(new Error('boom')), undefined, emit)
    ).rejects.toThrow('boom')
    const abortErr = Object.assign(new Error('aborted'), { name: 'AbortError' })
    await expect(
      observeManagedUpdatePromise(Promise.reject(abortErr), undefined, emit)
    ).rejects.toThrow('aborted')
    expect(events).toEqual([
      { source: 'ssh_managed', result: 'ok', reason: 'none' },
      { source: 'ssh_managed', result: 'deferred', reason: 'live_terminals' },
      { source: 'ssh_managed', result: 'failed', reason: 'managed_update_failed' }
    ])
  })
})
