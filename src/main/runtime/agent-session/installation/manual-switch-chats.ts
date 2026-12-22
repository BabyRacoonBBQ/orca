import { AGENT_SESSION_RESTART_CONTINUE_TIMEOUT_MS } from '../../../../shared/agent-session/lifecycle/resume/agent-session-restart-continue-timeout'
import { createChatOrcaSessionIdResolver } from '../../orchestration/addressing/session-lineage/canonical-orca-session-id'
import { randomUUID } from 'node:crypto'
import { createStructuredAgentSessionOperationId } from '../../../../shared/agent-session/lifecycle/operations/structured-agent-session-mutation'
import { readAgentJournalTurn } from '../../../../shared/agent-session/lifecycle/records/agent-session-turn-record'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../shared/execution-host/execution-host'
import { deriveAccountQuotaDemand } from '../../../../shared/agent-accounts/next-account-in-order'
import {
  openUsageLimitChats,
  isUsageLimitChatOpen
} from '../../../native-chat/agent-session-wire/recovery/structured-agent-session-usage-limit-disposition'
import {
  captureMoveQueue,
  movePrompts
} from '../../../native-chat/agent-session-wire/host/structured-agent-session-account-move-queue'
import { moving } from '../../../native-chat/agent-session-wire/host/structured-agent-session-account-move-transition'
import { hostCanStartRecord } from '../../../native-chat/agent-session-wire/providers/structured-agent-session-provider-support'
import { chatMoveAssignment } from '../../orchestration/workers/turn-stops/chat-worker-move'
import { structuredChatHasActiveDispatch } from '../../orchestration/terminal-authority/structured-sessions/structured-worker-custody'
import { isOwnerFiled } from '../../terminal/records/pty-audience'
import { pendingAccountMove, provenAccountId } from '../records/agent-session-account-move'
import { selectedAccountRoom } from './switch-target-hold'
import type { Pass, Pick } from './manual-switch-selection'

export async function discoverChats(pick: Pick, pass: Pass) {
  const { runtime, host, provider, current, accountId, auto, switchedAt, signal, repeat } = pick
  if (!host || (provider === 'codex' && !runtime.getAutomaticSwitchRuntime().canNameCodex())) {
    return
  }
  const { store } = host.deps
  const starting = new Set(host.startingSessionIds())
  const canonical = createChatOrcaSessionIdResolver()
  const open = new Map(openUsageLimitChats(store).map((id) => [canonical(id), id]))
  const owner = (id: string) => chatMoveAssignment(runtime.openedOrchestrationDb(), id)
  const keys = new Map<string, string>()
  const keyFor = (id: string) => {
    const record = store.getRecord(id)
    const source = record && provenAccountId(record)
    if (
      !record ||
      source === undefined ||
      record.provider !== provider ||
      record.location.executionHostId !== LOCAL_EXECUTION_HOST_ID ||
      record.location.wslDistro !== null ||
      !isOwnerFiled(record.location.workspaceId) ||
      !record.providerHandleChain.at(-1)?.handle.nativeId ||
      !hostCanStartRecord(host.deps, record) ||
      record.conversationCommand ||
      host.deps.ephemeralSession?.(id) ||
      starting.has(id)
    ) {
      return
    }
    const pending = pendingAccountMove(record)
    const from =
      !host.moveSession(id)?.child && pending && pick.hasAccount(pending.accountId)
        ? pending.accountId
        : source
    if (from === accountId || (repeat && pick.hasAccount(from))) {
      return
    }
    const worker = owner(id)
    return worker !== false && JSON.stringify([id, record.location.workspaceId, from, worker])
  }
  for (const id of open.values()) {
    const key = keyFor(id)
    if (key && pass.accepts(key)) {
      keys.set(id, key)
    }
  }
  if (!keys.size) {
    return
  }
  const selected = host.usageLimitContinue.selected
  const assignment = (id: string) => [owner(id)]
  const reserved = new Set<string>()
  const cuts = await selected.list(provider, switchedAt, current, assignment, {
    ids: [...keys.keys()],
    reserved,
    auto: auto || repeat
  })
  const usable = cuts.length && (await quotaCheck(pick))
  if (usable) {
    const cutIds = new Set<string>()
    for (const { cutId, source, eligible, id, model } of cuts) {
      if (!eligible || keyFor(id) !== keys.get(id) || !usable(source, model)) {
        continue
      }
      const run = cutIds.size
        ? undefined
        : () => selected.enqueue({ provider, switchedAt, current, assignment, usable, cutIds })
      cutIds.add(cutId)
      pass.rows.set(keys.get(id)!, { live: false, run })
    }
  }
  for (const [id, key] of keys) {
    if (!current()) {
      return
    }
    const record = store.getRecord(id)
    const session = host.moveSession(id)
    const writer = session?.child
    if (
      !record ||
      reserved.has(id) ||
      moving.has(session?.journal ?? record) ||
      session?.restartResume ||
      session?.restartSelection ||
      session?.switchCommand ||
      (writer
        ? writer.close ||
          writer.outcomeLost ||
          writer.phase !== 'ready' ||
          writer.fence !== record.lease.runtimeFence
        : record.lease.claimStatus !== 'released' || record.lease.ownerProcess)
    ) {
      continue
    }
    const work = session && (await host.currentWork(id))
    const active = work?.activeTurn()
    const userItemId = active && readAgentJournalTurn(active.item.body)?.userItemId
    if (
      (session && !work) ||
      (active && (!userItemId || !writer)) ||
      !!work?.working() !== !!active
    ) {
      continue
    }
    const turn =
      active && userItemId && work
        ? { itemId: active.item.itemId, turnId: active.turnId, userItemId, ...movePrompts(work) }
        : undefined
    const queue = session && (await captureMoveQueue(session.journal))
    if (queue && (queue.pending || queue.floor || queue.pauses.length)) {
      continue
    }
    pass.rows.set(key, {
      live: !!writer,
      run: async () => {
        const open = () => current() && isUsageLimitChatOpen(store, id)
        if (!open() || keyFor(id) !== key || host.moveSession(id) !== session) {
          return 'superseded'
        }
        const result = await host.moveAccount({
          record,
          child: writer ?? undefined,
          turn,
          queue,
          accountId,
          deadline: Date.now() + AGENT_SESSION_RESTART_CONTINUE_TIMEOUT_MS,
          signal,
          current: open,
          operationId: createStructuredAgentSessionOperationId(randomUUID),
          beginChatWorkerMove: runtime.beginChatWorkerMove,
          hasActiveWorkerDispatch: (key) =>
            structuredChatHasActiveDispatch(runtime.openedOrchestrationDb(), key),
          facts: {
            provider,
            selectedId: accountId,
            executionHostId: LOCAL_EXECUTION_HOST_ID,
            autoSwitch: auto,
            hostCredentials: true,
            availability: new Map([[accountId, 'available']])
          }
        })
        return result.outcome === 'interrupted-unconfirmed' ? 'may have continued' : result.outcome
      }
    })
  }
}

export async function quotaCheck(pick: Pick) {
  const { runtime, provider, accountId, current, adapter } = pick
  const service = runtime.getUsageRateLimits()
  if (!service || !current()) {
    return
  }
  const room = await selectedAccountRoom(service, pick, current, adapter?.targetHold)
  return (source: string | null, model?: string, group?: string) => {
    const demand = deriveAccountQuotaDemand({ provider, model, group })
    const now = Date.now()
    return (
      source !== accountId &&
      current() &&
      adapter?.targetHold?.(accountId, demand, now) === undefined &&
      room(demand, now)
    )
  }
}
