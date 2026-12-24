import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { hostServerFailureCode } from './ssh-host-server-connect-events'
import { OrcadWindowsLaunchRefusedError } from '../../managed-server/install/orcad-remote-launch-windows'
import {
  installOrcadWindowsHostScript,
  OrcadWindowsCommandLineError,
  tagWindowsPreparationError
} from '../../managed-server/install/orcad-remote-windows-node'
import { detectRemoteHostPlatform } from '../remote-host/ssh-remote-platform-detection'
import { getRemoteHostPlatform } from '../remote-host/ssh-remote-platform'
import {
  clearSshHostPlatformWindowsShellEvidence,
  knownSshHostPlatform,
  rememberSshHostPlatform
} from '../remote-host/ssh-host-platform-memo'
import { resolveOrcadRemoteContext } from '../../managed-server/install/orcad-remote-context'
import type { RemoteCommandChannel } from '../../managed-server/install/remote-install-transport'
import type { OrcadHostTransport } from '../../managed-server/install/orcad-host-transport'

function fakeChannel(stdout: string, exitCode = 0): RemoteCommandChannel {
  const raw = Object.assign(new EventEmitter(), {
    stderr: Object.assign(new EventEmitter(), { resume: vi.fn() }),
    stdin: new EventEmitter(),
    close: vi.fn(),
    resume: vi.fn()
  })
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test stub implements the EventEmitter/stream surface used by SSH exec helpers.
  const ch = raw as unknown as RemoteCommandChannel
  setImmediate(() => {
    if (stdout) {
      ch.emit('data', Buffer.from(stdout))
    }
    ch.emit('close', exitCode)
  })
  return ch
}

function fakeTransport(
  onExec: (cmd: string) => RemoteCommandChannel,
  onWrite: () => Promise<void> = async () => {}
): OrcadHostTransport {
  const raw = {
    exec: async (cmd: string) => onExec(cmd),
    execWithClosedStdin: async (cmd: string) => onExec(cmd),
    writeFile: async () => onWrite(),
    uploadFile: async () => {},
    usesSystemSshTransport: () => false
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test stub implements the OrcadHostTransport methods exercised in this test.
  return raw as unknown as OrcadHostTransport
}

describe('Windows SSH telemetry classification and shell evidence', () => {
  it('preserves Windows explicit codes before unavailable classification and unwraps Error.cause up to depth 4', () => {
    expect(hostServerFailureCode(new OrcadWindowsLaunchRefusedError('blocked'))).toBe(
      'windows_launch_refused'
    )
    expect(hostServerFailureCode(new OrcadWindowsCommandLineError('a%b'))).toBe(
      'windows_command_line_unsafe'
    )

    const root = Object.assign(new Error('denied'), { code: 'EACCES' })
    const d1 = new Error('l1', { cause: root })
    const d2 = new Error('l2', { cause: d1 })
    const d3 = new Error('l3', { cause: d2 })
    const d4 = new Error('l4', { cause: d3 })
    const d5 = new Error('l5', { cause: d4 })
    expect(hostServerFailureCode(d4)).toBe('permission_denied')
    expect(hostServerFailureCode(d5)).toBeNull()

    const prep = tagWindowsPreparationError(new Error('raw'), 'windows_node_prepare')
    expect(hostServerFailureCode(new Error('outer', { cause: prep }))).toBe('windows_node_prepare')
  })

  it('attributes Windows host-script write, exec, and marker failures via WeakMap with unchanged rethrow', async () => {
    const host = getRemoteHostPlatform('win32-x64')
    const writeErr = new Error('write boom')
    const writeTransport = fakeTransport(
      () => fakeChannel('', 1),
      async () => {
        throw writeErr
      }
    )
    let caught: unknown
    try {
      await installOrcadWindowsHostScript({ conn: writeTransport, host }, 'C:/Users/a/.orca')
    } catch (err) {
      caught = err
    }
    expect(caught).toBe(writeErr)
    expect(hostServerFailureCode(caught)).toBe('windows_script_write')

    let execCount = 0
    const execTransport = fakeTransport(() => {
      execCount += 1
      return execCount === 1 ? fakeChannel('', 1) : fakeChannel('nope', 1)
    })
    try {
      await installOrcadWindowsHostScript({ conn: execTransport, host }, 'C:/Users/a/.orca')
    } catch (err) {
      caught = err
    }
    expect(hostServerFailureCode(caught)).toBe('windows_script_exec')

    let markerCount = 0
    const markerTransport = fakeTransport(() => {
      markerCount += 1
      return markerCount === 1 ? fakeChannel('', 1) : fakeChannel('missing-marker', 0)
    })
    try {
      await installOrcadWindowsHostScript({ conn: markerTransport, host }, 'C:/Users/a/.orca')
    } catch (err) {
      caught = err
    }
    expect(hostServerFailureCode(caught)).toBe('windows_script_marker')
  })

  it('captures windows_shell_evidence without mutating shared constants and memoizes platform early', async () => {
    const mingw = await detectRemoteHostPlatform(
      fakeTransport((cmd) => {
        const token = cmd.match(/(__ORCA_SSH_OUT_[a-f0-9]+__)/u)?.[1]
        const payload = '\n__ORCA_REMOTE_PLATFORM__ MINGW64_NT-10.0 x86_64\n'
        return fakeChannel(token ? `${token}${payload}${token}` : payload, 0)
      })
    )
    expect(mingw?.os).toBe('win32')
    expect(mingw?.windowsShellEvidence).toBe('mingw_msys')
    expect(getRemoteHostPlatform('win32-x64').windowsShellEvidence).toBeUndefined()

    let calls = 0
    const ps = await detectRemoteHostPlatform(
      fakeTransport(() => {
        calls += 1
        return calls === 1
          ? fakeChannel('', 1)
          : fakeChannel('\n__ORCA_REMOTE_PLATFORM__ Windows X64\n', 0)
      })
    )
    expect(ps?.windowsShellEvidence).toBe('powershell_fallback')

    // Memoization clears stale evidence before a fresh probe and records host before home/runtime failures.
    const targetId = 'win-target-early-memo'
    rememberSshHostPlatform(
      targetId,
      { ...getRemoteHostPlatform('win32-x64'), windowsShellEvidence: 'mingw_msys' },
      null
    )
    clearSshHostPlatformWindowsShellEvidence(targetId)
    expect(knownSshHostPlatform(targetId)?.windowsShellEvidence).toBeUndefined()

    let homeProbeCalls = 0
    const failingHomeTransport = fakeTransport(() => {
      homeProbeCalls += 1
      if (homeProbeCalls === 1) {
        return fakeChannel('', 1)
      }
      if (homeProbeCalls === 2) {
        return fakeChannel('\n__ORCA_REMOTE_PLATFORM__ Windows X64\n', 0)
      }
      return fakeChannel('not-a-path', 0)
    })
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: resolveOrcadRemoteContext only reads target.id and target.label here.
    const fakeTarget = { id: targetId, label: 'win' } as never
    await expect(resolveOrcadRemoteContext(fakeTarget, failingHomeTransport)).rejects.toThrow()
    expect(knownSshHostPlatform(targetId)).toEqual({
      os: 'win32',
      arch: 'x64',
      libc: 'none',
      windowsShellEvidence: 'powershell_fallback'
    })
  })
})
