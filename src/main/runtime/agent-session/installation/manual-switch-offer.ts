import { forEachWithConcurrency } from '../../../../shared/concurrency/map-with-concurrency'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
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

type Answer =
  | { action: 'none' | 'admitted' }
  | {
      action: 'offer'
      offerId: string
      accountLabel: string
      count: number
      liveCount: number
      terminalCount: number
    }
const none: Answer = { action: 'none' }
type Receipt = {
  pick: Pick
  owner?: string
  listing?: Promise<Answer>
  offer?: { id: string; proof: Map<string, unknown> }
  consumed?: boolean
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
      const receipt: Receipt = { pick }
      active.set(provider, receipt)
      pick.signal.addEventListener(
        'abort',
        () => {
          if (active.get(provider) === receipt) {
            active.delete(provider)
          }
        },
        { once: true }
      )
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
  if (!pick.current()) {
    return
  }
  await discoverChats(pick, pass)
  if (pick.current() && !pick.repeat) {
    await discoverPanes(pick, pass)
  }
}

function execute(pick: Pick, pass: Pass) {
  return forEachWithConcurrency([...pass.rows.values()], 2, async ({ run }) => {
    if (run && pick.current() && Date.now() < pick.deadline) {
      await run().then(
        (result) => console.info('[accounts] Session move result', result),
        (error) => console.warn('[accounts] Session move failed', error)
      )
    }
  }).finally(pass.release)
}

async function inspect(receipt: Receipt, confirm: boolean): Promise<Answer> {
  const { pick } = receipt
  const pass: Pass = { rows: new Map(), release: () => {}, valid: pick.current }
  let admitted = false
  try {
    const scan = await awaitWithinDeadline(discover(pick, pass), pick.deadline, Date.now)
    if (!scan.ok || !pass.valid() || !pass.rows.size) {
      return none
    }
    const proof = new Map<string, unknown>()
    let liveCount = 0
    let terminalCount = 0
    for (const [key, row] of pass.rows) {
      proof.set(key, [row.live, row.proof])
      liveCount += Number(row.live)
      terminalCount += Number(key.startsWith('pane:'))
    }
    if (confirm) {
      if (!isDeepStrictEqual(receipt.offer?.proof, proof)) {
        return none
      }
      admitted = true
      void execute(pick, pass).catch((error) => console.warn('[accounts] Move interrupted', error))
      return { action: 'admitted' }
    }
    const offerId = randomUUID()
    receipt.offer = { id: offerId, proof }
    return {
      action: 'offer',
      offerId,
      accountLabel: pick.accountLabel,
      count: proof.size,
      liveCount,
      terminalCount
    }
  } finally {
    if (!admitted) {
      pass.release()
    }
  }
}

export function manualSwitch(
  runtime: Runtime,
  owner: string | undefined,
  params: {
    provider: Provider
    accountId: string | null
    version: 1
  } & ({ manualSwitchId: string } | { offerId: string })
): Promise<Answer> {
  const receipt = selections.get(runtime)?.get(params.provider)
  if (
    !owner ||
    !receipt ||
    receipt.consumed ||
    receipt.owner !== owner ||
    receipt.pick.accountId !== params.accountId ||
    !receipt.pick.current()
  ) {
    return Promise.resolve(none)
  }
  if ('manualSwitchId' in params) {
    if (receipt.pick.manualSwitchId !== params.manualSwitchId) {
      return Promise.resolve(none)
    }
    return (receipt.listing ??= inspect(receipt, false))
  }
  if (receipt.offer?.id !== params.offerId) {
    return Promise.resolve(none)
  }
  receipt.consumed = true
  return inspect(receipt, true)
}
