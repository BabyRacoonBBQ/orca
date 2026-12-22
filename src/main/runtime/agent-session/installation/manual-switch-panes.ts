import { inspectManualPaneMove } from '../../session-lifecycle/projection/manual-pane-move'
import { scanAutomaticPaneHolders } from '../../session-lifecycle/projection/automatic-pane-holders'
import type { Pass, Pick } from './manual-switch-selection'

export async function discoverPanes(pick: Pick, pass: Pass) {
  const { runtime, adapter, route: target, provider, current, deadline } = pick
  const terminal = adapter?.terminal
  if (!terminal?.resumes || Date.now() >= deadline) {
    return
  }
  const { paneMover: mover } = runtime.getAutomaticSwitchRuntime()
  const changed = new Set<string | null>()
  pass.release = runtime.watchPtyChanges((id) => changed.add(id))
  const valid = pass.valid
  pass.valid = () => valid() && !changed.size
  const { panes, snapshot: holders } = await scanAutomaticPaneHolders(terminal, target)
  for (const pane of panes) {
    if (!pass.valid()) {
      return
    }
    const { paneKey, session, pty } = pane
    const row = runtime.agentTransitions.latestRow(paneKey)
    const limited = () => {
      const latest = runtime.agentTransitions.latestRow(paneKey)
      return !!latest && !!terminal.limit?.(latest, Date.now())
    }
    if (
      !session ||
      pane.agent !== provider ||
      row?.structuredHost ||
      row?.providerSessionOnly ||
      limited()
    ) {
      continue
    }
    const result = await inspectManualPaneMove({
      runtime,
      mover,
      terminal,
      pane,
      holders,
      target,
      deadline,
      isCurrent: () => current() && !limited()
    })
    if ('reason' in result) {
      continue
    }
    const dispatch =
      result.dispatchId &&
      runtime.openedOrchestrationDb()?.getDispatchContextById(result.dispatchId)
    const { source, incarnationId, dispatchId, busy } = result
    const worker = [dispatchId, dispatch && dispatch.consumer_generation]
    const identity = [pty.ptyId, pty.worktreeId, session, source, incarnationId]
    pass.rows.set(`pane:${paneKey}`, {
      live: true,
      proof: [identity, worker, busy, row?.stateStartedAt],
      run: async () => {
        if (limited() || changed.has(null) || changed.has(pty.ptyId)) {
          return 'superseded'
        }
        const moved = await result.move()
        const { stage, prompt, reason } = moved
        return { stage, prompt, reason, kept: stage === 'moved' && moved.keptOldAccount }
      }
    })
  }
}
