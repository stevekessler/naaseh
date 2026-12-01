import {
  createTask,
  createUlid,
  archiveTask,
  completeAndArchiveTask,
  completeRecurringTask,
  restoreArchivedTask,
  transitionTask,
  matchesUrgencySet,
  taskSchema,
  type Task,
  type TaskInput,
  type TaskRevision,
  type CompletionEvent,
} from '@naaseh/domain';
import Dexie from 'dexie';
import { db, type EncryptedTaskRecord } from './database.js';
import { createDeviceKey, decryptText, encryptText } from '../crypto/vault.js';
import { getClientId } from './client-id.js';
import { assertNoExtraLowActiveValues } from './extra-low-removal.js';

/** Read the durable key on every operation: another tab may have reset the account.
 * Generate outside IndexedDB, then elect one key in a serialized transaction so
 * simultaneous first loads cannot overwrite each other's encryption key.
 */
async function deviceKey(): Promise<CryptoKey> {
  return Dexie.ignoreTransaction(async () => {
    const stored = await db.cryptoKeys.get('device');
    if (stored) return stored.key;
    const candidate = await createDeviceKey();
    return db.transaction('rw', db.cryptoKeys, async () => {
      const winner = await db.cryptoKeys.get('device');
      if (winner) return winner.key;
      await db.cryptoKeys.add({ id: 'device', key: candidate });
      return candidate;
    });
  });
}
export async function encryptLocalValue(namespace: string, id: string, value: unknown) {
  return encryptText(JSON.stringify(value), await deviceKey(), `${namespace}:${id}`);
}
export async function decryptLocalValue<T>(
  namespace: string,
  id: string,
  value: import('../crypto/vault.js').Ciphertext,
): Promise<T> {
  return JSON.parse(await decryptText(value, await deviceKey(), `${namespace}:${id}`)) as T;
}
async function encryptTaskRecord(task: Task, key: CryptoKey): Promise<EncryptedTaskRecord> {
  const value = await encryptText(JSON.stringify(task), key, `task:${task.id}`);
  return {
    id: task.id,
    ownerId: task.ownerId,
    status: task.status,
    urgency: task.urgency,
    ...(task.dueAt ? { dueAt: task.dueAt } : {}),
    ...(task.dueTimeZone ? { dueTimeZone: task.dueTimeZone } : {}),
    ...(task.dueKind ? { dueKind: task.dueKind } : {}),
    ...(task.dueDate ? { dueDate: task.dueDate } : {}),
    ...(task.repeatInterval ? { repeatInterval: task.repeatInterval } : {}),
    ...(task.repeatUnit ? { repeatUnit: task.repeatUnit } : {}),
    ...(task.assigneeId ? { assigneeId: task.assigneeId } : {}),
    ...(task.categoryId ? { categoryId: task.categoryId } : {}),
    ...(task.projectId ? { projectId: task.projectId } : {}),
    ...(task.groupId ? { groupId: task.groupId } : {}),
    ...(task.parentId ? { parentId: task.parentId } : {}),
    visibility: task.visibility,
    ...(task.lifecycle ? { lifecycle: task.lifecycle } : {}),
    ...(task.completionState ? { completionState: task.completionState } : {}),
    updatedAt: task.updatedAt,
    value,
  };
}
export async function taskToEncryptedRecord(task: Task): Promise<EncryptedTaskRecord> {
  return encryptTaskRecord(task, await deviceKey());
}
export async function tasksToEncryptedRecords(
  tasks: readonly Task[],
): Promise<EncryptedTaskRecord[]> {
  if (!tasks.length) return [];
  const key = await deviceKey();
  return Promise.all(tasks.map((task) => encryptTaskRecord(task, key)));
}
async function encryptMutationPayload(mutationId: string, payload: unknown) {
  return encryptText(JSON.stringify(payload), await deviceKey(), `mutation:${mutationId}`);
}
const safeRevisionFields = new Set<keyof Task>([
  'memo',
  'memoDocument',
  'urgency',
  'postItColor',
  'link',
  'dueAt',
  'dueKind',
  'dueDate',
  'dueTimeZone',
  'repeatInterval',
  'repeatUnit',
  'assigneeId',
  'categoryId',
  'projectId',
  'groupId',
  'parentId',
  'visibility',
  'status',
  'completedAt',
  'completedBy',
  'lifecycle',
  'completionState',
  'archiveReason',
  'archivedAt',
  'archivedBy',
  'currentCompletionEventId',
  'version',
]);
function localRevisionValues(task: Task, fields: string[]) {
  return Object.fromEntries(
    fields
      .filter((field) => safeRevisionFields.has(field as keyof Task))
      .map((field) => {
        const value = task[field as keyof Task];
        const revisionValue: string | number | boolean | null =
          field === 'memoDocument'
            ? value
              ? JSON.stringify(value)
              : null
            : typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
              ? value
              : null;
        return [field, revisionValue];
      }),
  );
}
async function encryptRevision(revision: TaskRevision) {
  return {
    id: revision.id,
    taskId: revision.taskId,
    ...(revision.mutationId ? { mutationId: revision.mutationId } : {}),
    updatedAt: revision.changedAt,
    value: await encryptLocalValue('revision', revision.id, revision),
  };
}
async function migrateLegacyTasks() {
  const legacy = await db.tasks.toArray();
  if (!legacy.length) return;
  const encrypted = await tasksToEncryptedRecords(legacy);
  await db.transaction('rw', db.tasks, db.secureTasks, async () => {
    await db.secureTasks.bulkPut(encrypted);
    await db.tasks.clear();
  });
}
export async function readLocalTaskSnapshot(ids?: string[]) {
  await migrateLegacyTasks();
  const records = ids
    ? (await db.secureTasks.bulkGet(ids)).filter((record) => record !== undefined)
    : await db.secureTasks.orderBy('updatedAt').reverse().toArray();
  const tasks: Task[] = [];
  const unreadable: EncryptedTaskRecord[] = [];
  const key = await deviceKey();
  const batchSize = 32;
  for (let offset = 0; offset < records.length; offset += batchSize) {
    const results = await Promise.all(
      records.slice(offset, offset + batchSize).map(async (record) => {
        try {
          const raw = JSON.parse(await decryptText(record.value, key, `task:${record.id}`));
          const task = taskSchema.parse(raw);
          if (!raw.assigneeId) await db.secureTasks.put(await encryptTaskRecord(task, key));
          return { task };
        } catch (error) {
          // Keep unreadable ciphertext available for recovery when the server copy arrives.
          if (!(error instanceof Error) || error.name !== 'OperationError') throw error;
          return { unreadable: record };
        }
      }),
    );
    for (const result of results) {
      if (result.task) tasks.push(result.task);
      else unreadable.push(result.unreadable);
    }
  }
  return { tasks, unreadable };
}

export async function listLocalTasks(): Promise<Task[]> {
  return (await readLocalTaskSnapshot()).tasks;
}

export async function listLocalTasksByUrgency(urgencies: readonly Task['urgency'][]) {
  const tasks = await listLocalTasks();
  return tasks.filter((task) => matchesUrgencySet(task.urgency, urgencies));
}
export async function decryptMutation(record: import('./database.js').StoredMutation) {
  const payload = record.payload as unknown;
  if (payload && typeof payload === 'object' && 'ciphertext' in payload && 'iv' in payload) {
    const decrypted = {
      ...record,
      payload: JSON.parse(
        await decryptText(record.payload, await deviceKey(), `mutation:${record.id}`),
      ),
    };
    assertNoExtraLowActiveValues([decrypted.payload]);
    return decrypted;
  }
  assertNoExtraLowActiveValues([payload]);
  return { ...record, payload };
}

export async function saveNewTask(input: TaskInput, actorId: string): Promise<Task> {
  const task = createTask(input, actorId);
  const id = createUlid();
  const sourceClientId = await getClientId();
  const changedFields = [...new Set([...Object.keys(input), 'urgency'])];
  const revisionChangedFields = changedFields.filter((field) => field !== 'percentComplete');
  const revision: TaskRevision = {
    id: createUlid(),
    taskId: task.id,
    mutationId: id,
    sourceClientId,
    actorId,
    version: 1,
    changedAt: task.createdAt,
    operation: 'create',
    changedFields: revisionChangedFields,
    after: localRevisionValues(task, revisionChangedFields),
    syncOutcome: 'local-pending',
  };
  const [storedTask, payload, storedRevision] = await Promise.all([
    taskToEncryptedRecord(task),
    encryptMutationPayload(id, task),
    encryptRevision(revision),
  ]);
  await db.transaction('rw', db.secureTasks, db.secureRevisions, db.outbox, async () => {
    await db.secureTasks.add(storedTask);
    await db.secureRevisions.add(storedRevision);
    await db.outbox.add({
      id,
      entityId: task.id,
      entityType: 'task',
      operation: 'create',
      baseVersion: 0,
      payload,
      createdAt: task.createdAt,
      attempts: 0,
    });
  });
  return task;
}

export async function updateTask(task: Task, patch: Partial<Task>, actorId: string): Promise<Task> {
  const wirePatch = patch as Partial<Task> & Record<string, unknown>;
  patch = Object.fromEntries(
    Object.entries(wirePatch).map(([field, value]) => [field, value === null ? undefined : value]),
  ) as Partial<Task>;
  const id = createUlid();
  let completionEvent: CompletionEvent | undefined;
  let operation: TaskRevision['operation'] = 'update';
  let transitioned: Task;
  if (patch.status === 'completed' && task.lifecycle !== 'archived') {
    let attribution = {};
    if (task.projectId) {
      const projectRecord = await db.secureProjects.get(task.projectId);
      if (projectRecord) {
        const project = await decryptLocalValue<import('@naaseh/domain').Project>(
          'project',
          projectRecord.id,
          projectRecord.value,
        );
        const categoryRecord = await db.secureCategories.get(project.categoryId);
        if (categoryRecord) {
          const category = await decryptLocalValue<import('@naaseh/domain').CategoryRecord>(
            'category',
            categoryRecord.id,
            categoryRecord.value,
          );
          attribution = {
            projectId: project.id,
            projectName: project.name,
            categoryId: category.id,
            categoryName: category.name,
          };
        }
      }
    }
    const result = task.repeatInterval
      ? completeRecurringTask(task, actorId, attribution)
      : completeAndArchiveTask(task, actorId, attribution);
    transitioned = result.task;
    completionEvent = result.completionEvent;
    operation = 'completeAndArchive';
  } else if (patch.status === 'archived' && task.lifecycle !== 'archived') {
    transitioned = archiveTask(task, actorId);
    operation = 'archive';
  } else if (patch.status === 'open' && task.lifecycle === 'archived') {
    const currentEvent = task.currentCompletionEventId
      ? await db.secureCompletionEvents.get(task.currentCompletionEventId)
      : undefined;
    const restored = restoreArchivedTask(
      task,
      currentEvent
        ? await decryptLocalValue<CompletionEvent>(
            'completionEvent',
            currentEvent.id,
            currentEvent.value,
          )
        : undefined,
      actorId,
      id,
    );
    transitioned = restored.task;
    completionEvent = restored.completionEvent;
    operation = 'reopenAndRestore';
  } else {
    transitioned =
      patch.status && patch.status !== task.status
        ? transitionTask(task, patch.status, actorId)
        : { ...task, version: task.version + 1, updatedAt: new Date().toISOString() };
    operation = patch.status === 'open' ? 'reopen' : 'update';
  }
  const lifecyclePatch =
    operation === 'completeAndArchive' ||
    operation === 'archive' ||
    operation === 'reopenAndRestore'
      ? Object.fromEntries(Object.entries(patch).filter(([key]) => key !== 'status'))
      : patch;
  const next = taskSchema.parse({ ...transitioned, ...lifecyclePatch });
  const changedFields = [
    ...new Set([
      ...Object.keys(patch),
      ...(operation === 'update'
        ? []
        : [
            'lifecycle',
            'completionState',
            'archiveReason',
            'archivedAt',
            'archivedBy',
            'currentCompletionEventId',
          ]),
    ]),
  ];
  const sourceClientId = await getClientId();
  const revisionChangedFields = changedFields.filter((field) => field !== 'percentComplete');
  const revision: TaskRevision = {
    id: createUlid(),
    taskId: task.id,
    mutationId: id,
    sourceClientId,
    actorId,
    version: next.version,
    changedAt: next.updatedAt,
    operation,
    changedFields: revisionChangedFields,
    before: localRevisionValues(task, revisionChangedFields),
    after: localRevisionValues(next, revisionChangedFields),
    syncOutcome: 'local-pending',
  };
  const [storedTask, payload, storedRevision, storedEvent] = await Promise.all([
    taskToEncryptedRecord(next),
    encryptMutationPayload(id, {
      patch: wirePatch,
      ...(completionEvent ? { completionEvent } : {}),
    }),
    encryptRevision(revision),
    completionEvent
      ? Promise.resolve({
          id: completionEvent.id,
          taskId: completionEvent.taskId,
          completedBy: completionEvent.completedBy,
          occurredAt: completionEvent.occurredAt,
          ...(completionEvent.projectIdAtCompletion
            ? { projectId: completionEvent.projectIdAtCompletion }
            : {}),
          ...(completionEvent.categoryIdAtCompletion
            ? { categoryId: completionEvent.categoryIdAtCompletion }
            : {}),
          ...(completionEvent.reversedAt ? { reversedAt: completionEvent.reversedAt } : {}),
          updatedAt: completionEvent.reversedAt ?? completionEvent.occurredAt,
          value: await encryptLocalValue('completionEvent', completionEvent.id, completionEvent),
        })
      : Promise.resolve(undefined),
  ]);
  await db.transaction(
    'rw',
    db.secureTasks,
    db.secureRevisions,
    db.secureCompletionEvents,
    db.outbox,
    async () => {
      await db.secureTasks.put(storedTask);
      await db.secureRevisions.add(storedRevision);
      if (storedEvent) await db.secureCompletionEvents.put(storedEvent);
      await db.outbox.add({
        id,
        entityId: task.id,
        entityType: 'task',
        operation,
        baseVersion: task.version,
        payload,
        createdAt: next.updatedAt,
        attempts: 0,
      });
    },
  );
  return next;
}

export async function markRevisionSynced(mutationId: string, outcome: 'applied' | 'replayed') {
  const record = await db.secureRevisions.where('mutationId').equals(mutationId).first();
  if (!record) return;
  const revision = await decryptLocalValue<TaskRevision>('revision', record.id, record.value);
  await db.secureRevisions.put(await encryptRevision({ ...revision, syncOutcome: outcome }));
}
