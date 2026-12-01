import { dispatchFinanceReplay } from '../finance/sync-replay.js';
import { FinanceCacheProofService } from '../finance/cache-proof.js';
import { saveSyncedTask } from './task-sync.js';
import type {
  APIGatewayProxyEventV2,
  APIGatewayProxyHandlerV2,
  APIGatewayProxyResultV2,
} from 'aws-lambda';
import { errorResponse, json, problem, recordError, SafeApiError } from '../shared/http.js';
import { requireMutationSecurity } from '../shared/security.js';
import { getRecord, listOwnerTasks, listPublicTasks, putRecord } from '../shared/store.js';
import { findTask } from '../tasks/task-repository.js';
import {
  directoryItemSchema,
  listSchema,
  listItemSchema,
  archiveCategory,
  archiveProject,
  categorySchema,
  projectSchema,
  restoreCategory,
  restoreProject,
  updateProject,
  transitionListItem,
  taskSchema,
  type ContentActor,
  type Mutation,
  type SyncChange,
} from '@naaseh/domain';
import { pushRequestSchema, stackSyncMutationSchema } from '@naaseh/contracts';
import {
  applySharedWorkSyncPayload,
  applyTaskMutation,
  classifyListItemSyncConflict,
  dispatchPersonalStackSyncMutation,
  dispatchTaskTimerSyncMutation,
  serializeSharedWorkChange,
} from './sync-service.js';
import {
  hasMoreAudienceChanges,
  prepareAudienceChange,
  prepareAudienceChanges,
  pullAudience,
  type SyncFeedChange,
} from './change-feed-repository.js';
import { keys } from '../shared/keys.js';
import { loadPublicKeyRegistry } from '../crypto-recovery/public-key-registry.js';
import { metric } from '@naaseh/observability';
import { listUserMemberships } from '../groups/group-repository.js';
import { handler as nativeClientHandler } from '../client/compatibility-handler.js';
import { handleWebShellRecovery, webShellRecoveryPath } from '../client/web-shell-recovery.js';
import {
  findList,
  findListItem,
  listItemsForList,
  listOwnerLists,
  saveList,
  saveListItem,
} from '../lists/list-repository.js';
import { listAudienceChanges, listItemAudienceTransitionChanges } from '../lists/list-audience.js';
import {
  createListAudienceTransition,
  findListAudienceTransition,
  findPendingListAudienceTransition,
  resumeListAudienceTransition,
} from '../lists/list-audience-transition-repository.js';
import { findDirectoryItem, saveDirectoryItemRecord } from '../directory/directory-repository.js';
import { defaultPersonalStackService, dispatchStackCompaction } from '../ranking/runtime.js';
import {
  createCategoryRecord,
  getCategory,
  listCategories,
  updateCategoryRecord,
} from '../categories/category-repository.js';
import {
  createProjectRecord,
  getProject,
  listProjects,
  updateProjectRecord,
} from '../projects/project-repository.js';
import { canReadTaskAs } from '@naaseh/domain';
import { createTaskTimerService } from '../timers/task-timer-service.js';
import {
  commitTaskTimer,
  getTaskTimer,
  getTaskTimerFeedSequence,
  getTaskTimerReceipt,
} from '../timers/task-timer-repository.js';
import { recordTaskTimerEvent } from '../timers/telemetry.js';
import { applyCrisisPlanSyncMutation } from '../journal/crisis-plan-handler.js';
import {
  compatibleJournalSyncContractVersions,
  journalMutationSchema,
  journalSyncContractVersion,
} from '@naaseh/domain';
import {
  DynamoJournalRepository,
  serializeJournalSyncChange,
} from '../journal/journal-repository.js';
import { JournalService } from '../journal/journal-service.js';
import { recordSyncMutationAttempt, recordSyncMutationOutcome } from './sync-telemetry.js';
import {
  createFinanceSyncHandler,
  pullFinanceDeliveryLanes,
  applyFinanceSourceChecks,
} from './handlers.js';
import {
  FinanceSyncSourceGuard,
  serializeFinanceFeedChange,
} from '../finance/sync-source-guard.js';
import {
  financeBootstrapDynamoDependencies,
  readFinanceBootstrapPage,
} from '../finance/bootstrap.js';
import { isFinanceSyncEntityType, isFinanceSyncEntityFamily } from './types.js';
import {
  createFinanceUnlockGuard,
  assertFinanceClientUser,
} from '../finance/finance-unlock-guard.js';
const financeUnlockGuard = createFinanceUnlockGuard();
const MAX_BODY_BYTES = 1_000_000;
const journalRepository = new DynamoJournalRepository();
const journalService = new JournalService(journalRepository);

async function saveOrganizationMutationReceipt(
  actorId: string,
  mutationId: string,
  entity: { id: string; version: number },
) {
  await putRecord(
    {
      ...keys.mutation(actorId, mutationId),
      data: {
        mutationId,
        status: 'applied',
        entityVersion: entity.version,
        entity,
      },
      expiresAt: Math.floor(Date.now() / 1000) + 2_592_000,
    },
    'attribute_not_exists(PK)',
  );
}
async function handle(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> {
  const context = event.requestContext as typeof event.requestContext & {
    authorizer?: {
      lambda?: {
        userId?: string;
        csrfToken?: string;
        role?: 'admin' | 'user';
        groupIds?: string;
        sessionHash?: string;
      };
    };
  };
  const actorId = context.authorizer?.lambda?.userId;
  if (!actorId)
    return problem(401, 'unauthorized', 'Authentication required.', event.requestContext.requestId);
  assertFinanceClientUser(actorId, event.headers['x-finance-owner']);
  const actor: ContentActor = {
    id: actorId,
    role: context.authorizer?.lambda?.role ?? 'user',
    active: true,
    groupIds: context.authorizer?.lambda?.groupIds?.split(',').filter(Boolean) ?? [],
  };
  if (Buffer.byteLength(event.body ?? '', 'utf8') > MAX_BODY_BYTES)
    return problem(
      413,
      'request_too_large',
      'Request is too large.',
      event.requestContext.requestId,
    );
  if (event.rawPath.endsWith('/bootstrap')) {
    const ordinaryOnly = event.headers['x-naaseh-sync-bootstrap'] === 'ordinary';
    const listsWithItems = listOwnerLists(actorId).then(async (lists) => ({
      lists,
      listItems: (await Promise.all(lists.map((list) => listItemsForList(list.id)))).flat(),
    }));
    const journalBootstrap = async () => {
      if (ordinaryOnly) return {};
      const [keyRegistry, journalRecords, journalFeed] = await Promise.all([
        loadPublicKeyRegistry(),
        journalRepository.bootstrap(actorId),
        journalRepository.changes(actorId, 0),
      ]);
      return {
        keyRegistry,
        journalContractVersion: journalSyncContractVersion,
        journalRecords,
        journalCursor: journalFeed.cursor,
      };
    };
    const [shared, owned, taskTimer, categories, projects, { lists, listItems }, journal] =
      await Promise.all([
        listPublicTasks(),
        listOwnerTasks(actorId),
        getTaskTimer(actorId),
        listCategories(),
        listProjects(),
        listsWithItems,
        journalBootstrap(),
      ]);
    return json(200, {
      tasks: [...shared, ...owned].map((task) => taskSchema.parse(task)),
      categories: categories.map((category) => categorySchema.parse(category)),
      projects: projects.map((project) => projectSchema.parse(project)),
      lists: lists.map((list) => listSchema.parse(list)),
      listItems: listItems.map((item) => listItemSchema.parse(item)),
      ...(taskTimer ? { taskTimer } : {}),
      cursor: { public: 0, owner: 0 },
      ...journal,
    });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(event.body ?? '{}');
  } catch (error) {
    return errorResponse(error, {
      correlationId: event.requestContext.requestId,
      operation: 'sync.validate',
      actorId,
    });
  }
  if (event.rawPath.endsWith('/pull')) {
    const journalRequest = parsed as { version?: number; journalCursor?: number };
    if (journalRequest.journalCursor !== undefined) {
      if (
        !compatibleJournalSyncContractVersions.includes(
          journalRequest.version as (typeof compatibleJournalSyncContractVersions)[number],
        )
      )
        return problem(
          426,
          'journal_client_upgrade_required',
          'Refresh Naaseh before synchronizing Journal data.',
          event.requestContext.requestId,
        );
      const feed = await journalRepository.changes(actorId, journalRequest.journalCursor, 100);
      return json(200, {
        version: journalSyncContractVersion,
        changes: feed.rows.map(serializeJournalSyncChange),
        journalCursor: feed.cursor,
        hasMore: feed.hasMore,
      });
    }
    const cursor = (parsed as { cursor?: Record<string, number> }).cursor ?? {};
    // Cache authorization renews prior evidence; it neither discovers nor acknowledges feed data.
    // Current scope/membership/task dependencies are checked by FinanceCacheProofService below.
    const cacheOnly =
      (parsed as { financeCacheOnly?: unknown }).financeCacheOnly === true &&
      (parsed as { financeCacheProtocol?: unknown }).financeCacheProtocol === 1;
    const memberships = cacheOnly
      ? []
      : (await listUserMemberships(actorId)).filter((item) => item.status === 'active');
    const feeds = cacheOnly
      ? []
      : ([
          ['public', 'PUBLIC'],
          ['owner', `OWNER#${actorId}`],
          ['access', `ACCESS#${actorId}`],
          ...memberships.map((item) => [`group:${item.groupId}`, `GROUP#${item.groupId}`]),
          ...(context.authorizer?.lambda?.role === 'admin'
            ? Array.from({ length: 16 }, (_, index) => [`admin:${index}`, `ADMIN#${index}`])
            : []),
        ] as [string, string][]);
    const bootstrapOnly = (parsed as { financeBootstrapProtocol?: unknown })
      .financeBootstrapProtocol;
    const pulled =
      bootstrapOnly === 1
        ? []
        : await Promise.all(
            feeds.map(async ([name, audience]) => {
              const after = Number(cursor[name] ?? 0);
              const changes = await pullAudience(audience, after, 200);
              return { name, after, changes };
            }),
          );
    const ordinaryHasMore = pulled.some(({ changes }) => hasMoreAudienceChanges(changes));
    const financeRequest = parsed as {
      contractVersion?: number;
      version?: number;
      financeCursor?: Record<string, number>;
      deliverFinance?: boolean;
      financeCacheProtocol?: number;
      financeCacheProof?: string | string[];
      financeCacheOnly?: boolean;
      financeBootstrapProtocol?: number;
      financeBootstrapCursor?: string;
    };
    const evidence = financeRequest.financeCacheProof;
    const validEvidence =
      typeof evidence === 'string'
        ? evidence.length > 0 && evidence.length <= 45000
        : Array.isArray(evidence) &&
          evidence.length > 0 &&
          evidence.length <= 64 &&
          evidence.every(
            (token) => typeof token === 'string' && token.length > 0 && token.length <= 45000,
          ) &&
          evidence.reduce((bytes, token) => bytes + token.length, 0) <= 250000;
    if (
      (financeRequest.financeCacheOnly !== undefined &&
        (typeof financeRequest.financeCacheOnly !== 'boolean' ||
          financeRequest.financeCacheProtocol !== 1)) ||
      (financeRequest.financeCacheProtocol !== undefined &&
        financeRequest.financeCacheProtocol !== 1) ||
      (financeRequest.financeCacheProof !== undefined &&
        (financeRequest.financeCacheProtocol !== 1 || !validEvidence)) ||
      (financeRequest.financeBootstrapProtocol !== undefined &&
        (financeRequest.financeBootstrapProtocol !== 1 ||
          financeRequest.financeCacheProtocol !== 1 ||
          (financeRequest.financeBootstrapCursor !== undefined &&
            (typeof financeRequest.financeBootstrapCursor !== 'string' ||
              financeRequest.financeBootstrapCursor.length < 1 ||
              financeRequest.financeBootstrapCursor.length > 100_000))))
    )
      return problem(
        400,
        'invalid_finance_cache_protocol',
        'Refresh Naaseh before synchronizing Finance.',
        event.requestContext.requestId,
      );
    if (
      financeRequest.financeCacheProtocol === 1 &&
      (financeRequest.contractVersion ?? financeRequest.version ?? 1) < 8
    )
      return problem(
        426,
        'finance_upgrade_required',
        'Refresh Naaseh before synchronizing Finance.',
        event.requestContext.requestId,
      );
    if (
      financeRequest.deliverFinance !== undefined &&
      typeof financeRequest.deliverFinance !== 'boolean'
    )
      return problem(
        400,
        'invalid_finance_delivery',
        'Finance delivery must be a boolean.',
        event.requestContext.requestId,
      );
    if (
      financeRequest.deliverFinance === false ||
      financeRequest.financeCacheProtocol === 1 ||
      financeRequest.financeCursor !== undefined ||
      pulled.some((page) =>
        page.changes.some((change) => isFinanceSyncEntityFamily(change.entityType ?? '')),
      )
    ) {
      const gate = {
        userId: actorId,
        sessionHash: context.authorizer?.lambda?.sessionHash ?? '',
        grant: event.headers['x-finance-unlock'],
        tabNonce: event.headers['x-finance-tab'],
        expectedUserId: event.headers['x-finance-owner'],
      };
      let requirePin = true;
      let unlocked = false;
      if (financeRequest.deliverFinance !== false)
        try {
          const protection = await financeUnlockGuard(gate);
          requirePin = protection.requirePin;
          unlocked = true;
        } catch (error) {
          if (!(error instanceof SafeApiError) || error.code !== 'finance_locked') throw error;
        }
      const sourceGuard = new FinanceSyncSourceGuard({ userId: actorId, role: actor.role });
      if (financeRequest.financeBootstrapProtocol === 1) {
        if (!unlocked)
          return json(200, {
            financeState: 'locked',
            financeCache: { status: 'locked' },
          });
        try {
          const page = await readFinanceBootstrapPage({
            userId: actorId,
            partitions: [
              'FINANCE#CATALOG',
              `FINANCE#SCOPE#OWNER#${actorId}`,
              ...memberships.map(({ groupId }) => `FINANCE#SCOPE#GROUP#${groupId}`),
            ],
            ...(financeRequest.financeBootstrapCursor
              ? { cursor: financeRequest.financeBootstrapCursor }
              : {}),
            secret: process.env.CURSOR_SIGNING_SECRET ?? '',
            dependencies: financeBootstrapDynamoDependencies(sourceGuard),
          });
          await financeUnlockGuard(gate);
          const proofService = new FinanceCacheProofService({
            userId: actorId,
            role: actor.role,
            secret: process.env.CURSOR_SIGNING_SECRET ?? '',
            authorize: () => financeUnlockGuard(gate),
          });
          return json(200, {
            financeState: 'ready',
            financeBootstrap: page,
            financeCache: {
              status: 'current',
              proof: await proofService.issue(sourceGuard, financeRequest.financeCacheProof),
            },
          });
        } catch (error) {
          if (error instanceof SafeApiError) throw error;
          const message = error instanceof Error ? error.message : '';
          if (/invalid|expired|changed|restart/iu.test(message))
            return problem(
              /invalid|expired/iu.test(message) ? 400 : 409,
              /invalid|expired/iu.test(message)
                ? 'invalid_finance_bootstrap_cursor'
                : 'finance_bootstrap_restart_required',
              'Finance changed during setup. Restart synchronization.',
              event.requestContext.requestId,
            );
          throw error;
        }
      }
      const pulledLanes = await pullFinanceDeliveryLanes({
        feeds,
        cursor,
        ...(financeRequest.financeCursor ? { financeCursor: financeRequest.financeCursor } : {}),
        ...(financeRequest.financeCacheOnly === true
          ? { deliverFinance: false }
          : financeRequest.deliverFinance !== undefined
            ? { deliverFinance: financeRequest.deliverFinance }
            : {}),
        contractVersion: financeRequest.contractVersion ?? financeRequest.version ?? 1,
        requirePin,
        unlocked,
        read: async (audience, after, limit) => {
          const cached = pulled.find(
            (page) =>
              feeds.find(([name]) => name === page.name)?.[1] === audience && page.after === after,
          );
          return cached?.changes ?? pullAudience(audience, after, limit);
        },
      });
      if (cacheOnly) pulledLanes.cursor = { ...cursor };
      let lanes = await applyFinanceSourceChecks(
        pulledLanes,
        sourceGuard,
        financeRequest.financeCursor,
      );
      let financeCache:
        | { status: 'current'; proof: string }
        | { status: 'locked' | 'refresh-required' }
        | undefined;
      const withholdFinance = () => {
        lanes = {
          ...lanes,
          changes: lanes.changes.filter(
            (change) => !isFinanceSyncEntityFamily(change.entityType ?? ''),
          ),
          financeChanges: [],
          financeHasMore: false,
          financeCursor: { ...financeRequest.financeCursor },
          financeState: 'locked',
        };
      };
      if (financeRequest.financeCacheProtocol === 1) {
        financeCache = { status: 'locked' };
        if (
          unlocked &&
          (lanes.financeState === 'ready' || financeRequest.financeCacheOnly === true) &&
          financeRequest.deliverFinance !== false
        ) {
          const proofService = new FinanceCacheProofService({
            userId: actorId,
            role: actor.role,
            secret: process.env.CURSOR_SIGNING_SECRET ?? '',
            authorize: () => financeUnlockGuard(gate),
          });
          try {
            financeCache = {
              status: 'current',
              proof: await proofService.issue(sourceGuard, financeRequest.financeCacheProof),
            };
          } catch (error) {
            if (!(error instanceof SafeApiError)) throw error;
            if (error.code === 'finance_locked') financeCache = { status: 'locked' };
            else if (
              ['finance_cache_refresh_required', 'finance_sync_sources_changed'].includes(
                error.code,
              )
            )
              financeCache = { status: 'refresh-required' };
            else throw error;
            withholdFinance();
          }
        }
      }
      // A late Finance lock withholds that lane while leaving ordinary task progress intact.
      if (
        lanes.financeChanges.length ||
        lanes.changes.some((change) => isFinanceSyncEntityFamily(change.entityType ?? ''))
      ) {
        try {
          await financeUnlockGuard(gate);
        } catch (error) {
          if (!(error instanceof SafeApiError) || error.code !== 'finance_locked') throw error;
          withholdFinance();
          if (financeCache) financeCache = { status: 'locked' };
        }
      }
      const serialize = (change: SyncFeedChange) =>
        isFinanceSyncEntityFamily(change.entityType ?? '')
          ? serializeFinanceFeedChange(change as SyncChange)
          : change.entityType === 'personalStackOperation'
            ? change
            : serializeSharedWorkChange(change);
      return json(200, {
        ...lanes,
        ordinaryHasMore,
        ...(financeCache ? { financeCache } : {}),
        changes: lanes.changes.map(serialize),
        financeChanges: lanes.financeChanges.map(serialize),
      });
    }
    const deduped = new Map<string, SyncFeedChange>();
    for (const { changes } of pulled)
      for (const change of changes) {
        const key = `${change.entityType ?? 'task'}:${change.entityId}`;
        const current = deduped.get(key);
        if (
          !current ||
          (change.version ?? change.sequence) >= (current.version ?? current.sequence)
        )
          deduped.set(key, change);
      }
    return json(200, {
      ordinaryHasMore,
      changes: [...deduped.values()].map((change) =>
        change.entityType === 'personalStackOperation' ? change : serializeSharedWorkChange(change),
      ),
      cursor: Object.fromEntries(
        pulled.map(({ name, after, changes }) => [name, changes.at(-1)?.sequence ?? after]),
      ),
    });
  }
  requireMutationSecurity(
    event.headers.origin,
    context.authorizer?.lambda?.csrfToken ?? '',
    event.headers['x-csrf-token'],
  );
  const body = parsed as {
    version?: number;
    contractVersion?: number;
    mutations?: Mutation[];
    backlog?: { depth?: number; oldestAgeSeconds?: number };
  };
  if (!Array.isArray(body.mutations) || body.mutations.length > 100)
    return errorResponse(
      new SafeApiError(
        400,
        'invalid_batch',
        'A batch must contain no more than 100 mutations.',
        'validation',
      ),
      {
        correlationId: event.requestContext.requestId,
        operation: 'sync.validate',
        actorId,
      },
    );
  const includesPersonalStackOperation = body.mutations.some(
    (mutation) => (mutation as { entityType?: string }).entityType === 'personalStackOperation',
  );
  const includesTaskTimer = body.mutations.some(
    (mutation) => (mutation as { entityType?: string }).entityType === 'taskTimer',
  );
  const includesJournalMutation = body.mutations.some((mutation) =>
    ['journalEntry', 'journalProfile'].includes(
      String((mutation as { entityType?: unknown }).entityType ?? ''),
    ),
  );
  if (
    includesJournalMutation &&
    !compatibleJournalSyncContractVersions.includes(
      body.version as (typeof compatibleJournalSyncContractVersions)[number],
    )
  )
    return problem(
      426,
      'journal_client_upgrade_required',
      'Refresh Naaseh before synchronizing Journal data.',
      event.requestContext.requestId,
    );
  if (includesPersonalStackOperation || includesTaskTimer) pushRequestSchema.parse(parsed);
  const results = [];
  const serverRecordPresence = new Map<number, boolean>();
  const backlogDepth = Number(body.backlog?.depth);
  const oldestAgeSeconds = Number(body.backlog?.oldestAgeSeconds);
  if (
    Number.isInteger(backlogDepth) &&
    backlogDepth >= 1 &&
    backlogDepth <= 100_000 &&
    Number.isInteger(oldestAgeSeconds) &&
    oldestAgeSeconds >= 0 &&
    oldestAgeSeconds <= 31_536_000
  ) {
    metric('SyncBacklogDepth', backlogDepth);
    metric('SyncOldestPendingAge', oldestAgeSeconds, 'Seconds');
  }
  for (const [mutationIndex, mutation] of body.mutations.entries()) {
    recordSyncMutationAttempt({
      mutation,
      actorRole: actor.role,
      correlationId: event.requestContext.requestId,
    });
    if (isFinanceSyncEntityType(mutation.entityType)) {
      // This branch precedes all generic mutation-receipt lookups. Unsupported replay
      // retains encrypted intent and cannot echo a prior protected entity.
      try {
        const replay = createFinanceSyncHandler(
          async () => dispatchFinanceReplay(event, mutation),
          async () => {
            try {
              const protection = await financeUnlockGuard({
                userId: actorId,
                sessionHash: context.authorizer?.lambda?.sessionHash ?? '',
                grant: event.headers['x-finance-unlock'],
                tabNonce: event.headers['x-finance-tab'],
                expectedUserId: event.headers['x-finance-owner'],
              });
              if (protection.requirePin && (body.contractVersion ?? body.version ?? 1) < 8)
                throw new SafeApiError(
                  426,
                  'finance_upgrade_required',
                  'Refresh Naaseh before synchronizing protected Finance data.',
                  'authorization',
                );
            } catch (error) {
              if (
                error instanceof SafeApiError &&
                error.code === 'finance_locked' &&
                (body.contractVersion ?? body.version ?? 1) < 8
              )
                throw new SafeApiError(
                  426,
                  'finance_upgrade_required',
                  'Refresh Naaseh before synchronizing protected Finance data.',
                  'authorization',
                );
              throw error;
            }
          },
        );
        results.push(await replay(actorId, mutation));
      } catch (error) {
        const safe = recordError(error, {
          operation: 'sync.finance',
          correlationId: event.requestContext.requestId,
        });
        results.push({
          mutationId: mutation.id,
          status: 'retry' as const,
          problem: {
            code: safe.code,
            message: safe.safeMessage,
            correlationId: event.requestContext.requestId,
            retryAfterSeconds: safe.retryAfterSeconds ?? 30,
          },
        });
      }
      continue;
    }
    if (
      (mutation as { entityType?: string }).entityType === 'journalEntry' ||
      (mutation as { entityType?: string }).entityType === 'journalProfile'
    ) {
      const parsedJournalMutation = journalMutationSchema.safeParse(mutation);
      results.push(
        parsedJournalMutation.success
          ? await journalService.apply(actorId, parsedJournalMutation.data)
          : { mutationId: mutation.id, status: 'rejected' as const },
      );
      continue;
    }
    if ((mutation as { entityType?: string }).entityType === 'crisisPlan') {
      results.push(await applyCrisisPlanSyncMutation(actorId, mutation));
      continue;
    }
    if (mutation.entityType === 'taskTimer') {
      const sourceClientId = event.headers['x-client-id'];
      if (!sourceClientId)
        throw new SafeApiError(
          400,
          'missing_client_id',
          'A client identifier is required for timer synchronization.',
          'validation',
        );
      const timerService = createTaskTimerService({
        repository: {
          load: getTaskTimer,
          findReceipt: getTaskTimerReceipt,
          feedSequence: getTaskTimerFeedSequence,
          commit: async (input) => {
            try {
              await commitTaskTimer(input);
            } catch (error) {
              if (error instanceof Error && error.name === 'TransactionCanceledException')
                return false;
              throw error;
            }
          },
        },
        canReadTask: async (_ownerId, taskId) => {
          const task = await findTask(taskId);
          return Boolean(task && canReadTaskAs(task, actor).allowed);
        },
      });
      const startedAt = Date.now();
      const timerResult = await dispatchTaskTimerSyncMutation({
        actorId,
        sourceClientId,
        mutation,
        service: timerService,
      });
      recordTaskTimerEvent({
        operation: String((mutation.payload as { type?: unknown })?.type ?? 'unknown'),
        outcome:
          timerResult.status === 'alreadyApplied'
            ? 'duplicate'
            : timerResult.status === 'retry'
              ? 'failed'
              : timerResult.status,
        durationMs: Date.now() - startedAt,
        correlationId: event.requestContext.requestId,
      });
      results.push(timerResult);
      continue;
    }
    if (stackSyncMutationSchema.safeParse(mutation).success) {
      const sourceClientId = event.headers['x-client-id'];
      if (!sourceClientId)
        throw new SafeApiError(
          400,
          'missing_client_id',
          'A client identifier is required for personal stack synchronization.',
          'validation',
        );
      results.push(
        await dispatchPersonalStackSyncMutation({
          actorId,
          actor,
          sourceClientId,
          mutation,
          service: defaultPersonalStackService,
          onPendingCompaction: dispatchStackCompaction,
        }),
      );
      continue;
    }
    const mutationKey = keys.mutation(actorId, mutation.id);
    const prior = await getRecord<{
      version: number;
      data?: { entityVersion: number; entity: unknown };
    }>(mutationKey.PK, mutationKey.SK);
    if (prior) {
      results.push({
        mutationId: mutation.id,
        status: 'alreadyApplied',
        entityVersion: prior.data?.entityVersion ?? prior.version,
        entity: prior.data?.entity,
      });
      continue;
    }
    if (mutation.entityType === 'category' || mutation.entityType === 'project') {
      if (actor.role !== 'admin') {
        results.push({
          mutationId: mutation.id,
          status: 'conflict',
          reason: 'authorization_changed',
          problem: {
            code: 'administrator_access_required',
            message: 'Administrator access is required to synchronize categories and projects.',
            reason: 'authorization_changed',
            correlationId: event.requestContext.requestId,
          },
        });
        continue;
      }
      try {
        if (mutation.entityType === 'category') {
          const current = await getCategory(mutation.entityId);
          serverRecordPresence.set(mutationIndex, Boolean(current));
          if (mutation.baseVersion !== (current?.version ?? 0)) {
            results.push({
              mutationId: mutation.id,
              status: 'conflict',
              reason: 'version_mismatch',
              entityVersion: current?.version,
              problem: {
                code: 'organization_version_mismatch',
                message: current
                  ? 'The category changed on the server. Review the saved change.'
                  : 'The category is missing on the server. Review its earlier saved changes.',
                reason: 'version_mismatch',
                correlationId: event.requestContext.requestId,
              },
              ...(current ? { current } : {}),
            });
            continue;
          }
          const next = !current
            ? categorySchema.parse(mutation.payload)
            : mutation.operation === 'archiveOrganization'
              ? archiveCategory(current, actorId)
              : mutation.operation === 'restoreOrganization'
                ? restoreCategory(current)
                : categorySchema.parse({
                    ...current,
                    ...(mutation.payload as Record<string, unknown>),
                    updatedAt: new Date().toISOString(),
                    version: current.version + 1,
                  });
          if (next.id !== mutation.entityId || (!current && next.version !== 1))
            throw new Error('Category mutation identity or version is invalid.');
          if (current) await updateCategoryRecord(current, next);
          else await createCategoryRecord(next);
          await saveOrganizationMutationReceipt(actorId, mutation.id, next);
          results.push({
            mutationId: mutation.id,
            status: 'applied',
            entityVersion: next.version,
            entity: next,
          });
        } else {
          const current = await getProject(mutation.entityId);
          serverRecordPresence.set(mutationIndex, Boolean(current));
          if (mutation.baseVersion !== (current?.version ?? 0)) {
            results.push({
              mutationId: mutation.id,
              status: 'conflict',
              reason: 'version_mismatch',
              entityVersion: current?.version,
              problem: {
                code: 'organization_version_mismatch',
                message: current
                  ? 'The project changed on the server. Review the saved change.'
                  : 'The project is missing on the server. Review its earlier saved changes.',
                reason: 'version_mismatch',
                correlationId: event.requestContext.requestId,
              },
              ...(current ? { current } : {}),
            });
            continue;
          }
          const next = !current
            ? projectSchema.parse(mutation.payload)
            : mutation.operation === 'archiveOrganization'
              ? archiveProject(current, actorId)
              : mutation.operation === 'restoreOrganization'
                ? restoreProject(current)
                : updateProject(current, mutation.payload as Parameters<typeof updateProject>[1]);
          if (next.id !== mutation.entityId || (!current && next.version !== 1))
            throw new Error('Project mutation identity or version is invalid.');
          if (!(await getCategory(next.categoryId))) {
            results.push({
              mutationId: mutation.id,
              status: 'conflict',
              reason: 'project_unavailable',
              problem: {
                code: 'project_category_unavailable',
                message:
                  'The project category is not on the server. Review the category sync conflict first.',
                reason: 'project_unavailable',
                correlationId: event.requestContext.requestId,
              },
            });
            continue;
          }
          if (current) await updateProjectRecord(current, next);
          else await createProjectRecord(next);
          await saveOrganizationMutationReceipt(actorId, mutation.id, next);
          results.push({
            mutationId: mutation.id,
            status: 'applied',
            entityVersion: next.version,
            entity: next,
          });
        }
      } catch (error) {
        const classified = recordError(error, {
          correlationId: event.requestContext.requestId,
          operation: 'sync.organizationMutation',
          actorId,
          resourceId: mutation.entityId,
        });
        results.push({
          mutationId: mutation.id,
          status:
            classified.classification === 'conflict'
              ? 'conflict'
              : classified.retryable
                ? 'retry'
                : 'rejected',
          ...(classified.classification === 'authorization'
            ? { reason: 'authorization_changed' }
            : classified.classification === 'validation'
              ? { reason: 'validation_failed' }
              : {}),
          problem: {
            code: classified.code,
            message: classified.safeMessage,
            ...(classified.classification === 'authorization'
              ? { reason: 'authorization_changed' }
              : classified.classification === 'validation'
                ? { reason: 'validation_failed' }
                : {}),
            correlationId: event.requestContext.requestId,
          },
        });
      }
      continue;
    }
    if (mutation.entityType === 'list') {
      const current = await findList(mutation.entityId);
      serverRecordPresence.set(mutationIndex, Boolean(current));
      try {
        const existingTransition = await findListAudienceTransition(actorId, mutation.id);
        if (existingTransition) {
          const resumed = await resumeListAudienceTransition(existingTransition);
          results.push({
            mutationId: mutation.id,
            status: resumed.status === 'complete' ? 'applied' : 'retry',
            entityVersion: resumed.next.version,
            entity: resumed.next,
          });
          continue;
        }
        const payload = mutation.payload as Record<string, unknown>;
        const next = applySharedWorkSyncPayload(
          'list',
          current,
          payload,
          (current?.version ?? 0) + 1,
          new Date().toISOString(),
        );
        if (next.ownerId !== actorId || mutation.baseVersion !== (current?.version ?? 0)) {
          results.push({
            mutationId: mutation.id,
            status: current ? 'conflict' : 'rejected',
            entityVersion: current?.version,
          });
          continue;
        }
        const sharingChanged = Boolean(
          current && (current.locked !== next.locked || current.groupId !== next.groupId),
        );
        const pendingTransition = sharingChanged
          ? await findPendingListAudienceTransition(next.id)
          : undefined;
        if (pendingTransition && pendingTransition.mutationId !== mutation.id) {
          results.push({ mutationId: mutation.id, status: 'retry' });
          continue;
        }
        const transition =
          current && sharingChanged
            ? createListAudienceTransition(
                current,
                next,
                actorId,
                mutation.id,
                await listItemsForList(next.id),
              )
            : undefined;
        const feedChanges = await prepareAudienceChanges(listAudienceChanges(current, next));
        await saveList(
          next,
          actorId,
          mutation.id,
          current ? 'update' : 'create',
          Object.keys(payload),
          current?.version ?? 0,
          feedChanges,
          transition ? { mutationStatus: 'retry', checkpoints: transition.records } : {},
        );
        const resumed = transition
          ? await resumeListAudienceTransition(transition.transition)
          : undefined;
        results.push({
          mutationId: mutation.id,
          status: resumed && resumed.status !== 'complete' ? 'retry' : 'applied',
          entityVersion: next.version,
          entity: next,
        });
      } catch {
        const pendingTransition = await findListAudienceTransition(actorId, mutation.id);
        results.push({
          mutationId: mutation.id,
          status: pendingTransition?.status === 'pending' ? 'retry' : 'rejected',
        });
      }
      continue;
    }
    if (mutation.entityType === 'listItem') {
      const current = await findListItem(mutation.entityId);
      serverRecordPresence.set(mutationIndex, Boolean(current));
      const missingItem = classifyListItemSyncConflict({
        baseVersion: mutation.baseVersion,
        ...(current ? { currentVersion: current.version } : {}),
      });
      if (missingItem?.reason === 'hard_deleted') {
        results.push({
          mutationId: mutation.id,
          status: 'conflict',
          reason: missingItem.reason,
          problem: {
            code: missingItem.code,
            message: missingItem.message,
            reason: missingItem.reason,
            correlationId: event.requestContext.requestId,
          },
        });
        continue;
      }
      try {
        const payload = mutation.payload as Record<string, unknown>;
        const now = new Date();
        const status = payload.status as import('@naaseh/domain').ListItem['status'] | undefined;
        const next = listItemSchema.parse(
          current
            ? status && status !== current.status
              ? {
                  ...transitionListItem(
                    current,
                    status,
                    actorId,
                    now,
                    typeof payload.orderKey === 'string' ? payload.orderKey : current.orderKey,
                  ),
                  ...Object.fromEntries(
                    Object.entries(payload).filter(([key]) => key !== 'status'),
                  ),
                }
              : {
                  ...current,
                  ...payload,
                  version: current.version + 1,
                  updatedAt: now.toISOString(),
                }
            : payload,
        );
        const [parent, previousParent] = await Promise.all([
          findList(next.listId),
          current ? findList(current.listId) : Promise.resolve(undefined),
        ]);
        const conflict = classifyListItemSyncConflict({
          baseVersion: mutation.baseVersion,
          ...(current ? { currentVersion: current.version } : {}),
          parentExists: Boolean(parent),
          ...(parent
            ? {
                parentOwned:
                  parent.ownerId === actorId &&
                  (!previousParent || previousParent.ownerId === actorId),
              }
            : {}),
        });
        if (conflict) {
          results.push({
            mutationId: mutation.id,
            status: 'conflict',
            reason: conflict.reason,
            problem: {
              code: conflict.code,
              message: conflict.message,
              reason: conflict.reason,
              correlationId: event.requestContext.requestId,
            },
            entityVersion: current?.version,
          });
          continue;
        }
        const feedChanges = await Promise.all(
          (parent
            ? listItemAudienceTransitionChanges(previousParent ?? parent, parent, next, next)
            : []
          ).map(prepareAudienceChange),
        );
        await saveListItem(
          next,
          actorId,
          mutation.id,
          mutation.operation === 'complete'
            ? 'complete'
            : mutation.operation === 'reopen'
              ? 'reopen'
              : mutation.operation === 'reorder'
                ? 'reorder'
                : current
                  ? 'update'
                  : 'create',
          Object.keys(payload),
          current?.version ?? 0,
          feedChanges,
        );
        results.push({
          mutationId: mutation.id,
          status: 'applied',
          entityVersion: next.version,
          entity: next,
        });
      } catch {
        results.push({ mutationId: mutation.id, status: 'rejected' });
      }
      continue;
    }
    if (mutation.entityType === 'directoryItem') {
      const current = await findDirectoryItem(mutation.entityId);
      serverRecordPresence.set(mutationIndex, Boolean(current));
      try {
        const payload = mutation.payload as Record<string, unknown>;
        const next = directoryItemSchema.parse(
          current
            ? {
                ...current,
                ...payload,
                updatedBy: actorId,
                version: current.version + 1,
                updatedAt: new Date().toISOString(),
              }
            : payload,
        );
        if (mutation.baseVersion !== (current?.version ?? 0)) {
          results.push({
            mutationId: mutation.id,
            status: 'conflict',
            entityVersion: current?.version,
          });
          continue;
        }
        await saveDirectoryItemRecord(next, actorId, mutation.id, current?.version ?? 0);
        results.push({
          mutationId: mutation.id,
          status: 'applied',
          entityVersion: next.version,
          entity: next,
        });
      } catch {
        results.push({ mutationId: mutation.id, status: 'rejected' });
      }
      continue;
    }
    if (mutation.entityType !== 'task') {
      results.push({ mutationId: mutation.id, status: 'rejected' });
      continue;
    }
    const current = await findTask(mutation.entityId);
    serverRecordPresence.set(mutationIndex, Boolean(current));
    const outcome = applyTaskMutation(current, mutation);
    if (outcome.status !== 'applied') {
      results.push(outcome);
      continue;
    }
    try {
      const saved = await saveSyncedTask(current, mutation, actorId, event.headers['x-client-id']);
      results.push({
        mutationId: mutation.id,
        status: saved.replayed ? 'alreadyApplied' : 'applied',
        entityVersion: saved.task.version,
        entity: saved.task,
      });
    } catch (error) {
      const classified = recordError(error, {
        correlationId: event.requestContext.requestId,
        operation: 'sync.mutation',
        actorId,
        resourceId: mutation.entityId,
      });
      results.push({
        mutationId: mutation.id,
        status:
          classified.classification === 'conflict'
            ? 'conflict'
            : classified.retryable
              ? 'retry'
              : 'rejected',
        problem: {
          code: classified.code,
          message: classified.safeMessage,
          correlationId: event.requestContext.requestId,
        },
      });
    }
  }
  const conflicts = results.filter((result) => result.status === 'conflict').length;
  const retries = results.filter((result) => result.status === 'retry').length;
  for (const [index, result] of results.entries()) {
    if (result.status !== 'conflict' && result.status !== 'rejected' && result.status !== 'retry')
      continue;
    const mutation = body.mutations[index];
    if (!mutation) continue;
    recordSyncMutationOutcome({
      mutation,
      result,
      actorRole: actor.role,
      correlationId: event.requestContext.requestId,
      ...(serverRecordPresence.has(index)
        ? { serverRecordPresent: serverRecordPresence.get(index)! }
        : {}),
    });
  }
  metric('SyncMutationBatchSize', results.length);
  if (conflicts) metric('SyncConflicts', conflicts);
  if (retries) metric('SyncRetryableFailures', retries);
  return json(200, { results });
}

export const handler: APIGatewayProxyHandlerV2 = async (event, context, callback) => {
  if (event.rawPath === webShellRecoveryPath) return handleWebShellRecovery(event);
  if (event.rawPath === '/api/client/compatibility' || event.rawPath === '/api/client/telemetry')
    return (await nativeClientHandler(event, context, callback)) as APIGatewayProxyResultV2;
  try {
    return await handle(event);
  } catch (error) {
    const actorId = (
      event.requestContext as typeof event.requestContext & {
        authorizer?: { lambda?: { userId?: string } };
      }
    ).authorizer?.lambda?.userId;
    return errorResponse(error, {
      correlationId: event.requestContext.requestId,
      operation: 'sync.request',
      actorId,
    });
  }
};
