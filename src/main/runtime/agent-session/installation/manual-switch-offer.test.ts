import { afterEach, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installFakeAppEnvironment } from '../../../../../config/scripts/test-runtime/environment/vitest-host-ports-setup'
import { getDefaultPersistedState } from '../../../../shared/orca-profiles/constants'
import { Store } from '../../../persistence/loading-store/store'
import { OrcaRuntimeService } from '../../orca-runtime'
import {
  desktopSelection,
  HostAccountMutationQueue
} from '../../../providers/accounts/host-account-mutation-queue'
import {
  rig,
  setup,
  busy,
  ask
} from '../../../native-chat/agent-session-wire/host/structured-agent-session-manual-account-move.test-fixture'
import { HOST_TEST_SESSION as id } from '../../../native-chat/agent-session-wire/host/testing/structured-agent-session-host-test-data.test-fixture'
import * as registry from '../../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import * as route from '../launch/structured-agent-account-route'
import { manualSwitch } from './manual-switch-offer'

const target = { provider: 'codex', accountId: null, version: 1 } as const
afterEach(() => {
  vi.restoreAllMocks()
})

async function fixture(active = false) {
  const home = mkdtempSync(join(tmpdir(), 'move-selection-'))
  installFakeAppEnvironment({ getPath: () => home })
  const snapshot = await (active ? busy(false) : setup())
  const state = getDefaultPersistedState(home)
  state.settings.automaticAccountSwitching = false
  const store = new Store({ serializedState: JSON.stringify(state) })
  const runtime = new OrcaRuntimeService(store)
  const queue = new HostAccountMutationQueue('codex', store)
  const rt = runtime.getAutomaticSwitchRuntime()
  vi.spyOn(rt, 'canNameCodex').mockReturnValue(true)
  vi.spyOn(registry, 'getStructuredAgentSessionHost').mockReturnValue(rig.host)
  vi.spyOn(route, 'manualAccountMovesEnabled').mockReturnValue(true)
  await rig.store.setSessionTabVisibility(id, true)
  const select = (accountId: string | null) =>
    desktopSelection(
      queue.person(async () => {
        store.updateSettings({
          activeCodexManagedAccountId: accountId,
          activeCodexManagedAccountIdsByRuntime: { host: accountId, wsl: {} }
        })
        return {}
      }, 'select'),
      accountId,
      'desktop'
    )
  const list = (manualSwitchId: string) =>
    manualSwitch(runtime, 'desktop', { ...target, manualSwitchId })
  const answer = (offerId: string, owner = 'desktop') =>
    manualSwitch(runtime, owner, { ...target, offerId })
  return { select, list, answer, snapshot, home, runtime }
}

it('admits only the original desktop once and leaves an idle chat on its exact history without another start', async () => {
  const { select, list, answer, home } = await fixture()
  try {
    await select('other')
    const { manualSwitchId } = await select(null)
    const [a, b] = await Promise.all([list(manualSwitchId!), list(manualSwitchId!)])
    expect(a).toEqual(b)
    expect(a).toMatchObject({ action: 'offer', count: 1, liveCount: 1, terminalCount: 0 })
    if (a.action !== 'offer') {
      throw new Error('missing offer')
    }
    expect(await answer(a.offerId, 'paired:other')).toEqual({ action: 'none' })
    expect(await Promise.all([answer(a.offerId), answer(a.offerId)])).toEqual([
      { action: 'admitted' },
      { action: 'none' }
    ])
    await vi.waitFor(() =>
      expect(rig.store.getRecord(id)?.pendingAccountMove).toEqual({
        accountId: null,
        launchFence: 1
      })
    )
    expect(rig.host.agentRunning(id)).toBe(false)
  } finally {
    rmSync(home, { force: true, recursive: true })
  }
})

it('rejects a superseded pick and a changed question even on a same-account rescue', async () => {
  const { select, list, answer, snapshot, home } = await fixture(true)
  try {
    const first = await select(null)
    await select('other')
    const second = await select(null)
    expect(await list(first.manualSwitchId!)).toEqual({ action: 'none' })
    const offer = await list(second.manualSwitchId!)
    if (offer.action !== 'offer') {
      throw new Error('missing offer')
    }
    await ask('question', (await snapshot()).turn!.itemId)
    expect(await answer(offer.offerId)).toEqual({ action: 'none' })
    const repeat = await select(null)
    expect(await list(repeat.manualSwitchId!)).toMatchObject({
      action: 'offer',
      count: 1,
      liveCount: 1
    })
    expect((await snapshot()).turn?.promptIds).toHaveLength(1)
  } finally {
    rmSync(home, { force: true, recursive: true })
  }
})
