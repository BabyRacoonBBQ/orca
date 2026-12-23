import { awaitWithinDeadline } from '../../../../shared/concurrency/promise-timeout-fallback'
import { TERMINAL_LIMIT_FOLLOWUP_TIMEOUT_MS } from '../../session-lifecycle/projection/automatic-pane-move'
import { inspectManualPaneMove } from '../../session-lifecycle/projection/manual-pane-move'
import { discoverChats, quotaCheck } from './manual-switch-chats'
import type { Batch, Pick } from './manual-switch-selection'

const prefix = 'pane:'
const isPane = (id: string) => id.startsWith(prefix)

export async function discoverSessions(pick: Pick, batch: Batch, counted?: Map<string, string>) {
  const chats = counted && new Map([...counted].filter(([id]) => !isPane(id)))
  await discoverChats(pick, batch, chats)
  batch.counts = (keys) => ({ terminalCount: [...keys.keys()].filter(isPane).length })
  if (!pick.repeat && pick.current()) {
    const panes = counted && [...counted.keys()].filter(isPane).map((id) => id.slice(prefix.length))
    if (!panes || panes.length) {
      await discoverPanes(pick, batch, panes)
    }
  }
}

export async function discoverPanes(pick: Pick, batch: Batch, counted?: string[]) {
  const { runtime, adapter, route: target, provider, current } = pick
  const terminal = adapter?.terminal
  if (!terminal?.resumes || !terminal.paneForKey) {
    return
  }
  const { paneMover: mover } = runtime.getAutomaticSwitchRuntime()
  const scan = async () => {
    const changed = new Set<string | null>()
    const off = runtime.watchPtyChanges((id) => changed.add(id))
    batch.release = () => {
      off()
      changed.add(null)
    }
    const found = await awaitWithinDeadline(
      mover.holders.scan(provider, terminal, target, changed),
      Date.now() + TERMINAL_LIMIT_FOLLOWUP_TIMEOUT_MS,
      Date.now
    )
    if (found.ok) {
      return found.value
    }
    batch.release()
    batch.release = undefined
    inventory = undefined
    return undefined
  }
  let inventory: ReturnType<typeof scan> | undefined
  const read = () => (inventory ??= scan())
  const keys = counted ?? (await read())?.panes.map((pane) => pane.paneKey)
  if (!keys) {
    throw new Error('Cannot verify terminal session holders')
  }
  const limited = (key: string) => {
    const row = runtime.agentTransitions.latestRow(key)
    return !!row && !!terminal.limit?.(row, Date.now())
  }
  const chatsRunning = batch.running
  batch.running = () => chatsRunning?.() || keys.some((key) => !limited(key))
  let room: ReturnType<typeof quotaCheck> | undefined
  const inspect = async (paneKey: string, starting?: boolean) => {
    const holders = (await read())?.snapshot
    if (!holders || !current()) {
      return
    }
    const pane = terminal.paneForKey?.(paneKey)
    const row = runtime.agentTransitions.latestRow(paneKey)
    if (
      !pane?.session ||
      pane.agent !== provider ||
      row?.structuredHost ||
      row?.providerSessionOnly
    ) {
      return
    }
    const { session, pty } = pane
    const identity = (source: string | null, dispatchId: string | null) => {
      const db = runtime.openedOrchestrationDb()
      const generation = dispatchId && db?.getDispatchContextById(dispatchId)?.consumer_generation
      return JSON.stringify([
        session.id,
        pty.ptyId,
        pty.worktreeId,
        pty.incarnationId,
        source,
        dispatchId,
        generation
      ])
    }
    if (limited(paneKey)) {
      if (pick.auto && !starting) {
        return
      }
      const { stoppedTerminals } = await import('./manual-switch-limited-agents')
      const [cut] = stoppedTerminals(runtime, provider, Date.now(), current, {
        panes: [pane],
        snapshot: holders
      })
      if (!cut?.eligible) {
        return
      }
      const key = identity(cut.source, cut.dispatchId)
      if (pick.auto) {
        return {
          key,
          live: false,
          run: async () => runtime.reconcileHydratedTerminalLimit(paneKey)
        }
      }
      const usable = await (room ??= quotaCheck(pick))
      const allowed = () => !!usable && usable(cut.source, cut.model, cut.group)
      if (allowed()) {
        return { key, live: false, run: () => cut.run(allowed) }
      }
      return
    }
    const move = await inspectManualPaneMove({
      runtime,
      mover,
      terminal,
      pane,
      holders,
      target,
      deadline: Date.now() + TERMINAL_LIMIT_FOLLOWUP_TIMEOUT_MS,
      isCurrent: () => (starting ? pick.running() : current()) && !limited(paneKey)
    })
    if ('reason' in move) {
      return
    }
    return { key: identity(move.source, move.dispatchId), live: true, run: move.move }
  }
  for (const key of keys) {
    batch.rows.set(prefix + key, (starting) => inspect(key, starting))
  }
}
