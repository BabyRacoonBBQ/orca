import { forEachWithConcurrency } from '../../../../shared/concurrency/map-with-concurrency'
import { randomUUID } from 'node:crypto'
import type { OrcaRuntimeService as Runtime } from '../../orca-runtime'
import {
  selectionCommits,
  selectionReceipts
} from '../../../providers/accounts/host-account-mutation-queue'
import { awaitWithinDeadline } from '../../../../shared/concurrency/promise-timeout-fallback'
import { manualAccountMovesEnabled } from '../launch/structured-agent-account-route'
import { capturePick, type Pass, type Pick, type Provider } from './manual-switch-selection'
import { discoverChats } from './manual-switch-chats'
import { discoverPanes } from './manual-switch-panes'
import { loadOrchestrationDbClassIfPresent } from '../../orchestration/db/orchestration-db-class'

type Request = { provider: Provider; accountId: string | null; version: 1 } & (
  | { manualSwitchId: string }
  | { offerId: string }
)
type Answer = Awaited<ReturnType<typeof inspect>>
const none = { action: 'none' } as const
type Receipt = {
  pick: Pick
  owner?: string
  listing?: Promise<Answer>
  offer?: { id: string; keys: Set<string>; liveCount: number }
  expires: number
  timer: NodeJS.Timeout
}
const selections = new WeakMap<Runtime, Map<Provider, Receipt>>()

export function watchSelectionReceipts(runtime: Runtime, store: object) {
  const active = new Map<Provider, Receipt>()
  selections.set(runtime, active)
  selectionCommits.set(store, (provider, accountId, repeat, result) => {
    active.get(provider)?.pick.controller.abort()
    if (!result || !manualAccountMovesEnabled(provider)) {
      return
    }
    try {
      const pick = capturePick(runtime, provider, accountId, repeat)
      const timer = setTimeout(() => pick.controller.abort(), 300_000).unref()
      const receipt: Receipt = { pick, timer, expires: Date.now() + 300_000 }
      active.set(provider, receipt)
      pick.signal.onabort = () => {
        clearTimeout(receipt.timer)
        active.delete(provider)
      }
      selectionReceipts.set(result, (owner, id) => {
        if (id !== accountId || receipt.owner || !pick.current()) {
          return
        }
        receipt.owner = owner
        return pick.manualSwitchId
      })
    } catch (error) {
      console.warn('[accounts] Cannot offer an account move', error)
    }
  })
}

async function discover(pick: Pick, pass: Pass) {
  if (!pick.runtime.openedOrchestrationDb()) {
    await loadOrchestrationDbClassIfPresent({})
    pick.runtime.getExistingOrchestrationDbForReceipts()
  }
  if (!(await pick.credentials()) || !pick.current()) {
    return
  }
  await discoverChats(pick, pass)
  if (pick.current() && !pick.repeat) {
    await discoverPanes(pick, pass)
  }
}

function execute(pick: Pick, pass: Pass) {
  return forEachWithConcurrency([...pass.rows.values()], 2, async ({ run }) => {
    if (run && pick.current()) {
      await run().then(
        (result) => console.info('[accounts] Session move result', result),
        (error) => console.warn('[accounts] Session move failed', error)
      )
    }
  }).finally(pass.release)
}

async function inspect(receipt: Receipt) {
  const { pick, offer: previous } = receipt
  receipt.offer = undefined
  const pass: Pass = {
    rows: new Map(),
    accepts: (key) => !previous || previous.keys.has(key),
    deadline: previous ? Date.now() + 300_000 : receipt.expires
  }
  try {
    const scan = await awaitWithinDeadline(discover(pick, pass), pass.deadline, Date.now)
    if (!scan.ok || !pick.current() || !pass.rows.size) {
      return none
    }
    const keys = new Set(pass.rows.keys())
    const liveCount = [...pass.rows.values()].filter((row) => row.live).length
    const terminalCount = [...keys].filter((key) => key.startsWith('pane:')).length
    if (previous && (previous.liveCount || !liveCount)) {
      void execute(pick, pass).catch((error) => console.warn('[accounts] Move interrupted', error))
      pass.release = undefined
      return { action: 'admitted' } as const
    }
    const offerId = randomUUID()
    receipt.offer = { id: offerId, keys, liveCount }
    clearTimeout(receipt.timer)
    receipt.timer = setTimeout(() => pick.controller.abort(), 300_000).unref()
    receipt.expires = Date.now() + 300_000
    const counts = { count: pass.rows.size, liveCount, terminalCount }
    return { action: 'offer', offerId, accountLabel: pick.accountLabel, ...counts } as const
  } catch (error) {
    console.warn('[accounts] Cannot verify session move', error)
    return none
  } finally {
    pass.release?.()
    if (!receipt.offer) {
      receipt.listing = undefined
    }
  }
}

export async function manualSwitch(
  runtime: Runtime,
  owner: string | undefined,
  params: Request
): Promise<Answer> {
  const receipt = selections.get(runtime)?.get(params.provider)
  if (
    !owner ||
    !receipt ||
    Date.now() >= receipt.expires ||
    receipt.owner !== owner ||
    receipt.pick.accountId !== params.accountId ||
    !receipt.pick.current()
  ) {
    return none
  }
  if ('manualSwitchId' in params) {
    return receipt.pick.manualSwitchId === params.manualSwitchId
      ? (receipt.listing ??= inspect(receipt))
      : none
  }
  if (receipt.offer?.id !== params.offerId) {
    return none
  }
  clearTimeout(receipt.timer)
  receipt.expires = 0
  return (receipt.listing = inspect(receipt))
}
