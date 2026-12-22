import { agentJournalSubmissionKey } from '../../../../shared/agent-session/journal/agent-session-journal-item-key'
import { ClaudeAccountService } from '../../../claude-accounts/service'
import { claudeStateFile } from '../../../claude-accounts/sign-in/claude-account-folder'
import { createEmptyRateLimitState } from '../../../../shared/agent-usage/rate-limits/rate-limit-state-factory'
import { AGENT_JOURNAL_THREAD_SCOPE } from '../../../../shared/agent-session/journal/agent-session-journal-types'
import { bindCodexUser } from '../../../codex-accounts/credentials/saved-codex-user'
import { afterEach, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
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
  busy
} from '../../../native-chat/agent-session-wire/host/structured-agent-session-manual-account-move.test-fixture'
import {
  HOST_TEST_SESSION as id,
  HOST_TEST_THREAD as threadId,
  HOST_TEST_NOW
} from '../../../native-chat/agent-session-wire/host/testing/structured-agent-session-host-test-data.test-fixture'
import * as registry from '../../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import * as route from '../launch/structured-agent-account-route'
import { manualSwitch } from './manual-switch-offer'

afterEach(() => {
  vi.restoreAllMocks()
})

async function fixture(active = false, accountId: string | null = null) {
  const target = { provider: 'codex', accountId, version: 1 } as const
  const home = mkdtempSync(join(tmpdir(), 'move-selection-'))
  installFakeAppEnvironment({ getPath: () => home })
  const snapshot = await (active ? busy(false) : setup())
  const state = getDefaultPersistedState(home)
  state.settings.automaticAccountSwitching = false
  const account = {
    id: 'b',
    email: 'b@example.test',
    managedHomePath: home,
    providerAccountId: 'team',
    createdAt: 1,
    updatedAt: 1,
    lastAuthenticatedAt: 1
  }
  state.settings.codexManagedAccounts = [account]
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
  return { select, list, answer, snapshot, home, runtime, store, account }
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

vi.mock('../../../macos-keychain/generic-password', async (original) => ({
  ...(await original<object>()),
  readKeychainPassword: async () => null
}))

it('returns the desktop receipt before the Claude selection queue settles', async () => {
  const { home, runtime, store } = await fixture()
  try {
    const folder = join(home, 'a')
    mkdirSync(folder)
    const email = 'a@example.test'
    store.updateSettings({
      claudeManagedAccounts: [
        {
          id: 'a',
          email,
          managedAuthPath: folder,
          authMethod: 'subscription-oauth',
          createdAt: 1,
          updatedAt: 1,
          lastAuthenticatedAt: 1
        }
      ]
    })
    writeFileSync(
      claudeStateFile(folder),
      JSON.stringify({ oauthAccount: { emailAddress: email } })
    )
    writeFileSync(
      join(folder, '.credentials.json'),
      JSON.stringify({
        claudeAiOauth: {
          accessToken: 'x',
          refreshToken: 'y',
          expiresAt: Date.now() + 900000,
          scopes: ['user:inference'],
          subscriptionType: 'max'
        }
      })
    )
    const service = new ClaudeAccountService(
      store,
      {
        evictInactiveClaudeCache: vi.fn(),
        refreshForClaudeAccountChange: async () => createEmptyRateLimitState()
      },
      {
        router: {
          accountHome: () => folder,
          userConfigDir: () => home,
          systemDefaultHome: () => home,
          copiedLoginIntoSystemDefault: () => false,
          coveredBySystemDefault: () => false,
          userHome: home,
          systemDefaultLoginAsync: async () => null
        },
        syncForCurrentSelection: vi.fn(),
        publishAll: vi.fn(),
        prepareAccountFolder: vi.fn(),
        removeAccountFolder: vi.fn(),
        getRuntimeConfigDir: () => home
      }
    )
    const adapter = runtime.getAutomaticSwitchRuntime().adapters.get('claude')!
    adapter.idle = service.accountMutationIdle
    adapter.terminal!.hostAccount = () => 'a'
    const result = await desktopSelection(service.selectAccount('a'), 'a', 'desktop')
    expect(result.manualSwitchId).toBeTruthy()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

it('moves a counted chat after its turn ends and another terminal opens', async () => {
  const { home, runtime, select, list, answer } = await fixture(true)
  try {
    const first = await select(null)
    await select('other')
    const second = await select(null)
    expect(await list(first.manualSwitchId!)).toEqual({ action: 'none' })
    const offer = await list(second.manualSwitchId!)
    if (offer.action !== 'offer') {
      throw new Error('missing offer')
    }
    const active = (await rig.host.currentWork(id))!.activeTurn()!
    await rig.journal().appendItem(
      { provider: 'codex', threadId, turnId: 'work', ordinal: 0 },
      {
        ...active.item.body,
        state: 'completed',
        outcome: 'success',
        completedAt: HOST_TEST_NOW + 1
      },
      { fence: 1, turnScope: AGENT_JOURNAL_THREAD_SCOPE }
    )
    const terminal = runtime.getAutomaticSwitchRuntime().adapters.get('codex')!.terminal!
    let opened: ((id: string) => void) | undefined
    vi.spyOn(runtime, 'watchPtyChanges').mockImplementation((listener) => {
      opened = listener
      return () => {}
    })
    terminal.panes = async () => {
      opened?.('shell')
      return []
    }
    expect(await answer(offer.offerId)).toEqual({ action: 'admitted' })
    await vi.waitFor(() =>
      expect(rig.store.getRecord(id)?.pendingAccountMove?.accountId).toBeNull()
    )
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

it('asks again if a sleeping chat starts before confirmation', async () => {
  const { home, select, list, answer } = await fixture()
  try {
    const h = rig.host.collaboratorsForTests()
    await h.serialize(id, () => h.lifetime.stopAgent(id, { cause: 'host-stop' }))
    await select('other')
    const offer = await list((await select(null)).manualSwitchId!)
    expect(offer).toMatchObject({ action: 'offer', liveCount: 0 })
    if (offer.action !== 'offer') {
      throw new Error('missing offer')
    }
    const work = await rig.workingSend()
    await rig.settleAccepted(work, 'work')
    await rig.journal().appendItem(
      { provider: 'codex', threadId, turnId: 'work', ordinal: 0 },
      {
        kind: 'turn',
        turnId: 'work',
        startedAt: HOST_TEST_NOW,
        userItemId: agentJournalSubmissionKey(work),
        state: 'running'
      },
      {
        fence: rig.store.requireWritableRecord(id).lease.runtimeFence,
        turnScope: AGENT_JOURNAL_THREAD_SCOPE
      }
    )
    const again = await answer(offer.offerId)
    expect(again).toMatchObject({ action: 'offer', count: 1, liveCount: 1 })
    expect(await answer(offer.offerId)).toEqual({ action: 'none' })
    expect(rig.host.agentRunning(id)).toBe(true)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

it.each(['reading', 'login'])('continues through a restart after %s', async (why) => {
  const { home, select, list, answer, store, account } = await fixture(true, 'b')
  try {
    const now = Date.now()
    const offer = await list((await select('b')).manualSwitchId!)
    if (offer.action !== 'offer') {
      throw new Error('missing offer')
    }
    const release = rig.holdNextStart()
    if (why === 'reading') {
      vi.spyOn(Date, 'now').mockReturnValue(now + 299000)
    }
    expect(await answer(offer.offerId)).toEqual({ action: 'admitted' })
    await vi.waitFor(() => expect(rig.starts).toHaveBeenCalledTimes(2))
    if (why === 'reading') {
      vi.spyOn(Date, 'now').mockReturnValue(now + 301000)
    } else {
      store.updateSettings({
        codexManagedAccounts: [{ ...account, chatgptUser: bindCodexUser(account, 'user') }]
      })
    }
    release()
    await vi.waitFor(() => expect(rig.dispatch).toHaveBeenCalledTimes(2))
    await rig.settleAccepted(rig.dispatch.mock.calls[1][0].clientMessageId, 'continued')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

it('lists again when the selected home no longer overrides the login', async () => {
  const { home, select, list } = await fixture(true, 'b')
  try {
    const pick = await select('b')
    writeFileSync(join(home, '.env'), 'CODEX_ACCESS_TOKEN=override')
    expect(await list(pick.manualSwitchId!)).toEqual({ action: 'none' })
    writeFileSync(join(home, '.env'), '')
    expect(await list(pick.manualSwitchId!)).toMatchObject({ action: 'offer', count: 1 })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
