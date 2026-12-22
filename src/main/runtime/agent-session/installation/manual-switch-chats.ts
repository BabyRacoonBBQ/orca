import { createChatOrcaSessionIdResolver } from '../../orchestration/addressing/session-lineage/canonical-orca-session-id'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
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
import {
  moveAuthority,
  moving
} from '../../../native-chat/agent-session-wire/host/structured-agent-session-account-move-transition'
import { hostCanStartRecord } from '../../../native-chat/agent-session-wire/providers/structured-agent-session-provider-support'
import { chatMoveAssignment } from '../../orchestration/workers/turn-stops/chat-worker-move'
import { structuredChatHasActiveDispatch } from '../../orchestration/terminal-authority/structured-sessions/structured-worker-custody'
import { isOwnerFiled } from '../../terminal/records/pty-audience'
import { pendingAccountMove, provenAccountId } from '../records/agent-session-account-move'
import { selectedAccountRoom } from './switch-target-hold'
import type { Pass, Pick } from './manual-switch-selection'

export async function discoverChats(pick: Pick, pass: Pass) {
  const { runtime, host, provider, current, accountId, auto, switchedAt } = pick
  const { adapter, deadline, signal, repeat } = pick
  if (!host) {
    return
  }
  const { store } = host.deps
  const revision = store.senderIdentityRevision()
  pass.valid = () => current() && revision === store.senderIdentityRevision()
  const starting = new Set(host.startingSessionIds())
  const canonical = createChatOrcaSessionIdResolver()
  const open = new Map(openUsageLimitChats(store).map((id) => [canonical(id), id]))
  const ids = [...open.values()].filter((id) => {
    const record = store.getRecord(id)
    if (
      !record ||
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
      return false
    }
    const source = provenAccountId(record)
    if (source === undefined) {
      return false
    }
    const pending = pendingAccountMove(record)
    const from =
      !host.moveSession(id)?.child && pending && pick.available.has(pending.accountId)
        ? pending.accountId
        : source
    return from !== accountId && (!repeat || !pick.available.has(from))
  })
  if (!ids.length) {
    return
  }
  if (provider === 'codex') {
    if (!runtime.getAutomaticSwitchRuntime().canNameCodex()) {
      return
    }
    const { namedAccount } =
      await import('../../../codex-accounts/runtime-home/routing/named-codex-launch-home')
    namedAccount({ codexManagedAccounts: pick.codexManagedAccounts }, accountId)
  }
  const selected = host.usageLimitContinue.selected
  const owner = (id: string) => chatMoveAssignment(runtime.openedOrchestrationDb(), id)
  const assignment = (id: string) => [owner(id)]
  const reserved = new Set<string>()
  const cuts = await selected.list(provider, switchedAt, current, assignment, {
    ids,
    reserved,
    auto: auto || repeat
  })
  const service = runtime.getUsageRateLimits()
  if (cuts.length && service && current()) {
    const room = await selectedAccountRoom(service, pick, current, adapter?.targetHold)
    const usable = (source: string | null, model?: string) => {
      const now = Date.now()
      const demand = deriveAccountQuotaDemand({ provider, model })
      return (
        current() &&
        source !== accountId &&
        adapter?.targetHold?.(accountId, demand, now) === undefined &&
        room(demand, now)
      )
    }
    const cutIds = new Set<string>()
    for (const cut of cuts) {
      if (!cut.eligible || owner(cut.id) === false || !usable(cut.source, cut.model)) {
        continue
      }
      const run = cutIds.size
        ? undefined
        : () => selected.enqueue({ provider, switchedAt, current, assignment, usable, cutIds })
      cutIds.add(cut.cutId)
      pass.rows.set(cut.id, {
        proof: [cut.cutId, cut.source, moveAuthority(store.getRecord(cut.id))],
        live: false,
        run
      })
    }
  }
  for (const id of ids) {
    if (!current()) {
      return
    }
    const record = store.getRecord(id)
    if (!record || reserved.has(id)) {
      continue
    }
    const session = host.moveSession(id)
    const writer = session?.child
    if (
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
    const worker = owner(id)
    if (worker === false) {
      continue
    }
    const cursor = session?.journal.cursor().sequence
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
        ? {
            itemId: active.item.itemId,
            turnId: active.turnId,
            userItemId,
            ...movePrompts(work)
          }
        : undefined
    const queue = session && (await captureMoveQueue(session.journal))
    if (queue && (queue.pending || queue.floor || queue.pauses.length)) {
      continue
    }
    const child = writer ? { generation: writer.generation, fence: writer.fence } : undefined
    const history = [moveAuthority(record), record.lastTurn, record.rewind]
    const proof = [history, child, worker, turn, active?.item.revision, queue]
    pass.rows.set(id, {
      proof,
      valid: () =>
        host.moveSession(id) === session &&
        session?.journal.cursor().sequence === cursor &&
        isDeepStrictEqual(worker, owner(id)) &&
        isDeepStrictEqual(moveAuthority(record), moveAuthority(store.getRecord(id))),
      live: !!writer,
      run: async () => {
        const open = () => current() && isUsageLimitChatOpen(store, id)
        if (!open() || !isDeepStrictEqual(worker, owner(id)) || host.moveSession(id) !== session) {
          return 'superseded'
        }
        const result = await host.moveAccount({
          record,
          child,
          turn,
          queue,
          accountId,
          deadline,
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
