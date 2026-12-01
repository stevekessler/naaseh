import { catchUpFinanceChanges } from './finance-pull.js';
import { invalidateFinanceForAccessRevocation } from './finance-delivery.js';
import { commitFinanceReplayOutcome } from '../db/finance-repository.js';
import { readOrdinaryConflict } from './finance-conflict-access.js';
import type { EntityType, StackConflictReason, Task, VectorCursor } from '@naaseh/domain';
import { readFinanceReplayIntent } from './finance-sync.js';
import { financeRequest } from '../features/finance/finance-client.js';
import {
  attachmentSchema,
  copyJobSchema,
  completionEventSchema,
  deletionJobSchema,
  directoryItemSchema,
  isSupportedEntityType,
  listItemSchema,
  listSchema,
  projectSchema,
  categorySchema,
  nextRetryDelay,
  personalStackOperationSchema,
  taskTimerSchema,
  taskSchema,
} from '@naaseh/domain';
import { db, type StoredMutation } from '../db/database.js';
import {
  commitPull,
  commitEnhancedPull,
  durableBacklogSnapshot,
  groupSequentialMutations,
  mergeCursor,
} from '../db/outbox.js';
import { readCursor } from '../db/sync-cursor.js';
import {
  decryptLocalValue,
  decryptMutation,
  encryptLocalValue,
  markRevisionSynced,
  readLocalTaskSnapshot,
  tasksToEncryptedRecords,
} from '../db/task-repository.js';
import { getClientId } from '../db/client-id.js';
import { listReviewConflicts, readConflictDisplayContext } from './conflict-review.js';
import { listLocalLists } from '../db/list-repository.js';
import {
  acknowledgeLocalStackOperation,
  applyOwnerStackChange,
  conflictLocalStackOperation,
  initializeLocalStack,
  listLocalStacks,
  listPendingStackOperations,
  localStackScopeKey,
  readLocalStack,
  reorderLocalStack,
  resolveLocalStackConflict,
  type LocalStackMove,
  type LocalStackScope,
} from '../db/personal-stack-repository.js';
import { readCanonicalStack } from '../features/stacks/stack-client.js';
import { conflictLocalTaskTimer, purgeLocalTaskTimer } from '../db/task-timer-repository.js';
export type SyncState = 'offline' | 'idle' | 'syncing' | 'error';
type MutationResult = {
  mutationId: string;
  status: 'applied' | 'duplicate' | 'alreadyApplied' | 'conflict' | 'rejected' | 'retry';
  operationId?: string;
  version?: number;
  reason?: StackConflictReason;
  currentVersion?: number;
  problem?: {
    reason?: StackConflictReason;
    currentVersion?: number;
    code?: string;
    message?: string;
    correlationId?: string;
  };
  current?: Task;
};

const serializedScopes = new Map<string, Promise<void>>();

async function serializeScope<T>(scopeKey: string, action: () => Promise<T>): Promise<T> {
  const previous = serializedScopes.get(scopeKey) ?? Promise.resolve();
  const result = previous.catch(() => undefined).then(action);
  const settled = result.then(
    () => undefined,
    () => undefined,
  );
  serializedScopes.set(scopeKey, settled);
  try {
    return await result;
  } finally {
    if (serializedScopes.get(scopeKey) === settled) serializedScopes.delete(scopeKey);
  }
}

export async function queuePersonalStackReorder(input: {
  ownerId: string;
  scope: LocalStackScope;
  move: LocalStackMove;
  baseVersion?: number;
  sourceClientId?: string;
}) {
  const scopeKey = localStackScopeKey(input.ownerId, input.scope);
  return serializeScope(scopeKey, async () => {
    const current = await readLocalStack(input.ownerId, input.scope);
    if (!current) throw new Error('Personal stack is unavailable.');
    return reorderLocalStack({
      ownerId: input.ownerId,
      scope: input.scope,
      baseVersion: input.baseVersion ?? current.version,
      sourceClientId: input.sourceClientId ?? (await getClientId()),
      move: input.move,
    });
  });
}

export const queueStackReorder = queuePersonalStackReorder;
export function classifyMutationResults(results: MutationResult[]) {
  return {
    completed: results
      .filter((item) => ['applied', 'duplicate', 'alreadyApplied'].includes(item.status))
      .map((item) => item.mutationId),
    conflicts: results.filter((item) => item.status === 'conflict').map((item) => item.mutationId),
    remaining: results
      .filter((item) => item.status === 'rejected' || item.status === 'retry')
      .map((item) => item.mutationId),
  };
}
export const syncHttpError = (operation: string, status: number) =>
  new Error(`${operation} failed (${status}); pending changes remain safely stored.`);

export async function syncHttpResponseError(operation: string, response: Response) {
  const problem = (await response.json().catch(() => ({}))) as {
    message?: unknown;
    correlationId?: unknown;
  };
  const message = typeof problem.message === 'string' ? problem.message.trim() : '';
  const correlationId =
    typeof problem.correlationId === 'string' ? problem.correlationId.trim() : '';
  const detail = message ? ` ${message}` : '';
  const reference = correlationId ? ` Reference: ${correlationId}.` : '';
  return new Error(
    `${operation} failed (${response.status}).${detail}${reference} Pending changes remain safely stored.`,
  );
}

export function shouldBootstrapTaskSnapshot(
  taskCount: number,
  pendingCount: number,
  bootstrapComplete: boolean,
) {
  return taskCount === 0 && (!bootstrapComplete || pendingCount > 0);
}

export const shouldBootstrapOrganizationSnapshot = (
  lastHydratedAt: string | undefined,
  now = Date.now(),
  refreshAfterMs = 60_000,
) => {
  const hydratedAt = Date.parse(lastHydratedAt ?? '');
  return !Number.isFinite(hydratedAt) || now - hydratedAt >= refreshAfterMs;
};
export const shouldBootstrapListSnapshot = (
  lastHydratedAt: string | undefined,
  now = Date.now(),
  refreshAfterMs = 60_000,
) => shouldBootstrapOrganizationSnapshot(lastHydratedAt, now, refreshAfterMs);

export const shouldRefreshTaskSnapshot = (
  lastHydratedAt: string | undefined,
  now = Date.now(),
  refreshAfterMs = 60_000,
) => shouldBootstrapOrganizationSnapshot(lastHydratedAt, now, refreshAfterMs);

const needsCsvReview = (item: Pick<StoredMutation, 'entityType' | 'operation'>) =>
  item.entityType === 'financeTransaction' && item.operation === 'commitCsvChunk';

const automaticOutbox = () => db.outbox.filter((item) => !needsCsvReview(item));

const fetchOrdinaryBootstrap = () =>
  fetch('/api/v1/sync/bootstrap', {
    credentials: 'include',
    headers: { 'x-naaseh-sync-bootstrap': 'ordinary' },
  });

async function recoverMissingSnapshots(): Promise<void> {
  const [
    snapshot,
    bootstrapState,
    taskRefreshState,
    organizationBootstrapState,
    listBootstrapState,
    pendingCount,
  ] = await Promise.all([
    readLocalTaskSnapshot(),
    db.settings.get('task-snapshot-bootstrapped'),
    db.settings.get('task-snapshot-refreshed-at-v1'),
    db.settings.get('organization-snapshot-bootstrapped-v1'),
    db.settings.get('list-snapshot-bootstrapped-v1'),
    automaticOutbox().count(),
  ]);
  const shouldRecoverTasks =
    snapshot.unreadable.length ||
    shouldBootstrapTaskSnapshot(
      snapshot.tasks.length,
      pendingCount,
      bootstrapState?.value === 'true',
    ) ||
    shouldRefreshTaskSnapshot(taskRefreshState?.value);
  const shouldRecoverOrganization = shouldBootstrapOrganizationSnapshot(
    organizationBootstrapState?.value,
  );
  const shouldRecoverLists = shouldBootstrapListSnapshot(listBootstrapState?.value);
  if (shouldRecoverTasks || shouldRecoverOrganization || shouldRecoverLists) {
    const response = await fetchOrdinaryBootstrap();
    if (!response.ok) throw await syncHttpResponseError('Synchronization bootstrap', response);
    const body = (await response.json()) as {
      tasks?: unknown[];
      taskTimer?: unknown;
      categories?: unknown[];
      projects?: unknown[];
      lists?: unknown[];
      listItems?: unknown[];
    };
    const cachedTasks = new Map(snapshot.tasks.map((task) => [task.id, task]));
    const serverTasks = new Map<string, Task>();
    if (shouldRecoverTasks) {
      for (const value of body.tasks ?? []) {
        const task = taskSchema.parse(value);
        serverTasks.set(task.id, task);
      }
    }
    const records = shouldRecoverTasks
      ? await tasksToEncryptedRecords(
          [...serverTasks.values()].filter((task) => {
            const cached = cachedTasks.get(task.id);
            return !cached || JSON.stringify(cached) !== JSON.stringify(task);
          }),
        )
      : [];
    const organizationSnapshotAvailable =
      Array.isArray(body.categories) && Array.isArray(body.projects);
    const categoryRecords =
      shouldRecoverOrganization && organizationSnapshotAvailable
        ? await Promise.all(
            body.categories!.map(async (value) => {
              const category = categorySchema.parse(value);
              return {
                id: category.id,
                lifecycle: category.lifecycle ?? (category.archived ? 'archived' : 'active'),
                updatedAt: category.updatedAt ?? String(category.version),
                value: await encryptLocalValue('category', category.id, category),
              };
            }),
          )
        : [];
    const projectRecords =
      shouldRecoverOrganization && organizationSnapshotAvailable
        ? await Promise.all(
            body.projects!.map(async (value) => {
              const project = projectSchema.parse(value);
              return {
                id: project.id,
                categoryId: project.categoryId,
                lifecycle: project.lifecycle,
                updatedAt: project.updatedAt,
                value: await encryptLocalValue('project', project.id, project),
              };
            }),
          )
        : [];
    const listSnapshotAvailable = Array.isArray(body.lists) && Array.isArray(body.listItems);
    const listRecords =
      shouldRecoverLists && listSnapshotAvailable
        ? await Promise.all(
            body.lists!.map(async (value) => {
              const list = listSchema.parse(value);
              return {
                id: list.id,
                ...(list.projectId ? { projectId: list.projectId } : {}),
                lifecycle: list.lifecycle ?? list.status,
                urgency: list.urgency,
                updatedAt: list.updatedAt,
                value: await encryptLocalValue('list', list.id, list),
              };
            }),
          )
        : [];
    const listItemRecords =
      shouldRecoverLists && listSnapshotAvailable
        ? await Promise.all(
            body.listItems!.map(async (value) => {
              const item = listItemSchema.parse(value);
              return {
                id: item.id,
                taskId: item.listId,
                updatedAt: item.updatedAt,
                value: await encryptLocalValue('listItem', item.id, item),
              };
            }),
          )
        : [];
    const timer = body.taskTimer ? taskTimerSchema.parse(body.taskTimer) : undefined;
    const timerRecord = timer
      ? {
          id: timer.ownerId,
          ownerId: timer.ownerId,
          taskId: timer.taskId,
          updatedAt: timer.updatedAt,
          value: await encryptLocalValue('taskTimer', timer.ownerId, timer),
        }
      : undefined;
    await db.transaction(
      'rw',
      [
        db.secureTasks,
        db.secureTaskTimers,
        db.secureCategories,
        db.secureProjects,
        db.secureLists,
        db.secureListItems,
        db.outbox,
        db.settings,
      ],
      async () => {
        const pending = await db.outbox.toArray();
        const protectedTasks = new Set(
          pending.filter((item) => item.entityType === 'task').map((item) => item.entityId),
        );
        const protectedCategories = new Set(
          pending.filter((item) => item.entityType === 'category').map((item) => item.entityId),
        );
        const protectedProjects = new Set(
          pending.filter((item) => item.entityType === 'project').map((item) => item.entityId),
        );
        const protectedLists = new Set(
          pending.filter((item) => item.entityType === 'list').map((item) => item.entityId),
        );
        const protectedListItems = new Set(
          pending.filter((item) => item.entityType === 'listItem').map((item) => item.entityId),
        );
        const unreadable = new Map(snapshot.unreadable.map((record) => [record.id, record]));
        const writes = new Map(
          records.filter((record) => !protectedTasks.has(record.id)).map((row) => [row.id, row]),
        );
        const repairs = [...unreadable.keys()].filter((id) => writes.has(id));
        const previous = repairs.length ? await db.secureTasks.bulkGet(repairs) : [];
        for (const existing of previous) {
          if (!existing) continue;
          const broken = unreadable.get(existing.id)!;
          // Recheck inside the transaction so a concurrent local save wins.
          if (
            existing.value.ciphertext !== broken.value.ciphertext ||
            existing.value.iv !== broken.value.iv
          ) {
            writes.delete(existing.id);
            continue;
          }
          await db.settings.put({
            key: `task-recovery:${existing.id}:${existing.value.iv}`,
            value: JSON.stringify(existing),
          });
        }
        if (writes.size) await db.secureTasks.bulkPut([...writes.values()]);
        for (const record of categoryRecords) {
          if (!protectedCategories.has(record.id)) await db.secureCategories.put(record);
        }
        for (const record of projectRecords) {
          if (!protectedProjects.has(record.id)) await db.secureProjects.put(record);
        }
        for (const record of listRecords) {
          if (!protectedLists.has(record.id)) await db.secureLists.put(record);
        }
        for (const record of listItemRecords) {
          if (!protectedListItems.has(record.id)) await db.secureListItems.put(record);
        }
        if (
          timerRecord &&
          !pending.some((item) => item.entityType === 'taskTimer') &&
          !(await db.secureTaskTimers.count())
        )
          await db.secureTaskTimers.put(timerRecord);
        if (!protectedTasks.size)
          await db.settings.put({ key: 'task-snapshot-bootstrapped', value: 'true' });
        if (shouldRecoverTasks)
          await db.settings.put({
            key: 'task-snapshot-refreshed-at-v1',
            value: new Date().toISOString(),
          });
        if (shouldRecoverOrganization && organizationSnapshotAvailable)
          await db.settings.put({
            key: 'organization-snapshot-bootstrapped-v1',
            value: new Date().toISOString(),
          });
        if (shouldRecoverLists && listSnapshotAvailable)
          await db.settings.put({
            key: 'list-snapshot-bootstrapped-v1',
            value: new Date().toISOString(),
          });
      },
    );
  }
}
async function pushMutation(
  csrfToken: string,
  mutation: Awaited<ReturnType<typeof decryptMutation>>,
  backlog: { depth: number; oldestAgeSeconds: number } | undefined,
  signal?: AbortSignal,
) {
  const clientId = await getClientId();
  const isStackMutation = mutation.entityType === ('personalStackOperation' as string);
  const isTimerMutation = mutation.entityType === 'taskTimer';
  const isJournalMutation = ['journalEntry', 'journalProfile'].includes(mutation.entityType);
  const isCrisisPlanMutation = mutation.entityType === ('crisisPlan' as string);
  const isFinanceMutation = mutation.entityType.startsWith('finance');
  const wireMutation = {
    id: mutation.id,
    entityId: mutation.entityId,
    entityType: mutation.entityType,
    operation: mutation.operation,
    baseVersion: mutation.baseVersion,
    payload: mutation.payload,
    createdAt: mutation.createdAt,
    attempts: mutation.attempts,
  };
  const requestBody = JSON.stringify({
    contractVersion: isFinanceMutation
      ? 8
      : isCrisisPlanMutation
        ? 6
        : isTimerMutation || isJournalMutation
          ? 5
          : ['project', 'completionEvent', 'deletionJob'].includes(mutation.entityType)
            ? 3
            : isStackMutation
              ? 4
              : ['task', 'category', 'group'].includes(mutation.entityType)
                ? 1
                : 2,
    mutations: [wireMutation],
    ...(isStackMutation ? {} : { backlog }),
  });
  if (isFinanceMutation) {
    const response = await financeRequest<{ results: MutationResult[] }>('/sync/push', {
      method: 'POST',
      csrfToken,
      headers: { 'x-client-id': clientId },
      body: requestBody,
      ...(signal ? { signal } : {}),
    });
    const result =
      Array.isArray(response?.results) && response.results.length === 1
        ? response.results[0]
        : undefined;
    if (result?.mutationId !== mutation.id)
      throw new Error(
        'Finance synchronization did not confirm this change. Your change remains saved on this device.',
      );
    return result;
  }
  const response = await fetch('/api/v1/sync/push', {
    method: 'POST',
    credentials: 'include',
    headers: {
      'content-type': 'application/json',
      'x-csrf-token': csrfToken,
      'x-client-id': clientId,
    },
    body: requestBody,
  });
  if (!response.ok) throw await syncHttpResponseError('Synchronization push', response);
  const body = (await response.json()) as { results: MutationResult[] };
  return body.results[0];
}
export async function drainOutbox(csrfToken: string): Promise<void> {
  if (!navigator.onLine) return;
  const stored = await db.outbox.orderBy('createdAt').toArray();
  if (!stored.length) return;
  const blockedCategoryIds = new Set(
    (await listReviewConflicts())
      .filter((conflict) => conflict.mutation?.entityType === 'category')
      .map((conflict) => conflict.mutation!.entityId),
  );
  let firstError: unknown;
  for (const queue of groupSequentialMutations(stored)) {
    for (const item of queue) {
      try {
        if (needsCsvReview(item)) continue;
        if (item.entityType.startsWith('finance')) {
          if (
            item.financeDependencyId &&
            ((await db.outbox.get(item.financeDependencyId)) ||
              (await db.secureConflicts.get(item.financeDependencyId)))
          )
            continue;
          const attempted = await readFinanceReplayIntent(item.entityType, async (signal) => {
            if (!signal) throw new Error('Unlock Finance to continue.');
            const mutation = await decryptMutation(item);
            const result = await pushMutation(
              csrfToken,
              mutation,
              await durableBacklogSnapshot(),
              signal,
            );
            if (!result) throw new Error('Synchronization returned no mutation result.');
            if (['applied', 'duplicate', 'alreadyApplied'].includes(result.status)) {
              if (
                result.version === undefined ||
                !Number.isSafeInteger(result.version) ||
                result.version <= item.baseVersion
              )
                throw new Error(
                  'Finance synchronization did not confirm this version. Your change remains saved on this device.',
                );
              await commitFinanceReplayOutcome({ expected: item, signal });
            } else if (result.status === 'conflict' || result.status === 'rejected') {
              const value = await encryptLocalValue('conflict', item.id, { mutation, result });
              await commitFinanceReplayOutcome({
                expected: item,
                signal,
                conflict: {
                  id: item.id,
                  entityType: item.entityType,
                  updatedAt: new Date().toISOString(),
                  value,
                },
              });
            } else {
              throw new Error(
                'Finance synchronization needs attention. Your change remains saved on this device.',
              );
            }
            return true;
          });
          if (!attempted) break;
          continue;
        }
        const mutation = await readFinanceReplayIntent(item.entityType, () =>
          decryptMutation(item),
        );
        if (!mutation) break; // Keep this Finance queue encrypted; unrelated queues may progress.
        if (item.entityType === 'project') {
          const payload = mutation.payload as { categoryId?: string };
          const localProject = await db.secureProjects.get(item.entityId);
          const categoryId =
            payload.categoryId ??
            (localProject
              ? (
                  await decryptLocalValue<{ categoryId: string }>(
                    'project',
                    localProject.id,
                    localProject.value,
                  )
                ).categoryId
              : undefined);
          if (
            categoryId &&
            (blockedCategoryIds.has(categoryId) ||
              (await db.outbox.where('entityId').equals(categoryId).count()))
          )
            continue; // The parent category must be accepted first.
        }
        const result = await pushMutation(csrfToken, mutation, await durableBacklogSnapshot());
        if (!result) throw new Error('Synchronization returned no mutation result.');
        const isStackMutation = (item.entityType as string) === 'personalStackOperation';
        if (['applied', 'duplicate', 'alreadyApplied'].includes(result.status)) {
          if (isStackMutation) {
            await acknowledgeLocalStackOperation({
              mutationId: item.id,
              status: result.status as 'applied' | 'alreadyApplied' | 'duplicate',
              ...(result.operationId ? { operationId: result.operationId } : {}),
              ...(result.version === undefined ? {} : { version: result.version }),
            });
          } else {
            await markRevisionSynced(item.id, result.status === 'applied' ? 'applied' : 'replayed');
            await db.outbox.delete(item.id);
          }
          continue;
        }
        if (result.status === 'conflict' || result.status === 'rejected') {
          if (item.entityType === 'category') blockedCategoryIds.add(item.entityId);
          if (isStackMutation) {
            const reason = result.reason ?? result.problem?.reason ?? 'version_mismatch';
            const conflict = await conflictLocalStackOperation({
              mutationId: item.id,
              reason,
              currentVersion:
                result.currentVersion ??
                result.problem?.currentVersion ??
                result.version ??
                item.baseVersion,
            });
            if (
              conflict?.move.kind === 'simple_move' &&
              reason === 'version_mismatch' &&
              conflict.currentVersion > conflict.baseVersion
            )
              await resolveLocalStackConflict(conflict.id, 'reapply');
          } else if (item.entityType === 'taskTimer') {
            await conflictLocalTaskTimer({
              ownerId: item.entityId,
              mutationId: item.id,
              reason:
                result.reason === 'authorization_changed'
                  ? 'authorization_changed'
                  : 'version_mismatch',
              command: mutation.payload as import('@naaseh/domain').TaskTimerCommand,
            });
          } else {
            const display = await readConflictDisplayContext(mutation);
            const value = await encryptLocalValue('conflict', item.id, {
              mutation,
              ...(display ? { display } : {}),
              result:
                result.status === 'rejected'
                  ? { ...result, reason: result.reason ?? 'validation_failed' }
                  : result,
            });
            await db.transaction('rw', db.secureConflicts, db.outbox, async () => {
              await db.secureConflicts.put({
                id: item.id,
                entityType: item.entityType,
                updatedAt: new Date().toISOString(),
                value,
              });
              await db.outbox.delete(item.id);
            });
          }
          continue;
        }
        throw new Error(
          `The server could not sync a saved ${item.entityType} change. Your change remains saved on this device.${result.problem?.message ? ` ${result.problem.message}` : ''}${result.problem?.correlationId ? ` Reference: ${result.problem.correlationId}` : ''}`,
        );
      } catch (error) {
        firstError ??= error;
        break; // Keep this entity ordered; unrelated queues may still synchronize.
      }
    }
  }
  if (firstError) throw firstError;
}
export function cursorAdvanced(current: VectorCursor, next: VectorCursor): boolean {
  return Object.entries(next).some(([feed, sequence]) => sequence > (current[feed] ?? 0));
}

export async function pullChanges(): Promise<boolean> {
  if (!navigator.onLine) return false;
  return (await pullOrdinaryPage()).advanced;
}

async function pullOrdinaryPage() {
  const current = await readCursor();
  const response = await fetch('/api/v1/sync/pull', {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ contractVersion: 8, cursor: current, deliverFinance: false }),
  });
  if (!response.ok) throw await syncHttpResponseError('Synchronization pull', response);
  const body = (await response.json()) as {
    changes: Array<{
      audience?: string;
      entityType?: string;
      entityId: string;
      operation: 'upsert' | 'tombstone';
      payload?: unknown;
      changedAt?: string;
    }>;
    cursor: VectorCursor;
    ordinaryHasMore?: boolean;
  };
  const cursor = mergeCursor(current, body.cursor);
  const advanced = cursorAdvanced(current, cursor);
  if (body.ordinaryHasMore === true && !advanced)
    throw new Error('Synchronization did not advance safely.');

  const tasks: Task[] = [];
  const tombstones = [];
  const enhanced = [];
  const revocations: { groupId: string; listIds: string[] }[] = [];
  const refreshedStackScopes = new Set<string>();
  const parsers: Partial<Record<EntityType, { parse(value: unknown): unknown }>> = {
    list: listSchema,
    listItem: listItemSchema,
    directoryItem: directoryItemSchema,
    attachment: attachmentSchema,
    copyJob: copyJobSchema,
    project: projectSchema,
    category: categorySchema,
    completionEvent: completionEventSchema,
    deletionJob: deletionJobSchema,
    taskTimer: taskTimerSchema,
  };
  for (const change of body.changes) {
    const entityType = change.entityType ?? 'task';
    // Finance hydration and acknowledgement belong to their protected independent lane.
    if (entityType.startsWith('finance')) continue;
    if (entityType === 'personalStackOperation') {
      if (change.operation !== 'upsert') {
        throw new Error('Personal stack operations cannot be tombstoned.');
      }
      const pointer = change.payload as {
        operationId?: unknown;
        scope?: unknown;
        projectId?: unknown;
      } | null;
      if (
        pointer &&
        typeof pointer === 'object' &&
        typeof pointer.operationId === 'string' &&
        !('id' in pointer)
      ) {
        if (pointer.operationId !== change.entityId)
          throw new Error('Personal stack operation feed identity does not match its envelope.');
        if (!change.audience?.startsWith('OWNER#'))
          throw new Error('Personal stack operation feed has no owner audience.');
        const ownerId = change.audience.slice('OWNER#'.length);
        const localStacks = (await listLocalStacks()).filter((stack) => stack.ownerId === ownerId);
        const affected = localStacks.filter((stack) => {
          if (pointer.scope === 'overall') return stack.scope.scopeType === 'overall';
          if (pointer.scope === 'project' && typeof pointer.projectId === 'string')
            return stack.scope.scopeType === 'project' && stack.scope.scopeId === pointer.projectId;
          // Legacy feed pointers did not include scope metadata. Refresh every
          // initialized owner stack so those records can be consumed safely.
          return true;
        });
        for (const stack of affected) {
          const scopeKey = localStackScopeKey(stack.ownerId, stack.scope);
          if (refreshedStackScopes.has(scopeKey)) continue;
          const pending = await listPendingStackOperations(stack.ownerId);
          if (pending.some((operation) => operation.scopeKey === scopeKey)) continue;
          await serializeScope(scopeKey, async () => {
            const canonical = await readCanonicalStack(stack.scope);
            if (canonical.version < stack.version) return;
            await initializeLocalStack({
              ownerId: stack.ownerId,
              scope: stack.scope,
              version: canonical.version,
              work: canonical.work,
            });
          });
          refreshedStackScopes.add(scopeKey);
        }
        continue;
      }
      const operation = personalStackOperationSchema.parse(change.payload);
      if (operation.id !== change.entityId) {
        throw new Error('Personal stack operation feed identity does not match its envelope.');
      }
      const scope: LocalStackScope =
        operation.scopeType === 'project'
          ? { scopeType: 'project', scopeId: operation.scopeId! }
          : { scopeType: 'overall' };
      const commonChange = {
        id: operation.id,
        mutationId: operation.mutationId,
        userId: operation.userId,
        scopeType: operation.scopeType,
        ...(operation.scopeId ? { scopeId: operation.scopeId } : {}),
        baseVersion: operation.baseVersion,
        version: operation.version,
        sourceClientId: operation.sourceClientId,
        acceptedAt: operation.acceptedAt,
      };
      const ownerChange =
        operation.kind === 'filtered_permutation'
          ? {
              ...commonChange,
              kind: operation.kind,
              movedWork: operation.movedWork,
              destinationIndex: operation.destinationIndex,
              affectedWork: operation.affectedWork,
              filterBasis: operation.filterBasis,
            }
          : {
              ...commonChange,
              kind: operation.kind,
              movedWork: operation.movedWork,
              ...(operation.beforeWork ? { beforeWork: operation.beforeWork } : {}),
              ...(operation.afterWork ? { afterWork: operation.afterWork } : {}),
            };
      await serializeScope(localStackScopeKey(operation.userId, scope), () =>
        applyOwnerStackChange(ownerChange),
      );
      continue;
    }
    if (!isSupportedEntityType(entityType))
      throw new Error(`Unsupported synchronized entity: ${entityType}`);
    if (entityType !== 'task') {
      if (change.operation === 'tombstone') {
        if (entityType === 'accessControl') {
          const revoked = (await listLocalLists())
            .filter((list) => list.groupId === change.entityId)
            .map((list) => list.id);
          revocations.push({ groupId: change.entityId, listIds: revoked });
        }
        enhanced.push({
          entityType: entityType as
            | 'list'
            | 'category'
            | 'listItem'
            | 'directoryItem'
            | 'attachment'
            | 'copyJob'
            | 'accessControl'
            | 'project'
            | 'completionEvent'
            | 'deletionJob'
            | 'taskTimer',
          entityId: change.entityId,
          operation: 'tombstone' as const,
        });
        continue;
      }
      const parser = parsers[entityType];
      if (!parser) continue;
      const parsed = parser.parse(change.payload) as {
        id: string;
        updatedAt?: string;
        listId?: string;
        parentId?: string;
        projectId?: string;
        categoryId?: string;
        lifecycle?: string;
        completedBy?: string;
        occurredAt?: string;
        reversedAt?: string;
        ownerId?: string;
        taskId?: string;
      };
      enhanced.push({
        entityType: entityType as
          | 'list'
          | 'category'
          | 'listItem'
          | 'directoryItem'
          | 'attachment'
          | 'copyJob'
          | 'accessControl'
          | 'project'
          | 'completionEvent'
          | 'deletionJob'
          | 'taskTimer',
        entityId: change.entityId,
        operation: 'upsert' as const,
        record: {
          id: parsed.id,
          ...(parsed.ownerId ? { ownerId: parsed.ownerId } : {}),
          ...(parsed.taskId ? { taskId: parsed.taskId } : {}),
          ...((parsed.listId ?? parsed.parentId)
            ? { taskId: parsed.listId ?? parsed.parentId }
            : {}),
          updatedAt: parsed.updatedAt ?? change.changedAt ?? new Date().toISOString(),
          ...('projectId' in parsed && typeof parsed.projectId === 'string'
            ? { projectId: parsed.projectId }
            : {}),
          ...('categoryId' in parsed && typeof parsed.categoryId === 'string'
            ? { categoryId: parsed.categoryId }
            : {}),
          ...('lifecycle' in parsed && typeof parsed.lifecycle === 'string'
            ? { lifecycle: parsed.lifecycle }
            : {}),
          ...('completedBy' in parsed && typeof parsed.completedBy === 'string'
            ? { completedBy: parsed.completedBy }
            : {}),
          ...('occurredAt' in parsed && typeof parsed.occurredAt === 'string'
            ? { occurredAt: parsed.occurredAt }
            : {}),
          ...('reversedAt' in parsed && typeof parsed.reversedAt === 'string'
            ? { reversedAt: parsed.reversedAt }
            : {}),
          value: await encryptLocalValue(entityType, parsed.id, parsed),
        },
      });
      continue;
    }
    if (change.operation === 'tombstone') {
      const localTimer = await db.secureTaskTimers.toArray();
      for (const timer of localTimer) {
        if (timer.taskId === change.entityId && timer.ownerId)
          await purgeLocalTaskTimer(timer.ownerId, change.entityId);
      }
      tombstones.push(change.entityId);
      continue;
    }
    tasks.push(taskSchema.parse(change.payload));
  }
  const [records, unreadable] = tasks.length
    ? await Promise.all([
        tasksToEncryptedRecords(tasks),
        readLocalTaskSnapshot(tasks.map(({ id }) => id)).then((snapshot) => snapshot.unreadable),
      ])
    : [[], []];
  if (enhanced.length) await commitEnhancedPull(enhanced, [], cursor, revocations);
  if (records.length || tombstones.length || !enhanced.length)
    await commitPull(records, tombstones, [], cursor, unreadable);
  if (tombstones.length || revocations.length) await invalidateFinanceForAccessRevocation();
  return { advanced, hasMore: body.ordinaryHasMore };
}

async function refreshTaskSnapshotFromServer(): Promise<void> {
  const response = await fetchOrdinaryBootstrap();
  if (!response.ok) throw await syncHttpResponseError('Task snapshot refresh', response);
  const body = (await response.json()) as { tasks?: unknown[] };
  const records = await tasksToEncryptedRecords(
    (body.tasks ?? []).map((task) => taskSchema.parse(task)),
  );
  const canonical = [...new Map(records.map((record) => [record.id, record])).values()];
  await db.transaction('rw', db.secureTasks, db.outbox, db.settings, async () => {
    if (await automaticOutbox().count())
      throw new Error('Pending changes must finish uploading before refreshing tasks.');
    if (canonical.length) await db.secureTasks.bulkPut(canonical);
    await db.settings.put({ key: 'task-snapshot-bootstrapped', value: 'true' });
    await db.settings.put({
      key: 'task-snapshot-refreshed-at-v1',
      value: new Date().toISOString(),
    });
  });
}
async function catchUpOrdinaryChanges(maxPages = 100): Promise<void> {
  for (let page = 0; page < maxPages; page += 1) {
    if (!navigator.onLine) throw new Error('Reconnect to finish downloading your changes.');
    const { advanced, hasMore } = await pullOrdinaryPage();
    // Older servers omit continuation. Their cursor can advance even on Finance-only pages.
    if (!(hasMore ?? advanced)) return;
  }
  throw new Error('There are more changes to download. Synchronization will retry.');
}

async function performSync(csrfToken: string, onOrdinaryReady?: () => void) {
  let recoveryError: unknown;
  try {
    await recoverMissingSnapshots();
  } catch (error) {
    recoveryError = error;
  }
  let pushError: unknown;
  try {
    await drainOutbox(csrfToken);
  } catch (error) {
    pushError = error;
  }
  await catchUpOrdinaryChanges();
  if (!recoveryError) onOrdinaryReady?.();
  try {
    await catchUpFinanceChanges();
  } catch {
    // Keep the independent Finance checkpoint pending; ordinary task progress already committed.
    console.warn('Finance delivery will retry after its next authorized synchronization.');
  }
  if (pushError) throw pushError;
  if (recoveryError) throw recoveryError;
}

export async function runWithSyncLock(
  action: () => Promise<void>,
  locks: Pick<LockManager, 'request'> | null | undefined = navigator.locks,
  timeoutMs = 2_000,
) {
  if (!locks) return action();
  // Queue behind a sync already running in another tab. `ifAvailable` silently
  // discarded this tab's only sync attempt whenever the lock was busy, leaving
  // locally saved work stranded until an unrelated later event retried it. A
  // broken or suspended tab must not hold every other tab indefinitely, so a
  // bounded wait falls back to the server's idempotent mutation handling.
  const controller = new AbortController();
  const timeout = globalThis.setTimeout(() => controller.abort(), timeoutMs);
  try {
    await locks.request('naaseh-sync', { signal: controller.signal }, action);
  } catch (error) {
    if (!(error instanceof DOMException) || error.name !== 'AbortError') throw error;
    await action();
  } finally {
    globalThis.clearTimeout(timeout);
  }
}

export async function syncNow(csrfToken: string, onOrdinaryReady?: () => void) {
  await runWithSyncLock(() => performSync(csrfToken, onOrdinaryReady));
}

/**
 * Replay the complete retained server feed after first making every durable
 * local mutation safe on the server. This preserves local encrypted data and
 * outbox semantics while recovering from a cursor that incorrectly appears
 * current on one device.
 */
export async function resyncFromServer(csrfToken: string, maxPages = 100) {
  await runWithSyncLock(async () => {
    await drainOutbox(csrfToken);
    if (await automaticOutbox().count())
      throw new Error('Pending changes must finish uploading before a full resync.');
    // A feed replay repairs a bad cursor, while the authoritative snapshot also
    // restores records that are absent from a damaged or incomplete local feed.
    await refreshTaskSnapshotFromServer();
    await db.transaction('rw', db.settings, async () => {
      await db.settings.delete('sync-cursor');
      await db.settings.delete('pending-sync-replay-cursor');
    });
    await catchUpOrdinaryChanges(maxPages);
  });
}
export async function drainSequentially(
  csrfToken: string,
  onRetry: (delay: number) => void = () => {},
  failedSyncAttempts = 0,
  onOrdinaryReady?: () => void,
): Promise<void> {
  try {
    await syncNow(csrfToken, onOrdinaryReady);
  } catch (error) {
    const item = await db.outbox
      .orderBy('createdAt')
      .filter((item) => !needsCsvReview(item))
      .first();
    if (item) await db.outbox.update(item.id, { attempts: item.attempts + 1 });
    onRetry(nextRetryDelay(Math.max(failedSyncAttempts, item?.attempts ?? 0)));
    throw error instanceof Error ? error : new Error('Pending changes remain safely stored.');
  }
}
export async function listConflicts() {
  const records = await db.secureConflicts.toArray();
  const values = await Promise.all(
    records.map((item) =>
      readOrdinaryConflict(item, () =>
        decryptLocalValue<{ mutation?: { entityType?: string } }>('conflict', item.id, item.value),
      ),
    ),
  );
  return values.filter((value) => value !== undefined);
}
