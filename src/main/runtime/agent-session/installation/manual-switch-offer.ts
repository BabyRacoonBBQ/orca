import { awaitWithinDeadline } from '../../../../shared/concurrency/promise-timeout-fallback'
import { randomUUID } from 'node:crypto'
import type { OrcaRuntimeService as Runtime } from '../../orca-runtime'
import {
  selectionCommits,
  selectionReceipts
} from '../../../providers/accounts/host-account-mutation-queue'
import { manualAccountMovesEnabled } from '../launch/structured-agent-account-route'
import { capturePick, type Batch, type Pick, type Provider } from './manual-switch-selection'
import type { discoverChats } from './manual-switch-chats'
import { loadOrchestrationDbClassIfPresent } from '../../orchestration/db/orchestration-db-class'

type Request = { provider: Provider; accountId: string | null; version: 1 } & (
  | { manualSwitchId: string }
  | { offerId: string }
)
type Answer = Awaited<ReturnType<typeof inspect>>
const none = { action: 'none' } as const
type Receipt = {
  pick: Pick
  sessions: typeof discoverChats
  owner?: string
  listing?: Promise<Answer>
  offer?: { id: string; keys: Map<string, string>; liveCount: number }
  expires: number
  timer: NodeJS.Timeout
}
const selections = new WeakMap<Runtime, Map<Provider, Receipt>>()

export function watchSelectionReceipts(
  runtime: Runtime,
  store: object,
  sessions: typeof discoverChats
) {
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
      const receipt: Receipt = { pick, sessions, timer, expires: Date.now() + 300_000 }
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

function execute(pick: Pick, batch: Batch, keys: Map<string, string>) {
  const started = Promise.withResolvers<boolean>()
  const queue = [...batch.rows]
  const count = queue.length
  let next = 0
  async function worker() {
    while (next < queue.length) {
      const index = next++
      const [id, inspect] = queue[index]
      try {
        const row = pick.current() && (await inspect())
        if (!row || row.key !== keys.get(id) || !pick.current()) {
          continue
        }
        if (row.run) {
          started.resolve(true)
          const result = await row.run()
          console.info('[accounts] Session move result', result)
          if (result !== 'send-in-progress') {
            continue
          }
        }
        if (index < count) {
          queue.push([id, inspect])
        }
      } catch (error) {
        console.warn('[accounts] Session move failed', error)
      }
    }
  }
  void Promise.all([worker(), worker()]).finally(() => {
    started.resolve(false)
    batch.release?.()
  })
  return started.promise
}

async function discover({ pick, sessions }: Receipt, batch: Batch, previous: Receipt['offer']) {
  const { runtime } = pick
  if (!runtime.openedOrchestrationDb()) {
    await loadOrchestrationDbClassIfPresent({})
    runtime.getExistingOrchestrationDbForReceipts()
  }
  if (!(await pick.credentials()) || !pick.current()) {
    return
  }
  await sessions(pick, batch, previous?.keys)
  if (previous && (previous.liveCount || !batch.running?.())) {
    return { keys: previous.keys, liveCount: 0 }
  }
  const keys = new Map<string, string>()
  let liveCount = 0
  for (const [id, check] of batch.rows) {
    if (!pick.current()) {
      return
    }
    const row = await check()
    if (row && (!previous || previous.keys.get(id) === row.key)) {
      keys.set(id, row.key)
      liveCount += Number(row.live)
    }
  }
  return { keys, liveCount }
}

async function inspect(receipt: Receipt) {
  const { pick, offer: previous } = receipt
  const batch: Batch = { rows: new Map() }
  const listing = receipt.listing
  receipt.offer = undefined
  if (previous) {
    clearTimeout(receipt.timer)
    receipt.timer = setTimeout(() => pick.controller.abort(), 300_000).unref()
  }
  const deadline = previous ? Date.now() + 300_000 : receipt.expires
  let executing = false
  try {
    const scan = await awaitWithinDeadline(discover(receipt, batch, previous), deadline, Date.now)
    if (!scan.ok || !scan.value?.keys.size || !pick.current()) {
      return none
    }
    const { keys, liveCount } = scan.value
    if (previous && !liveCount) {
      executing = true
      const start = await awaitWithinDeadline(execute(pick, batch, keys), deadline, Date.now)
      if (!start.ok || !start.value) {
        return none
      }
      clearTimeout(receipt.timer)
      receipt.expires = 0
      return { action: 'admitted' } as const
    }
    const offerId = randomUUID()
    receipt.offer = { id: offerId, keys, liveCount }
    clearTimeout(receipt.timer)
    receipt.timer = setTimeout(() => pick.controller.abort(), 300_000).unref()
    receipt.expires = Date.now() + 300_000
    const counts = { count: keys.size, liveCount, ...batch.counts?.(keys) }
    return { action: 'offer', offerId, accountLabel: pick.accountLabel, ...counts } as const
  } finally {
    if (!executing) {
      batch.release?.()
    }
    if (!receipt.offer && receipt.expires) {
      receipt.offer = previous
      receipt.listing = previous ? listing : undefined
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
  return (receipt.listing = inspect(receipt))
}
