import { beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  RemoteServerUpdateEntry,
  RemoteServerUpdateTransport
} from '../../../../shared/remote-runtime/host-updates/remote-server-update-entry'
import { RemoteServerUpdaterStatusError } from '../../../../shared/remote-runtime/host-updates/remote-server-updater-polling'
import { RuntimeRpcCallError } from '@/runtime/rpc/calls/runtime-rpc-result'

const tracked: { name: string; props: Record<string, unknown> }[] = []
vi.mock('./telemetry', () => ({
  track: (name: string, props: Record<string, unknown>) => {
    tracked.push({ name, props })
  }
}))

import {
  createRemoteBrowserRecoveryTracker,
  createRemoteServerUpdateObserver,
  recordRemoteUploadOutcome,
  remoteUploadRefusalCategory,
  stagedUploadTelemetry
} from './remote-outcome-telemetry'

const entry = (patch: Partial<RemoteServerUpdateEntry> = {}): RemoteServerUpdateEntry => ({
  environmentId: 'env-1',
  name: 'server',
  phase: 'available',
  currentVersion: '1.0.0',
  targetVersion: '1.1.0',
  progress: null,
  runtimeId: 'rt-1',
  liveTabCount: 0,
  liveLeafCount: 0,
  support: { installMode: 'supervised-headless-serve', automatic: true, reason: 'available' },
  error: null,
  ...patch
})

const baseTransport = (): RemoteServerUpdateTransport => ({
  getRuntimeStatus: vi.fn(),
  getUpdaterStatus: vi.fn(),
  check: vi.fn(),
  download: vi.fn(),
  install: vi.fn(),
  wait: vi.fn(),
  describeError: (e) => String(e),
  updateManaged: vi.fn(async () => ({
    outcome: 'deferred' as const,
    candidateVersion: '1.1.0',
    code: 'orcad_update_terminals_running',
    reason: 'busy'
  })),
  describeManagedOutcome: (r) => r.reason
})

describe('remote-outcome-telemetry', () => {
  beforeEach(() => {
    tracked.length = 0
  })

  it('records settled remote_server_update_result once and avoids double-counting SSH-managed runs', async () => {
    const base = baseTransport()
    const okObs = createRemoteServerUpdateObserver(entry(), base)
    okObs.noteProgress(entry({ phase: 'restarting' }))
    await okObs.watch(Promise.resolve(entry({ phase: 'updated' })), () => true)

    // Failure during download maps typed updater failurePhase; superseded run emits nothing.
    const failObs = createRemoteServerUpdateObserver(entry(), base)
    failObs.noteProgress(entry({ phase: 'downloading' }))
    failObs.transport.describeError!(
      new RemoteServerUpdaterStatusError({
        state: 'error',
        message: 'net',
        failurePhase: 'download'
      })
    )
    await failObs.watch(Promise.resolve(entry({ phase: 'failed' })), () => true)
    await failObs.watch(Promise.resolve(entry({ phase: 'failed' })), () => false)

    // SSH-managed run where updateManaged ran stays silent in renderer (main owns it).
    const sshObs = createRemoteServerUpdateObserver(entry({ managedOverSsh: true }), base)
    await sshObs.transport.updateManaged!('env-1')
    await sshObs.watch(
      Promise.resolve(entry({ managedOverSsh: true, phase: 'updated' })),
      () => true
    )

    // SSH-managed pre-update check failure (before updateManaged) records managed_check_failed.
    const sshCheckFail = createRemoteServerUpdateObserver(entry({ managedOverSsh: true }), base)
    sshCheckFail.transport.describeError!(new Error('boom'))
    await sshCheckFail.watch(
      Promise.resolve(entry({ managedOverSsh: true, phase: 'failed' })),
      () => true
    )

    expect(tracked).toEqual([
      {
        name: 'remote_server_update_result',
        props: { source: 'supervised_orcad', result: 'ok', reason: 'none' }
      },
      {
        name: 'remote_server_update_result',
        props: { source: 'supervised_orcad', result: 'failed', reason: 'download_failed' }
      },
      {
        name: 'remote_server_update_result',
        props: { source: 'ssh_managed', result: 'failed', reason: 'managed_check_failed' }
      }
    ])
  })

  it('tracks remote browser reconnect same-page vs page-changed, definitive stops, and reset silence', () => {
    const keys: string[] = []
    const t = createRemoteBrowserRecoveryTracker((k) => keys.push(k))

    // Initial open and drop before live emit nothing.
    t.onDrop()
    t.onBudgetExhausted()
    t.onReady('page-1')
    expect(keys).toEqual([])

    // Live drop -> same page ready = browser_ok.
    t.onDrop()
    t.onReady('page-1')
    // Live drop -> different page ready = browser_page_changed.
    t.onDrop()
    t.onReady('page-2')
    // Live drop -> forbidden stop = browser_refused (and subsequent stop ignored).
    t.onDrop()
    t.onStopped(
      new RuntimeRpcCallError({ id: '1', ok: false, error: { code: 'forbidden', message: 'no' } })
    )
    t.onBudgetExhausted()
    // Live drop -> reset (dispose/resize/abandon) stays silent.
    t.onReady('page-3')
    t.onDrop()
    t.reset()
    t.onPageMissing()

    expect(keys).toEqual(['browser_ok', 'browser_page_changed', 'browser_refused'])
  })

  it('records disjoint initial vs retry upload outcomes and ignores cancelled/non-current requests', () => {
    recordRemoteUploadOutcome(false, remoteUploadRefusalCategory('over-limit'))
    const r1 = stagedUploadTelemetry.begin('req-1', undefined)
    stagedUploadTelemetry.failed(
      true,
      r1,
      { status: 'failed', unreachable: true },
      'transfer_failed'
    )
    stagedUploadTelemetry.end('req-1')

    // Retry from failed state succeeds; cancelled/non-current request stays silent.
    const r2 = stagedUploadTelemetry.begin('req-2', 'failed')
    stagedUploadTelemetry.ok(true, r2)
    stagedUploadTelemetry.ok(false, r2)
    stagedUploadTelemetry.end('req-2')

    // Stalled retry request records upload_retry_stalled.
    stagedUploadTelemetry.begin('req-3', 'failed')
    stagedUploadTelemetry.stalled(true, { status: 'uploading', requestId: 'req-3' })
    stagedUploadTelemetry.stalled(false, { status: 'uploading', requestId: 'req-3' })
    stagedUploadTelemetry.end('req-3')

    expect(tracked.map((e) => e.props.key)).toEqual([
      'upload_initial_over_limit',
      'upload_held',
      'upload_retry_ok',
      'upload_retry_stalled'
    ])
  })
})
