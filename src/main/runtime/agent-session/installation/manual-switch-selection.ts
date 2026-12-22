import { isHostStoppingOrShuttingDown } from '../../../startup/quit/host-shutdown-state'
import {
  codexAuthIdentityCurrent,
  codexReplayAuthEpochForHome
} from '../../../codex/structured/launch/codex-auth-epoch'
import { getSystemCodexHomePath } from '../../../codex/configuration/homes/codex-home-paths'
import { randomUUID } from 'node:crypto'
import type { OrcaRuntimeService as Runtime } from '../../orca-runtime'
import { getStructuredAgentSessionHost } from '../../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import { readPausedAccountIds } from '../../../../shared/settings/paused-accounts'
import { getManagedAccountDisplayName } from '../../../../shared/agent-accounts/managed-account-display-names'
import { hostSelectionId } from '../../../providers/accounts/host-account-mutation-queue'
import { manualAccountMovesEnabled } from '../launch/structured-agent-account-route'

export type Provider = 'claude' | 'codex'
export type Pick = ReturnType<typeof capturePick>
export function capturePick(
  runtime: Runtime,
  provider: Provider,
  accountId: string | null,
  repeat: boolean
) {
  const store = runtime.requireStore()
  const settings = store.getSettings()
  const host = getStructuredAgentSessionHost()
  const rt = runtime.getAutomaticSwitchRuntime()
  const adapter = rt.adapters.get(provider)
  const terminal = adapter?.terminal
  const revision = terminal?.accountRevision?.()
  const route = terminal ? terminal.hostAccount() : accountId
  const switchedAt = settings.automaticAccountSwitchFloors?.[provider] ?? 0
  const auto = settings.automaticAccountSwitching === true
  const roster =
    provider === 'claude' ? settings.claudeManagedAccounts : settings.codexManagedAccounts
  const codexManagedAccounts = settings.codexManagedAccounts ?? []
  const home =
    provider === 'codex' &&
    (accountId
      ? codexManagedAccounts.find((a) => a.id === accountId)?.managedHomePath
      : getSystemCodexHomePath())
  const epoch = home ? codexReplayAuthEpochForHome(home) : 0
  const available = new Set<string | null>([null])
  for (const row of roster ?? []) {
    if (row.signedOutAt === undefined && !row.wslDistro) {
      available.add(row.id)
    }
  }
  const label =
    accountId === null
      ? 'System default'
      : (getManagedAccountDisplayName(settings.managedAccountDisplayNames, provider, accountId) ??
        roster?.find((row) => row.id === accountId)?.email)
  const allowed =
    label &&
    available.has(accountId) &&
    (!accountId || !readPausedAccountIds(settings, provider).has(accountId))
  const controller = new AbortController()
  const timeout = 300_000
  const deadline = Date.now() + timeout
  const signal = AbortSignal.any([
    controller.signal,
    AbortSignal.timeout(timeout),
    ...(host ? [host.moveSignal()] : [])
  ])
  const current = () => {
    const s = store.getSettings()
    return (
      !!allowed &&
      !isHostStoppingOrShuttingDown() &&
      (!home || codexAuthIdentityCurrent(home, epoch)) &&
      s.agentDefaultEnv === settings.agentDefaultEnv &&
      Date.now() < deadline &&
      !signal.aborted &&
      manualAccountMovesEnabled(provider) &&
      host === getStructuredAgentSessionHost() &&
      adapter?.idle() !== false &&
      hostSelectionId(provider, s) === accountId &&
      (s.automaticAccountSwitchFloors?.[provider] ?? 0) === switchedAt &&
      (s.automaticAccountSwitching === true) === auto &&
      (provider === 'claude' ? s.claudeManagedAccounts : s.codexManagedAccounts) === roster &&
      s.pausedAccounts === settings.pausedAccounts &&
      s.codexShareHistoryAcrossAccounts === settings.codexShareHistoryAcrossAccounts &&
      terminal?.accountRevision?.() === revision &&
      (!terminal || terminal.hostAccount() === route)
    )
  }
  return {
    runtime,
    provider,
    accountId,
    repeat,
    route,
    auto,
    switchedAt,
    host,
    adapter,
    available,
    codexManagedAccounts,
    accountLabel: label ?? '',
    manualSwitchId: randomUUID(),
    controller,
    signal,
    current,
    deadline
  }
}

type Candidate = {
  valid?: () => boolean
  proof: unknown
  live: boolean
  run?: () => Promise<unknown>
}
export type Pass = { rows: Map<string, Candidate>; release: () => void; valid: () => boolean }
