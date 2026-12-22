import { TERMINAL_LIMIT_FOLLOWUP_TIMEOUT_MS } from '../../session-lifecycle/projection/automatic-pane-move'
import { inspectManualPaneMove } from '../../session-lifecycle/projection/manual-pane-move'
import { quotaCheck } from './manual-switch-chats'
import type { Pass, Pick } from './manual-switch-selection'

export async function discoverPanes(pick: Pick, pass: Pass) {
  const { runtime, adapter, route: target, provider, current, switchedAt, auto } = pick
  const terminal = adapter?.terminal
  if (!terminal?.resumes || Date.now() >= pass.deadline) {
    return
  }
  const { paneMover: mover } = runtime.getAutomaticSwitchRuntime()
  const changed = new Set<string | null>()
  const off = runtime.watchPtyChanges((id) => changed.add(id))
  pass.release = () => {
    off()
    changed.add(null)
  }
  const inventory = await mover.holders.scan(provider, terminal, target, changed)
  const { panes, snapshot: holders } = inventory
  const { stoppedTerminals } = await import('./manual-switch-limited-agents')
  const cuts = auto ? [] : stoppedTerminals(runtime, provider, switchedAt, current, inventory)
  const stopped = new Map(cuts.map((cut) => [cut.id, cut]))
  const usable = cuts.length && (await quotaCheck(pick))
  for (const pane of panes) {
    if (!current()) {
      return
    }
    const { paneKey, session, pty } = pane
    const row = runtime.agentTransitions.latestRow(paneKey)
    const limited = () => {
      const latest = runtime.agentTransitions.latestRow(paneKey)
      return !!latest && !!terminal.limit?.(latest, Date.now())
    }
    const cut = stopped.get(paneKey)
    if (
      !session ||
      pane.agent !== provider ||
      row?.structuredHost ||
      row?.providerSessionOnly ||
      (!cut && limited())
    ) {
      continue
    }
    const result =
      cut ??
      (await inspectManualPaneMove({
        runtime,
        mover,
        terminal,
        pane,
        holders,
        target,
        deadline: pass.deadline,
        isCurrent: () => current() && !limited()
      }))
    if ('reason' in result) {
      continue
    }
    const { source, dispatchId } = result
    const db = runtime.openedOrchestrationDb()
    const generation = dispatchId && db?.getDispatchContextById(dispatchId)?.consumer_generation
    const owner = [pty.ptyId, pty.worktreeId, pty.incarnationId, source, dispatchId, generation]
    const key = `pane:${JSON.stringify([paneKey, session.id, owner])}`
    if (!pass.accepts(key)) {
      continue
    }
    if ('run' in result) {
      const allowed = () => !!usable && usable(source, result.model, result.group)
      if (result.eligible && allowed()) {
        pass.rows.set(key, { live: false, run: () => result.run(allowed) })
      }
    } else {
      const run = () => result.move(Date.now() + TERMINAL_LIMIT_FOLLOWUP_TIMEOUT_MS)
      pass.rows.set(key, { live: true, run })
    }
  }
}
