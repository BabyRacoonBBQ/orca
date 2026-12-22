import { vi } from 'vitest'
import { getDefaultSettings } from '../../../../shared/orca-profiles/constants'
import { HOST_TEST_NOW as NOW } from '../../../native-chat/agent-session-wire/host/testing/structured-agent-session-host-test-data.test-fixture'
import { indexAccountUsageObservations } from '../../../../shared/agent-usage/rate-limits/account-usage-observations'
import { RateLimitService } from '../../../rate-limits/service/rate-limit-service'
import type { AutomaticSwitchTerminalPane } from '../../../providers/accounts/automatic-switch-adapter'
import { partialRuntimeStore } from '../../construction/test-context/runtime-store-partial-fixture'
import { OrcaRuntimeService } from '../../orca-runtime'
import { makePty, makeRow } from '../../terminal/recovery/terminal-usage-limit.test-fixture'
import { AutomaticPaneMover } from '../../session-lifecycle/projection/automatic-pane-move'
export const window = {
  usedPercent: 10,
  resetsAt: null,
  windowMinutes: 300,
  resetDescription: null
}
export const healthy = { status: 'ok' as const, error: null, weekly: null, session: window }
export function observations(provider: 'claude' | 'codex') {
  const readingAccount = { accountId: 'b', runtime: 'host' as const, wslDistro: null }
  const usageMetadata = { readingAccount }
  return indexAccountUsageObservations({ ...healthy, provider, updatedAt: NOW, usageMetadata }, [])
}
export function setup(auto: boolean, existing?: OrcaRuntimeService) {
  const settings = {
    ...getDefaultSettings('/tmp'),
    automaticAccountSwitching: auto,
    activeCodexManagedAccountId: 'b',
    activeCodexManagedAccountIdsByRuntime: { host: 'b', wsl: {} },
    automaticAccountSwitchFloors: { codex: 0 }
  }
  const store = partialRuntimeStore({ getSettings: () => settings })
  const runtime = existing ?? new OrcaRuntimeService(store)
  if (existing) {
    vi.spyOn(existing.requireStore(), 'getSettings').mockReturnValue(settings)
  }
  const usage = new RateLimitService()
  vi.spyOn(runtime, 'getUsageRateLimits').mockReturnValue(usage)
  vi.spyOn(usage, 'cachedAccountUsage').mockReturnValue(observations('codex'))
  const switched = runtime.getAutomaticSwitchRuntime()
  const terminal = switched.adapters.get('codex')!.terminal!
  const panes: AutomaticSwitchTerminalPane[] = ['one', 'two', 'wsl', 'unknown', 'busy'].map(
    (id) => ({
      agent: 'codex',
      paneKey: id,
      pty: { ...makePty(id), isWsl: id === 'wsl' },
      session: id === 'unknown' ? null : { key: 'session_id', id }
    })
  )
  terminal.panes = async () => panes
  terminal.paneForKey = (key) => panes.find((p) => p.paneKey === key) ?? null
  terminal.paneAccount = () => 'a'
  terminal.paneStillMoves = () => true
  const sent: string[] = []
  const onMove = vi.fn<(id: string) => void>()
  const phaseOf = (key: string) => (key === 'busy' ? 'working' : 'done')
  vi.spyOn(runtime.agentTransitions, 'phaseOf').mockImplementation(phaseOf)
  vi.spyOn(runtime.agentTransitions, 'latestRow').mockImplementation((paneKey) =>
    makeRow({
      paneKey,
      agentType: 'codex',
      mainAgent: {
        state: 'done',
        outcome: 'failure',
        stateStartedAt: 100,
        failure: { error: 'usage_limit_exceeded' }
      }
    })
  )
  if (!existing) {
    switched.paneMover = new AutomaticPaneMover({
      isSwitchingEnabled: () => auto,
      phaseOf,
      restartRefusalBeforeStop: () => null,
      restartAgentPaneInPlace: async (ptyId, args, _current, beforeStop) => {
        if (!beforeStop(makePty(ptyId))) {
          return { ok: false, reason: 'busy' }
        }
        onMove(ptyId)
        args.assertBeforeFollowup?.()
        sent.push([ptyId, args.providerSession?.id, args.followupPrompt?.split(' ')[0]].join('/'))
        return { ok: true, ptyId: `${ptyId}-new`, followupAccepted: Promise.resolve(true) }
      }
    })
  }
  settings.automaticAccountSwitchFloors = { codex: 200 }
  return { settings, runtime, sent, terminal, panes, usage, onMove }
}
