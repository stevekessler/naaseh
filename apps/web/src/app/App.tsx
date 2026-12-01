import { useFinanceSession } from '../features/finance/security/use-finance-session.js';
import { peekFinanceAccess } from '../features/finance/security/finance-access.js';
import { FinanceAccessBoundary } from '../features/finance/security/FinanceUnlock.js';
import { useTaskCompletionUndo } from '../features/tasks/useTaskCompletionUndo.js';
import { AdminNavigation } from '../components/AdminNavigation.js';
import { TasksNavigation } from '../components/TasksNavigation.js';
import { ListsNavigation } from '../components/ListsNavigation.js';
import { FinanceNavigation } from '../components/FinanceNavigation.js';
import {
  UserAvatar,
  UserDirectoryContext,
  readUserDirectory,
  type DirectoryUser,
} from '../features/profile/user-directory.js';
import { lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  effectiveDirectoryFields,
  matchesUrgencySet,
  stackMembershipEpochFor,
  workReferenceIdentity,
  type ListItem,
  type Task,
  type TaskInput,
  type WorkReference,
} from '@naaseh/domain';
import { useLiveQuery } from 'dexie-react-hooks';
import { db } from '../db/database.js';
import { readLocalTaskSnapshot, saveNewTask } from '../db/task-repository.js';
import { listCategories, listRevisions } from '../db/reminder-repository.js';
import {
  filterTasksForViewer,
  filtersExpandToAllReadable,
  matchesProgressFilter,
  normalizeSearch,
  taskAssigneeIds,
  type Filters,
} from '../search/task-search.js';
import { taskDueDateKey } from '../search/task-filters.js';
import { Login } from '../features/auth/Login.js';
import { TaskForm } from '../features/tasks/TaskForm.js';
import {
  useFinanceItemOptions,
  type FinanceLinkSelection,
} from '../features/tasks/FinanceItemPicker.js';
import { financeRequest } from '../features/finance/finance-client.js';
import { queueEncryptedTaskLinks } from '../db/finance-repository.js';
import { PostItBoard } from '../features/postit/PostItBoard.js';
import { ConflictReview } from '../features/sync/ConflictReview.js';
import { SyncStatus } from '../features/sync/SyncStatus.js';
import {
  listPendingSyncItems,
  listSyncHistory,
  reconcileSyncHistory,
} from '../features/sync/sync-activity.js';
import { drainSequentially, resyncFromServer } from '../sync/sync-engine.js';
import { installForegroundSync } from '../sync/foreground-sync.js';
import { countOrdinaryConflicts, dismissObsoleteConflicts } from '../sync/conflict-review.js';
import { drainJournalOutbox, synchronizeJournalCiphertext } from '../sync/journal-sync.js';
import { drainJournalDataInDependencyOrder } from '../sync/crisis-plan-sync.js';
import { zeroizeJournalKey } from '../crypto/journal-crypto.js';
import { useJournalRelock } from '../features/journal/useJournalRelock.js';
import { filtersFromSearch, safeSearchState } from '../features/search/search-state.js';
import { TaskSearchBar } from '../features/search/TaskSearchBar.js';
import { TaskFilters } from '../features/search/TaskFilters.js';
import { UpdatePrompt } from './UpdatePrompt.js';
import {
  safeToActivateUpdate,
  subscribeToServiceWorkerUpdate,
  type ApplyUpdate,
} from './service-worker-update.js';
import { ViewSwitcher } from '../features/tasks/ViewSwitcher.js';
import { loadView, saveView } from '../db/preferences-repository.js';
import { listLocalGroups } from '../db/group-repository.js';
import {
  addRemoteGroupMember,
  createRemoteGroup,
  deleteRemoteGroup,
  joinRemoteGroup,
  readRemoteGroup,
  removeRemoteGroupMember,
  renameRemoteGroup,
  refreshGroups,
} from '../features/groups/group-client.js';
import { HiddenMemoTestHarness } from '../features/memos/HiddenMemoTestHarness.js';
import type { AdminUser } from '../features/admin/UsersAdminPage.js';
import {
  changeAdminUserStatus,
  createAdminUser,
  updateAdminUser,
  listAdminUsersPage,
} from '../features/admin/admin-client.js';
import {
  addLocalListItem,
  editLocalListItem,
  linkLocalListItemToDirectory,
  listLocalListItems,
  listLocalLists,
  moveLocalListItem,
  reorderLocalListItems,
  resetLocalListItemOverrides,
  saveNewList,
  updateLocalList,
  updateLocalListItem,
} from '../db/list-repository.js';
import { listLocalDirectoryItems, saveDirectoryItem } from '../db/directory-repository.js';
import { SearchResults } from '../features/search/SearchResults.js';
import { navigate, parseAppRoute, type FinanceRoute } from './router.js';
import { listLocalArchive } from '../db/archive-repository.js';
import { listLocalProjects } from '../db/project-repository.js';
import {
  changeLocalProjectLifecycle,
  saveNewLocalProject,
  updateLocalProject,
} from '../db/project-repository.js';
import {
  changeLocalCategoryLifecycle,
  saveNewLocalCategory,
  updateLocalCategory,
} from '../db/category-repository.js';
import { useWorkloadTree } from '../features/projects/useWorkloadTree.js';
import { listLocalCompletionEvents } from '../db/completion-event-repository.js';
import { purgeAllAuthorizedData } from '../sync/privacy-purge.js';
import {
  revalidateProtectedSession,
  saveSessionView,
  taskCatchUpSessionKey,
  validateBrowserSession,
} from '../features/auth/session.js';
import { confirmSignOutWithUnsyncedData, signOutBrowser } from '../features/auth/sign-out.js';
import {
  initializeLocalStack,
  latestAppliedStackOperationAt,
  listLocalStackConflicts,
  listPendingStackOperations,
  readLocalStack,
  resolveLocalStackConflict,
  type LocalStackScope,
} from '../db/personal-stack-repository.js';
import { selectLocalStackItems } from '../features/stacks/stack-selectors.js';
import { queuePersonalStackReorder } from '../sync/sync-engine.js';
import {
  readFilteredStack,
  StackReadProblem,
  type StackReadError,
} from '../features/stacks/stack-client.js';
import type { StackDisplayItem } from '../features/stacks/StackRow.js';
import type { CompletionFilterValue } from '../features/reports/CompletionFilters.js';
import {
  fetchCompletionReport,
  readCompletionReportCache,
  saveCompletionReportCache,
  ReportProblem,
  type CompletionReportPayload,
} from '../features/reports/report-client.js';
import type {
  CompletionDetailRow,
  CompletionReportState,
} from '../features/reports/CompletionDashboard.js';
import { mergeAssigneeOptions, type AssigneeOption } from '../components/AssigneePicker.js';
import { orderTasksForList } from '../features/tasks/task-view-state.js';

const ArchivePage = lazy(() =>
  import('../features/archive/ArchivePage.js').then(({ ArchivePage }) => ({
    default: ArchivePage,
  })),
);
const CategoriesAdminPage = lazy(() =>
  import('../features/admin/CategoriesAdminPage.js').then(({ CategoriesAdminPage }) => ({
    default: CategoriesAdminPage,
  })),
);
const CompletionDashboard = lazy(() =>
  import('../features/reports/CompletionDashboard.js').then(({ CompletionDashboard }) => ({
    default: CompletionDashboard,
  })),
);
const GroupPage = lazy(() =>
  import('../features/groups/GroupPage.js').then(({ GroupPage }) => ({ default: GroupPage })),
);
const ListPage = lazy(() =>
  import('../features/lists/ListPage.js').then(({ ListPage }) => ({ default: ListPage })),
);
const GlobalDirectoryPage = lazy(() =>
  import('../features/lists/GlobalDirectoryPage.js').then(({ GlobalDirectoryPage }) => ({
    default: GlobalDirectoryPage,
  })),
);
const PersonalStackPage = lazy(() =>
  import('../features/stacks/PersonalStackPage.js').then(({ PersonalStackPage }) => ({
    default: PersonalStackPage,
  })),
);
const ProfilePage = lazy(() =>
  import('../features/profile/ProfilePage.js').then(({ ProfilePage }) => ({
    default: ProfilePage,
  })),
);
const ProjectTree = lazy(() =>
  import('../features/projects/ProjectTree.js').then(({ ProjectTree }) => ({
    default: ProjectTree,
  })),
);
const TaskListPage = lazy(() =>
  import('../features/tasks/TaskListPage.js').then(({ TaskListPage }) => ({
    default: TaskListPage,
  })),
);
const UsersAdminPage = lazy(() =>
  import('../features/admin/UsersAdminPage.js').then(({ UsersAdminPage }) => ({
    default: UsersAdminPage,
  })),
);
const JournalPage = lazy(() =>
  import('../features/journal/JournalPage.js').then(({ JournalPage }) => ({
    default: JournalPage,
  })),
);
const CombinedSearchPage = lazy(() =>
  import('../features/search/CombinedSearchPage.js').then(({ CombinedSearchPage }) => ({
    default: CombinedSearchPage,
  })),
);
const FinanceLandingPage = lazy(() =>
  import('../features/finance/FinanceLandingPage.js').then(({ FinanceLandingPage }) => ({
    default: FinanceLandingPage,
  })),
);

const emptyFilters: Filters = {
  query: '',
  assigneeId: '',
  assigneeIds: [],
  groupIds: [],
  match: 'all',
  scope: 'default',
  categoryId: '',
  projectId: '',
  from: '',
  to: '',
  contentType: 'all',
  lifecycle: 'active',
  urgencies: [],
  progress: 'all',
  datePresets: [],
};

export const protectedSessionRevalidationAfterMs = 15 * 60 * 1_000;
export const shouldRevalidateProtectedSession = (hiddenAt: number | undefined, now = Date.now()) =>
  hiddenAt !== undefined && now - hiddenAt >= protectedSessionRevalidationAfterMs;

async function searchBasisHash(query: string) {
  const normalized = normalizeSearch(query);
  if (!normalized) return undefined;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(normalized));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function App() {
  if (import.meta.env.MODE === 'test' && location.pathname === '/__test/hidden-memo')
    return <HiddenMemoTestHarness />;
  const [session, setSession] = useState<{
    userId: string;
    displayName: string;
    csrfToken: string;
    role: 'admin' | 'user';
  } | null>(() => {
    const value = sessionStorage.getItem('naaseh-session-view');
    return value ? JSON.parse(value) : null;
  });
  const [checkingSavedSession, setCheckingSavedSession] = useState(
    () => !sessionStorage.getItem('naaseh-session-view'),
  );
  useEffect(() => {
    if (!checkingSavedSession) return;
    let active = true;
    void validateBrowserSession()
      .then((result) => {
        if (active && result.valid) {
          saveSessionView(result.session);
          setSession(result.session);
        }
      })
      .catch(() => {
        // Do not unlock local data without a validated server session.
      })
      .finally(() => {
        if (active) setCheckingSavedSession(false);
      });
    return () => {
      active = false;
    };
  }, [checkingSavedSession]);
  const [view, setView] = useState<'list' | 'postit'>('list');
  const [headerCollapsed, setHeaderCollapsed] = useState(false);
  const headerExpandTimer = useRef<number | undefined>(undefined);
  const [online, setOnline] = useState(() => navigator.onLine);
  const [sessionValidation, setSessionValidation] = useState<
    'valid' | 'locked' | 'retry' | 'wrong_account'
  >(() => (sessionStorage.getItem('naaseh-session-view') ? 'locked' : 'valid'));
  const [taskCatchUpPending, setTaskCatchUpPending] = useState(
    () => Boolean(session && sessionStorage.getItem(taskCatchUpSessionKey) === session.userId),
  );
  const [taskSnapshotRevision, setTaskSnapshotRevision] = useState(0);
  useFinanceSession(session?.userId, session?.csrfToken, sessionValidation === 'valid');
  const financeOptions = useFinanceItemOptions();
  const initialRoute = parseAppRoute(location.pathname);
  const [section, setSection] = useState<
    | 'tasks'
    | 'search'
    | 'finance'
    | 'lists'
    | 'directory'
    | 'groups'
    | 'archive'
    | 'projects'
    | 'dashboard'
    | 'stack'
    | 'google'
    | 'profile'
    | 'admin'
    | 'admin-categories'
    | 'journal'
  >(initialRoute.section);
  const [financeRoute, setFinanceRoute] = useState<FinanceRoute>(() =>
    initialRoute.section === 'finance'
      ? initialRoute
      : { section: 'finance', view: 'dashboard' },
  );
  useEffect(() => {
    peekFinanceAccess()?.visitFinance(section === 'finance' || section === 'search');
  }, [section]);
  const [journalKey, setJournalKey] = useState<Uint8Array>();
  const lockJournal = useCallback(() => {
    setJournalKey((current) => {
      if (current) zeroizeJournalKey(current);
      return undefined;
    });
  }, []);
  const changeJournalKey = useCallback((next: Uint8Array | undefined) => {
    setJournalKey((current) => {
      if (current && current !== next) zeroizeJournalKey(current);
      return next;
    });
  }, []);
  useJournalRelock(Boolean(journalKey), section === 'journal', lockJournal);
  useEffect(() => {
    if (!session) lockJournal();
  }, [lockJournal, session]);
  const [stackScope, setStackScope] = useState<LocalStackScope>({ scopeType: 'overall' });
  const [stackAnnouncement, setStackAnnouncement] = useState('');
  const [remoteStackItems, setRemoteStackItems] = useState<StackDisplayItem[]>();
  const [stackReadError, setStackReadError] = useState<StackReadError>();
  const [stackReadAttempt, setStackReadAttempt] = useState(0);
  const [completionFilters, setCompletionFilters] = useState<CompletionFilterValue>({
    period: 'day',
    categoryId: '',
    projectId: '',
    groupId: '',
    assigneeId: '',
    visibility: 'all',
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
    weekStartsOn: 0,
    urgencies: [],
    from: '',
    to: '',
    taskState: 'all',
    timeliness: 'all',
  });
  const [completionReport, setCompletionReport] = useState<CompletionReportPayload>();
  const [completionReportState, setCompletionReportState] = useState<CompletionReportState>();
  const [completionReportAttempt, setCompletionReportAttempt] = useState(0);
  const [projectReportOrder, setProjectReportOrder] = useState<'overallRank' | 'projectRank'>(
    'overallRank',
  );
  const [selectedListId, setSelectedListId] = useState<string | undefined>(
    initialRoute.section === 'lists' ? initialRoute.listId : undefined,
  );
  const [adminUsers, setAdminUsers] = useState<AdminUser[]>([]);
  const [adminUsersCursor, setAdminUsersCursor] = useState<string>();
  const [taskTab, setTaskTab] = useState<'all' | 'filtered'>(() => {
    const params = new URLSearchParams(location.search);
    return params.get('taskTab') === 'filtered' ||
      [
        'urgencies',
        'from',
        'to',
        'assigneeId',
        'assigneeIds',
        'groupIds',
        'match',
        'scope',
        'categoryId',
        'projectId',
        'parentId',
        'contentType',
        'lifecycle',
        'progress',
        'datePresets',
      ].some((key) => params.has(key))
      ? 'filtered'
      : 'all';
  });
  const [filters, setFilters] = useState<Filters>(() => filtersFromSearch(location.search));
  const [selectedId, setSelectedId] = useState<string | undefined>(
    () => location.pathname.match(/^\/tasks\/([^/]+)$/)?.[1],
  );
  const completionUndo = useTaskCompletionUndo(session?.userId);
  // The live query can still hold its previous result while it reads the synced cache.
  const taskSnapshot = useLiveQuery(
    () =>
      taskCatchUpPending
        ? Promise.resolve(undefined)
        : readLocalTaskSnapshot().then((result) => ({ revision: taskSnapshotRevision, result })),
    [taskCatchUpPending, taskSnapshotRevision],
  );
  const taskResult =
    !taskCatchUpPending && taskSnapshot?.revision === taskSnapshotRevision
      ? taskSnapshot.result
      : undefined;
  const tasks = taskResult?.tasks ?? [];
  const categories = useLiveQuery(() => listCategories(), []) ?? [];
  const projects = useLiveQuery(() => listLocalProjects(), []) ?? [];
  const groups = useLiveQuery(() => listLocalGroups(), []) ?? [];
  const joinedGroupOptions = useMemo(
    () =>
      groups
        .filter((group) => group.status === 'active' && group.joined)
        .map((group) => ({ id: group.id, label: group.name })),
    [groups],
  );
  const lists = useLiveQuery(() => listLocalLists(), []) ?? [];
  const archive =
    useLiveQuery(() => listLocalArchive('', filters.urgencies), [filters.urgencies]) ?? [];
  const completionEvents =
    useLiveQuery(
      () => (session ? listLocalCompletionEvents(session.userId) : Promise.resolve([])),
      [session?.userId],
    ) ?? [];
  const directoryItems = useLiveQuery(() => listLocalDirectoryItems(), []) ?? [];
  const workloadTree = useWorkloadTree(categories, projects, tasks, lists);
  const listItems =
    useLiveQuery(
      async () =>
        new Map(
          await Promise.all(
            lists.map(async (list) => [list.id, await listLocalListItems(list.id)] as const),
          ),
        ),
      [lists.map((list) => list.id).join(',')],
    ) ?? new Map<string, ListItem[]>();
  const revisions =
    useLiveQuery(
      () => (selectedId ? listRevisions(selectedId) : Promise.resolve([])),
      [selectedId],
    ) ?? [];
  const [adminLoadError, setAdminLoadError] = useState('');
  const [adminLoadAttempt, setAdminLoadAttempt] = useState(0);
  const [directoryUsers, setDirectoryUsers] = useState<DirectoryUser[]>([]);
  const refreshUsers = useCallback(async () => {
    setDirectoryUsers(await readUserDirectory());
  }, []);
  const readGroupMembers = useCallback(
    async (group: (typeof groups)[number]) =>
      session ? (await readRemoteGroup(group, session.csrfToken)).members : [],
    [session],
  );
  useEffect(() => {
    if (!session) {
      setDirectoryUsers([]);
      return;
    }
    let active = true;
    const refresh = () => {
      if (navigator.onLine && document.visibilityState !== 'hidden')
        void readUserDirectory()
          .then((users) => {
            if (active) setDirectoryUsers(users);
          })
          .catch(() => undefined);
    };
    refresh();
    const timer = window.setInterval(refresh, 240_000);
    window.addEventListener('online', refresh);
    return () => {
      active = false;
      window.clearInterval(timer);
      window.removeEventListener('online', refresh);
    };
  }, [session]);
  const assignees = useMemo<AssigneeOption[]>(() => {
    const known = adminUsers
      .filter((user) => user.active)
      .map((user) => ({
        id: user.id,
        displayName: user.displayName,
        username: user.username.replace(/^@/, ''),
      }));
    if (session)
      known.push({
        id: session.userId,
        displayName: session.displayName,
        username: '',
      });
    return mergeAssigneeOptions(
      [...directoryUsers, ...known],
      [
        ...tasks.map((task) => task.assigneeId),
        ...categories.map((category) => category.defaultAssigneeId),
      ],
    );
  }, [directoryUsers, adminUsers, session, tasks, categories]);
  const pendingSyncItems = useLiveQuery(() => listPendingSyncItems(), []) ?? [];
  const pending = pendingSyncItems.length;
  const syncHistory = useLiveQuery(() => listSyncHistory(), []) ?? [];
  const pendingSyncIdentity = pendingSyncItems
    .map((item) => `${item.key}:${item.attempts}`)
    .join(',');
  useEffect(() => {
    void listPendingSyncItems()
      .then((items) => reconcileSyncHistory(items))
      .catch(() => undefined);
  }, [pendingSyncIdentity]);
  const [reviewConflicts, setReviewConflicts] = useState(false);
  const conflicts = useLiveQuery(() => countOrdinaryConflicts(), []) ?? 0;
  const savedConflictCount =
    useLiveQuery(
      async () =>
        (
          await Promise.all([
            db.secureConflicts.count(),
            db.secureStackConflicts.count(),
            db.secureJournalConflicts.count(),
          ])
        ).reduce((total, count) => total + count, 0),
      [],
    ) ?? conflicts;
  useEffect(() => {
    if (!session || sessionValidation !== 'valid') return;
    void dismissObsoleteConflicts({ expiredOnly: true }).catch(() => undefined);
  }, [session, sessionValidation]);
  const eligibleStackWork = useMemo(
    () =>
      tasks
        .filter(
          (task) =>
            task.status === 'open' &&
            (task.lifecycle ?? 'active') === 'active' &&
            task.completionState !== 'completed' &&
            Boolean(
              session &&
                (task.assigneeId === session.userId ||
                  (task.groupId && joinedGroupOptions.some((group) => group.id === task.groupId))),
            ),
        )
        .map((task) => ({
          reference: {
            workType: 'task' as const,
            workId: task.id,
            membershipEpoch: stackMembershipEpochFor(task),
          },
          label: task.label,
          urgency: task.urgency,
          percentComplete: task.percentComplete,
          ...(task.projectId ? { projectId: task.projectId } : {}),
          ...(task.assigneeId ? { assigneeId: task.assigneeId } : {}),
          ...(task.groupId ? { groupId: task.groupId } : {}),
          ...(task.categoryId ? { categoryId: task.categoryId } : {}),
          ...(taskDueDateKey(task) ? { dueDate: taskDueDateKey(task) } : {}),
          contentType: 'todos' as const,
        })),
    [tasks, session, joinedGroupOptions],
  );
  const allRankedStackItems =
    useLiveQuery(
      () =>
        session
          ? selectLocalStackItems({
              ownerId: session.userId,
              eligibleWork: eligibleStackWork,
              scope: stackScope,
            })
          : Promise.resolve([]),
      [
        session?.userId,
        stackScope.scopeType,
        'scopeId' in stackScope ? stackScope.scopeId : '',
        eligibleStackWork,
      ],
    ) ?? [];
  const overallRankedStackItems =
    useLiveQuery(
      () =>
        session
          ? selectLocalStackItems({
              ownerId: session.userId,
              eligibleWork: eligibleStackWork,
              scope: { scopeType: 'overall' },
            })
          : Promise.resolve([]),
      [session?.userId, eligibleStackWork],
    ) ?? [];
  const overallStackState = useLiveQuery(
    () =>
      session
        ? readLocalStack(session.userId, { scopeType: 'overall' })
        : Promise.resolve(undefined),
    [session?.userId, overallRankedStackItems],
  );
  const rankedStackItems = useMemo(
    () =>
      allRankedStackItems.filter(({ work }) => {
        if (filters.lifecycle === 'archive') return false;
        const conditions: boolean[] = [];
        if (filters.query)
          conditions.push(
            work.label.toLocaleLowerCase().includes(filters.query.toLocaleLowerCase()),
          );
        if (filters.urgencies.length)
          conditions.push(matchesUrgencySet(work.urgency, filters.urgencies));
        const assigneeIds = taskAssigneeIds(filters);
        if (assigneeIds.length) conditions.push(assigneeIds.includes(work.assigneeId ?? ''));
        if (filters.groupIds?.length)
          conditions.push(Boolean(work.groupId && filters.groupIds.includes(work.groupId)));
        if (filters.categoryId) conditions.push(work.categoryId === filters.categoryId);
        if (filters.projectId)
          conditions.push(
            filters.projectId === 'unassigned'
              ? !work.projectId
              : work.projectId === filters.projectId,
          );
        if (filters.from) conditions.push(Boolean(work.dueDate && work.dueDate >= filters.from));
        if (filters.to) conditions.push(Boolean(work.dueDate && work.dueDate <= filters.to));
        if (filters.progress && filters.progress !== 'all')
          conditions.push(matchesProgressFilter(work.percentComplete, filters.progress));
        return (
          !conditions.length ||
          (filters.match === 'any' ? conditions.some(Boolean) : conditions.every(Boolean))
        );
      }),
    [allRankedStackItems, filters],
  );
  const localStackLabels = useMemo(
    () =>
      new Map(
        eligibleStackWork.map(
          (item) => [workReferenceIdentity(item.reference), item.label] as const,
        ),
      ),
    [eligibleStackWork],
  );
  useEffect(() => {
    if (section !== 'stack' || !filters.urgencies.length || !navigator.onLine) {
      setRemoteStackItems(undefined);
      setStackReadError(undefined);
      return;
    }
    let active = true;
    void readFilteredStack(stackScope, { ...filters, contentType: 'todos' }, localStackLabels)
      .then((items) => {
        if (!active) return;
        setRemoteStackItems(items);
        setStackReadError(undefined);
      })
      .catch((error) => {
        if (!active) return;
        setRemoteStackItems(undefined);
        setStackReadError(error instanceof StackReadProblem ? error.kind : 'failed');
      });
    return () => {
      active = false;
    };
  }, [section, stackScope, filters, localStackLabels, stackReadAttempt]);
  const pendingStackOperations =
    useLiveQuery(
      () => (session ? listPendingStackOperations(session.userId) : Promise.resolve([])),
      [session?.userId],
    ) ?? [];
  const lastStackSyncedAt = useLiveQuery(
    () => (session ? latestAppliedStackOperationAt(session.userId) : Promise.resolve(undefined)),
    [session?.userId],
  );
  const stackConflicts =
    useLiveQuery(
      () => (session ? listLocalStackConflicts(session.userId) : Promise.resolve([])),
      [session?.userId],
    ) ?? [];
  const [syncError, setSyncError] = useState<string>();
  const [applyUpdate, setApplyUpdate] = useState<ApplyUpdate | undefined>();
  const [signingOut, setSigningOut] = useState(false);
  const signingOutRef = useRef(false);
  const syncing = useRef(false);
  const fullResyncRequested = useRef(new URLSearchParams(location.search).has('recover-sync'));
  const validatingSession = useRef(false);
  const hiddenAt = useRef<number | undefined>(undefined);
  const syncRetryTimer = useRef<number | undefined>(undefined);
  const syncRetryAttempt = useRef(0);
  const visible = useMemo(() => {
    const filtered = filterTasksForViewer(
      tasks,
      section === 'tasks' && taskTab === 'all' ? emptyFilters : filters,
      session
        ? { userId: session.userId, groupIds: joinedGroupOptions.map((group) => group.id) }
        : undefined,
    );
    const storedTaskIds = new Set(
      (overallStackState?.work ?? [])
        .filter((reference) => reference.workType === 'task')
        .map((reference) => reference.workId),
    );
    const ranks = new Map(
      overallRankedStackItems
        .filter(({ work }) => work.reference.workType === 'task')
        .map(({ work, rank }) => [work.reference.workId, rank.overallPosition]),
    );
    return orderTasksForList(filtered, storedTaskIds, ranks);
  }, [
    tasks,
    filters,
    section,
    taskTab,
    overallStackState,
    overallRankedStackItems,
    session,
    joinedGroupOptions,
  ]);
  useEffect(() => {
    if (section !== 'dashboard' || !session) return;
    let active = true;
    if (!navigator.onLine) {
      void readCompletionReportCache(session.userId).then((cached) => {
        if (!active) return;
        setCompletionReport(cached);
        setCompletionReportState({
          source: 'cache',
          offline: true,
          stale: true,
          pendingUrgencyChanges: pending,
        });
      });
      return () => {
        active = false;
      };
    }
    void fetchCompletionReport(completionFilters)
      .then(async (report) => {
        await saveCompletionReportCache(session.userId, report);
        if (!active) return;
        setCompletionReport(report);
        setCompletionReportState({
          source: 'network',
          lastSyncedAt: new Date().toISOString(),
          pendingUrgencyChanges: pending,
          stale: false,
        });
      })
      .catch(async (error) => {
        const cached = await readCompletionReportCache(session.userId);
        if (!active) return;
        if (cached) setCompletionReport(cached);
        setCompletionReportState({
          ...(cached ? { source: 'cache' as const, stale: true } : {}),
          pendingUrgencyChanges: pending,
          error: error instanceof ReportProblem ? error.kind : 'calculation_failed',
        });
      });
    return () => {
      active = false;
    };
  }, [section, session, completionFilters, completionReportAttempt, pending]);
  const matchingLists = useMemo(() => {
    if (
      filters.contentType === 'todos' ||
      Boolean(filters.parentId) ||
      (filters.progress !== undefined && filters.progress !== 'all')
    )
      return [];
    if (!session) return [];
    const query = filters.query.normalize('NFKC').trim().toLocaleLowerCase();
    const viewer = {
      userId: session.userId,
      groupIds: joinedGroupOptions.map((group) => group.id),
    };
    const expanded = filtersExpandToAllReadable(filters, viewer);
    const directory = new Map(directoryItems.map((item) => [item.id, item]));
    return lists.filter((list) => {
      if (list.lifecycle === 'archived') return false;
      if (
        !expanded &&
        list.ownerId !== session.userId &&
        !(list.groupId && viewer.groupIds.includes(list.groupId))
      )
        return false;
      const conditions: boolean[] = [];
      if (query)
        conditions.push(
          list.name.toLocaleLowerCase().includes(query) ||
            (listItems.get(list.id) ?? []).some((item) =>
              effectiveDirectoryFields(
                {
                  directorySnapshot: item.directorySnapshot,
                  ...(item.nameOverride ? { nameOverride: item.nameOverride } : {}),
                  ...(item.valueOverride ? { valueOverride: item.valueOverride } : {}),
                },
                item.directoryItemId ? directory.get(item.directoryItemId) : undefined,
              )
                .name.toLocaleLowerCase()
                .includes(query),
            ),
        );
      if (filters.urgencies.length)
        conditions.push(matchesUrgencySet(list.urgency, filters.urgencies));
      if (filters.projectId)
        conditions.push(
          filters.projectId === 'unassigned'
            ? !list.projectId
            : list.projectId === filters.projectId,
        );
      if (taskAssigneeIds(filters).length) conditions.push(false);
      if (filters.groupIds?.length)
        conditions.push(Boolean(list.groupId && filters.groupIds.includes(list.groupId)));
      if (filters.categoryId)
        conditions.push(
          list.categoryId === filters.categoryId ||
            projects.find((project) => project.id === list.projectId)?.categoryId ===
              filters.categoryId,
        );
      if (filters.from || filters.to || (filters.progress && filters.progress !== 'all'))
        conditions.push(false);
      if (!conditions.length) return filters.contentType === 'lists';
      return filters.match === 'any' ? conditions.some(Boolean) : conditions.every(Boolean);
    });
  }, [filters, lists, listItems, directoryItems, projects, session, joinedGroupOptions]);
  const projectDetailRows = useMemo(
    () =>
      overallRankedStackItems
        .filter(
          ({ work }) =>
            matchesUrgencySet(work.urgency, filters.urgencies) &&
            (work.contentType !== 'todos' ||
              matchesProgressFilter(work.percentComplete, filters.progress)) &&
            (!filters.progress || filters.progress === 'all' || work.contentType === 'todos') &&
            (!filters.projectId ||
              (filters.projectId === 'unassigned'
                ? !work.projectId
                : work.projectId === filters.projectId)),
        )
        .map(({ work, rank }) => ({
          id: workReferenceIdentity(work.reference),
          reference: work.reference,
          label: work.label,
          urgency: work.urgency,
          ...(work.contentType === 'todos' ? { percentComplete: work.percentComplete } : {}),
          overallRank: rank.overallPosition,
          ...(rank.projectPosition === undefined ? {} : { projectRank: rank.projectPosition }),
        })),
    [overallRankedStackItems, filters.urgencies, filters.projectId, filters.progress],
  );
  const completionDetailRows = useMemo<CompletionDetailRow[]>(
    () =>
      completionEvents.map((event) => {
        const task = tasks.find((candidate) => candidate.id === event.taskId);
        const rank = overallRankedStackItems.find(
          ({ work }) =>
            work.reference.workType === 'task' && work.reference.workId === event.taskId,
        )?.rank;
        return {
          id: event.id,
          label: task?.label ?? `To-do ${event.taskId}`,
          urgencyAtCompletion: event.urgencyAtCompletion,
          ...(rank?.overallPosition === undefined ? {} : { overallRank: rank.overallPosition }),
          ...(rank?.projectPosition === undefined ? {} : { projectRank: rank.projectPosition }),
        };
      }),
    [completionEvents, tasks, overallRankedStackItems],
  );
  useEffect(() => {
    void loadView().then(setView);
  }, []);
  useEffect(() => {
    const updateHeader = () => {
      setHeaderCollapsed((collapsed) => {
        if (!collapsed) return window.scrollY > 96;
        if (window.scrollY > 16) {
          if (headerExpandTimer.current !== undefined)
            window.clearTimeout(headerExpandTimer.current);
          headerExpandTimer.current = undefined;
          return true;
        }
        // Keep the compact header stable while programmatic focus/click scrolling settles.
        // Expanding immediately changes page geometry and can move the intended control away.
        if (headerExpandTimer.current === undefined)
          headerExpandTimer.current = window.setTimeout(() => {
            headerExpandTimer.current = undefined;
            if (window.scrollY <= 16) setHeaderCollapsed(false);
          }, 1_000);
        return true;
      });
    };
    updateHeader();
    window.addEventListener('scroll', updateHeader, { passive: true });
    return () => {
      window.removeEventListener('scroll', updateHeader);
      if (headerExpandTimer.current !== undefined) window.clearTimeout(headerExpandTimer.current);
    };
  }, []);
  useEffect(() => {
    if (session && online)
      void refreshGroups(session.csrfToken).catch((error) =>
        setSyncError(error instanceof Error ? error.message : 'Unable to refresh groups.'),
      );
  }, [online, session]);
  useEffect(() => {
    if (session?.role !== 'admin') {
      setAdminUsers([]);
      setAdminUsersCursor(undefined);
      return;
    }
    if (section !== 'admin') return;
    let active = true;
    setAdminLoadError('');
    void listAdminUsersPage(session.csrfToken)
      .then((page) => {
        if (!active) return;
        setAdminUsers(page.items);
        setAdminUsersCursor(page.nextCursor);
      })
      .catch(() => {
        if (active) setAdminLoadError('Administrative users could not be loaded.');
      });
    return () => {
      active = false;
    };
  }, [session, section, adminLoadAttempt]);
  useEffect(() => {
    if (section !== 'tasks') return;
    const params = new URLSearchParams(safeSearchState(filters.query, filters));
    if (taskTab === 'filtered') params.set('taskTab', 'filtered');
    const query = taskTab === 'all' ? '' : params.toString();
    history.replaceState(
      history.state,
      '',
      `${location.pathname}${query ? `?${query}` : ''}`,
    );
  }, [filters, taskTab, section]);
  const synchronize = useCallback(
    async (fullReplay = false) => {
      if (
        !session ||
        sessionValidation !== 'valid' ||
        !navigator.onLine ||
        document.visibilityState === 'hidden' ||
        syncing.current
      )
        return;
      if (syncRetryTimer.current !== undefined) {
        window.clearTimeout(syncRetryTimer.current);
        syncRetryTimer.current = undefined;
      }
      syncing.current = true;
      const initialTaskCatchUp = sessionStorage.getItem(taskCatchUpSessionKey) === session.userId;
      const finishTaskCatchUp = () => {
        if (
          !initialTaskCatchUp ||
          signingOutRef.current ||
          sessionStorage.getItem(taskCatchUpSessionKey) !== session.userId
        )
          return;
        sessionStorage.removeItem(taskCatchUpSessionKey);
        setTaskSnapshotRevision((revision) => revision + 1);
        setTaskCatchUpPending(false);
      };
      let journalError: unknown;
      const syncJournal = async () => {
        try {
          await drainJournalDataInDependencyOrder(
            session.userId,
            session.csrfToken,
            drainJournalOutbox,
          );
          await synchronizeJournalCiphertext(session.userId);
        } catch (error) {
          journalError = error;
        }
      };
      try {
        if (!initialTaskCatchUp) await syncJournal();
        if (fullReplay) {
          await resyncFromServer(session.csrfToken);
          finishTaskCatchUp();
        } else {
          await drainSequentially(
            session.csrfToken,
            (delay) => {
              syncRetryAttempt.current += 1;
              syncRetryTimer.current = window.setTimeout(() => {
                syncRetryTimer.current = undefined;
                void synchronize();
              }, delay);
            },
            syncRetryAttempt.current,
            finishTaskCatchUp,
          );
          syncRetryAttempt.current = 0;
        }
        if (initialTaskCatchUp) await syncJournal();
        if (journalError) throw journalError;
        setSyncError(undefined);
      } catch (error) {
        setSyncError(error instanceof Error ? error.message : 'Synchronization failed.');
      } finally {
        syncing.current = false;
      }
    },
    [session, sessionValidation],
  );

  useEffect(() => {
    if (!session || sessionValidation !== 'valid') return;
    const fullReplay = fullResyncRequested.current;
    fullResyncRequested.current = false;
    void synchronize(fullReplay);
  }, [session, sessionValidation, synchronize]);

  useEffect(
    () =>
      installForegroundSync({
        target: window,
        document,
        synchronize,
      }),
    [synchronize],
  );

  const revalidateSession = useCallback(async () => {
    if (!session || validatingSession.current) return;
    if (session.userId === 'local-steve') {
      setSessionValidation('valid');
      return;
    }
    validatingSession.current = true;
    try {
      const result = await revalidateProtectedSession({
        lock: () => setSessionValidation('locked'),
        expectedUserId: session.userId,
        validate: validateBrowserSession,
        purge: purgeAllAuthorizedData,
        unlock: () => setSessionValidation('valid'),
        cancelled: () => signingOutRef.current,
      });
      if (result.status === 'valid' && result.session) {
        saveSessionView(result.session);
        setSession(result.session);
      } else if (result.status === 'revoked') setSession(null);
      else if (result.status === 'account_mismatch') setSessionValidation('wrong_account');
      else if (result.status === 'offline_locked' || result.status === 'purge_failed')
        setSessionValidation('retry');
    } finally {
      validatingSession.current = false;
    }
  }, [session]);

  useEffect(() => {
    if (session && sessionValidation === 'locked') void revalidateSession();
  }, [session, sessionValidation, revalidateSession]);

  useEffect(() => {
    const announce = () => {
      const current = navigator.onLine;
      document.documentElement.dataset.online = String(current);
      setOnline(current);
    };
    announce();
    window.addEventListener('online', announce);
    window.addEventListener('offline', announce);
    return () => {
      window.removeEventListener('online', announce);
      window.removeEventListener('offline', announce);
    };
  }, []);

  useEffect(() => {
    if (pending > 0) void synchronize();
  }, [pending, synchronize]);
  useEffect(() => {
    // Browser automation and some WebKit builds dispatch `online` just before
    // navigator.onLine settles. Defer one turn so the guard sees the new state.
    const online = () =>
      window.setTimeout(() => {
        if (session?.userId === 'local-steve') void synchronize();
        else void revalidateSession();
        if (section === 'dashboard') setCompletionReportAttempt((value) => value + 1);
      }, 0);
    window.addEventListener('online', online);
    return () => window.removeEventListener('online', online);
  }, [session?.userId, synchronize, revalidateSession, section]);
  useEffect(() => {
    const visible = () => {
      if (document.visibilityState === 'hidden') {
        hiddenAt.current = Date.now();
        return;
      }
      if (document.visibilityState !== 'visible') return;
      if (session?.userId === 'local-steve') void synchronize();
      else if (shouldRevalidateProtectedSession(hiddenAt.current)) void revalidateSession();
      else void synchronize();
      hiddenAt.current = undefined;
    };
    document.addEventListener('visibilitychange', visible);
    return () => {
      document.removeEventListener('visibilitychange', visible);
      if (syncRetryTimer.current !== undefined) window.clearTimeout(syncRetryTimer.current);
    };
  }, [session?.userId, synchronize, revalidateSession]);

  useEffect(() => {
    const syncRoute = () => {
      const route = parseAppRoute(location.pathname);
      setSection(route.section);
      if (route.section === 'finance') setFinanceRoute(route);
      setSelectedId(route.section === 'tasks' ? route.taskId : undefined);
      setSelectedListId(route.section === 'lists' ? route.listId : undefined);
    };
    window.addEventListener('popstate', syncRoute);
    return () => window.removeEventListener('popstate', syncRoute);
  }, []);

  useEffect(() => {
    const accept = (apply: ApplyUpdate) => setApplyUpdate(() => apply);
    const ready = (event: Event) => {
      const detail = (event as CustomEvent<{ apply?: ApplyUpdate }>).detail;
      if (detail?.apply) accept(detail.apply);
    };
    const unsubscribe = subscribeToServiceWorkerUpdate(accept);
    window.addEventListener('naaseh:update-ready', ready);
    return () => {
      unsubscribe();
      window.removeEventListener('naaseh:update-ready', ready);
    };
  }, []);

  if (checkingSavedSession && !session)
    return (
      <main className="login-page">
        <section className="login-card" role="status">
          Checking your saved session…
        </section>
      </main>
    );

  if (!session)
    return (
      <Login
        onAuthenticated={(next) => {
          saveSessionView(next);
          const requiresCatchUp = next.userId !== 'local-steve';
          if (requiresCatchUp) sessionStorage.setItem(taskCatchUpSessionKey, next.userId);
          else sessionStorage.removeItem(taskCatchUpSessionKey);
          setTaskCatchUpPending(requiresCatchUp);
          setSyncError(undefined);
          setSession(next);
          setSessionValidation('valid');
        }}
      />
    );

  if (sessionValidation !== 'valid')
    return (
      <main className="login-page">
        <section className="login-card" aria-live="polite">
          <h1>Securing your local data</h1>
          <p>
            {sessionValidation === 'locked'
              ? 'Validating your session before unlocking cached tasks…'
              : sessionValidation === 'wrong_account'
                ? `This browser is signed in as another account. Sign in as ${session.displayName} to sync saved changes. Cached tasks remain locked.`
                : 'Your session could not be validated or cleared. Cached tasks remain locked.'}
          </p>
          {(sessionValidation === 'retry' || sessionValidation === 'wrong_account') && (
            <button type="button" onClick={() => void revalidateSession()}>
              Retry validation
            </button>
          )}
        </section>
      </main>
    );

  if (taskCatchUpPending)
    return (
      <main className="login-page">
        <section className="login-card" aria-live="polite">
          <h1>Syncing your tasks</h1>
          <p>
            {!online
              ? 'Reconnect to finish loading your tasks.'
              : syncError
                ? 'Your tasks could not finish syncing. Na’aseh will retry.'
                : 'Downloading your latest task changes…'}
          </p>
          {online && syncError && (
            <button type="button" onClick={() => void synchronize()}>
              Retry sync
            </button>
          )}
        </section>
      </main>
    );

  async function addTask(input: TaskInput & { financeLinkSelections?: FinanceLinkSelection[] }) {
    const { financeLinkSelections, ...task } = input;
    if (!financeLinkSelections?.length) return saveNewTask(task, session!.userId);
    if (!navigator.onLine) {
      const saved = await saveNewTask(task, session!.userId);
      const taskMutation = await db.outbox
        .where('entityId')
        .equals(saved.id)
        .filter((mutation) => mutation.entityType === 'task' && mutation.operation === 'create')
        .first();
      if (!taskMutation)
        throw new Error('Task saved, but its Finance relationships could not be queued.');
      try {
        await queueEncryptedTaskLinks({
          taskId: saved.id,
          taskMutationId: taskMutation.id,
          taskVersion: saved.version,
          actorId: session!.userId,
          selections: financeLinkSelections,
        });
      } catch (error) {
        throw new Error(
          `Task saved, but its Finance relationships still need attention. ${error instanceof Error ? error.message : ''}`.trim(),
        );
      }
      return saved;
    }
    const created = await financeRequest<{
      taskId: string;
      linkStatus: 'applied' | 'pending';
      financialTaskLinkIds: string[];
    }>('/finance/tasks', {
      method: 'POST',
      csrfToken: session!.csrfToken,
      idempotencyKey: crypto.randomUUID(),
      body: JSON.stringify({ task, financeLinkSelections }),
    });
    await resyncFromServer(session!.csrfToken);
    const saved = (await readLocalTaskSnapshot()).tasks.find(({ id }) => id === created.taskId);
    if (!saved) throw new Error('Task saved. Refresh to finish loading it.');
    if (created.linkStatus === 'pending')
      throw new Error('Task saved. Retry its pending Finance links from the task details.');
    return saved;
  }
  async function toggle(task: Task) {
    await completionUndo.save(
      task,
      { status: task.status === 'completed' ? 'open' : 'completed' },
      session!.userId,
    );
  }
  async function updateTaskAndFinanceLinks(
    task: Task,
    patch: Partial<Task>,
    financeLinkSelections?: FinanceLinkSelection[],
  ) {
    const saved = await completionUndo.save(task, patch, session!.userId);
    if (financeLinkSelections === undefined) return;
    if (!navigator.onLine)
      throw new Error('Task changes are saved. Reconnect to update its Finance relationships.');
    await drainSequentially(session!.csrfToken);
    await financeRequest(`/finance/tasks/${encodeURIComponent(task.id)}/finance-links`, {
      method: 'PUT',
      csrfToken: session!.csrfToken,
      idempotencyKey: crypto.randomUUID(),
      body: JSON.stringify({
        expectedTaskVersion: saved.version,
        financeLinkSelections,
      }),
    });
    await resyncFromServer(session!.csrfToken);
  }
  async function moveProjectWork(work: WorkReference, destinationPosition: number) {
    const scope: LocalStackScope =
      projectReportOrder === 'projectRank' &&
      filters.projectId &&
      filters.projectId !== 'unassigned'
        ? { scopeType: 'project', scopeId: filters.projectId }
        : { scopeType: 'overall' };
    const ranked = await selectLocalStackItems({
      ownerId: session!.userId,
      eligibleWork: eligibleStackWork,
      scope,
    });
    const fullScope = ranked.map((item) => item.work.reference);
    const displayed = [...projectDetailRows]
      .sort((left, right) => {
        const leftRank =
          scope.scopeType === 'project' ? (left.projectRank ?? Infinity) : left.overallRank;
        const rightRank =
          scope.scopeType === 'project' ? (right.projectRank ?? Infinity) : right.overallRank;
        return leftRank - rightRank || left.id.localeCompare(right.id);
      })
      .map((item) => item.reference);
    const currentPosition =
      displayed.findIndex(
        (reference) => workReferenceIdentity(reference) === workReferenceIdentity(work),
      ) + 1;
    if (currentPosition < 1 || currentPosition === destinationPosition) return;
    const existing = await readLocalStack(session!.userId, scope);
    const existingIdentities = new Set(existing?.work.map(workReferenceIdentity) ?? []);
    const needsReconciliation =
      !existing ||
      fullScope.length !== existing.work.length ||
      fullScope.some((reference) => !existingIdentities.has(workReferenceIdentity(reference)));
    const current = needsReconciliation
      ? await initializeLocalStack({
          ownerId: session!.userId,
          scope,
          version: existing?.version ?? 0,
          work: fullScope,
        })
      : existing;
    const isFiltered = displayed.length !== fullScope.length;
    const destinationIndex = Math.max(0, Math.min(displayed.length - 1, destinationPosition - 1));
    const remaining = current.work.filter(
      (reference) => workReferenceIdentity(reference) !== workReferenceIdentity(work),
    );
    const fullDestinationIndex = Math.max(0, Math.min(remaining.length, destinationPosition - 1));
    const beforeWork = remaining[fullDestinationIndex - 1];
    const afterWork = remaining[fullDestinationIndex];
    await queuePersonalStackReorder({
      ownerId: session!.userId,
      scope,
      baseVersion: current.version,
      move: isFiltered
        ? {
            kind: 'filtered_permutation',
            movedWork: work,
            destinationIndex,
            affectedWork: displayed,
            filterBasis: {
              ...(filters.urgencies.length ? { urgencies: filters.urgencies } : {}),
              ...(taskAssigneeIds(filters).length ? { assigneeIds: taskAssigneeIds(filters) } : {}),
              ...(filters.groupIds?.length ? { groupIds: filters.groupIds } : {}),
              match: filters.match ?? 'all',
              ...(filters.projectId ? { projectId: filters.projectId } : {}),
              ...(filters.progress && filters.progress !== 'all'
                ? { progress: filters.progress }
                : {}),
              lifecycle: 'active',
              contentType: 'all',
            },
          }
        : {
            kind: 'simple_move',
            movedWork: work,
            ...(beforeWork ? { beforeWork } : {}),
            ...(afterWork ? { afterWork } : {}),
          },
    });
    const moved = eligibleStackWork.find(
      (item) => workReferenceIdentity(item.reference) === workReferenceIdentity(work),
    );
    setStackAnnouncement(
      `Moved ${moved?.label ?? 'work'} to position ${destinationPosition} of ${displayed.length}.`,
    );
  }

  return (
    <UserDirectoryContext.Provider value={directoryUsers}>
      <div className="app-shell">
        {reviewConflicts && (
          <ConflictReview close={() => setReviewConflicts(false)} synchronize={synchronize} />
        )}
        {completionUndo.notice}
        <UpdatePrompt
          waiting={Boolean(applyUpdate)}
          apply={async () => {
            if (!(await safeToActivateUpdate(false)))
              throw new Error('Save your open edits, then retry the update.');
            try {
              await applyUpdate?.();
            } catch {
              throw new Error(
                'The update could not be applied. Your saved work is safe. Try again.',
              );
            }
            setApplyUpdate(undefined);
          }}
        />
        <header className={`topbar${headerCollapsed ? ' topbar-collapsed' : ''}`}>
          <img src="/naaseh_logo.png" alt="Na'aseh — We will do it" />
          <div className="topbar-actions">
            <div className="sync-state">
              <SyncStatus
                online={online}
                pending={pending}
                pendingItems={pendingSyncItems}
                history={syncHistory}
                conflicts={conflicts}
                reviewConflicts={() => setReviewConflicts(true)}
                error={
                  taskResult?.unreadable.length
                    ? `${taskResult.unreadable.length} saved task(s) cannot be read on this device. Their original data is preserved. Connect and retry to recover server copies. ${syncError ?? ''}`
                    : syncError
                }
                retry={() => void synchronize()}
              />
            </div>
            <nav aria-label="Main navigation">
              <TasksNavigation section={section} navigate={(next) => navigate({ section: next })} />
              <ListsNavigation section={section} navigate={(next) => navigate({ section: next })} />
              <FinanceNavigation
                active={section === 'finance'}
                navigate={(route) => navigate(route)}
              />
              <button
                className="quiet"
                aria-current={section === 'journal' ? 'page' : undefined}
                onClick={() => navigate({ section: 'journal' })}
              >
                Journal
              </button>
              <button
                className="quiet"
                aria-current={section === 'search' ? 'page' : undefined}
                onClick={() => navigate({ section: 'search' })}
              >
                Search
              </button>
              <AdminNavigation
                isAdmin={session.role === 'admin'}
                section={section}
                navigate={(next) => navigate({ section: next })}
              />
            </nav>
            <button
              className="quiet signed-in-user"
              aria-label={`Signed in as ${session.displayName}. Open profile`}
              aria-current={section === 'profile' ? 'page' : undefined}
              onClick={() => navigate({ section: 'profile' })}
            >
              <UserAvatar userId={session.userId} displayName={session.displayName} showName />
            </button>
            <button
              className="quiet"
              disabled={signingOut}
              title={
                pending > 0 || savedConflictCount > 0
                  ? 'Signing out may discard changes that have not synchronized.'
                  : undefined
              }
              onClick={() => {
                if (!confirmSignOutWithUnsyncedData(pending, savedConflictCount)) return;
                signingOutRef.current = true;
                setSigningOut(true);
                void signOutBrowser(session.csrfToken)
                  .then(() => {
                    setSession(null);
                    setSessionValidation('valid');
                  })
                  .catch(() => setSessionValidation('retry'))
                  .finally(() => {
                    signingOutRef.current = false;
                    setSigningOut(false);
                  });
              }}
            >
              {signingOut ? 'Signing out…' : 'Sign out'}
            </button>
          </div>
        </header>
        <main>
          {section === 'finance' ? (
            <FinanceAccessBoundary
              ownerId={session.userId}
              csrfToken={session.csrfToken}
              onCancel={() => {
                history.pushState({}, '', '/');
                setSection('tasks');
              }}
            >
              <FinanceLandingPage
                ownerId={session.userId}
                role={session.role}
                csrfToken={session.csrfToken}
                route={financeRoute}
                navigate={(route, state) => navigate(route, false, state)}
              />
            </FinanceAccessBoundary>
          ) : section === 'journal' ? (
            <JournalPage
              ownerId={session.userId}
              csrfToken={session.csrfToken}
              tasks={tasks}
              unlockedKey={journalKey}
              onUnlockedKeyChange={changeJournalKey}
            />
          ) : section === 'search' ? (
            <CombinedSearchPage
              tasks={tasks}
              lists={lists}
              items={listItems}
              directory={directoryItems}
              categories={categories}
              projects={projects}
              openTask={(taskId) => navigate({ section: 'tasks', taskId })}
              openList={(listId) => navigate({ section: 'lists', listId })}
              currentUserId={session.userId}
              currentUserGroupIds={joinedGroupOptions.map((group) => group.id)}
            />
          ) : section === 'stack' ? (
            <PersonalStackPage
              scope={stackScope}
              projects={projects
                .filter((project) => project.lifecycle === 'active')
                .map((project) => ({ id: project.id, name: project.name }))}
              projectRecords={projects}
              categories={categories}
              assignees={assignees}
              groups={groups.map((group) => ({ id: group.id, name: group.name }))}
              currentUserId={session.userId}
              currentUserGroupIds={joinedGroupOptions.map((group) => group.id)}
              parentTasks={tasks}
              groupOptions={joinedGroupOptions}
              defaultAssigneeId={session.userId}
              workloadTree={workloadTree}
              createTask={addTask}
              csrfToken={session.csrfToken}
              updateTask={async (task, patch) => {
                await completionUndo.save(task, patch, session.userId);
              }}
              items={
                remoteStackItems ??
                rankedStackItems.map(({ work, rank }) => ({
                  reference: work.reference,
                  label: work.label,
                  urgency: work.urgency,
                  ...(work.dueDate ? { dueDate: work.dueDate } : {}),
                  overallPosition: rank.overallPosition,
                  ...(rank.projectPosition === undefined
                    ? {}
                    : { projectPosition: rank.projectPosition }),
                }))
              }
              announcement={stackAnnouncement}
              pendingOperationIds={pendingStackOperations.map((operation) => operation.operationId)}
              conflictCount={stackConflicts.length}
              {...(lastStackSyncedAt ? { lastSyncedAt: lastStackSyncedAt } : {})}
              filters={{ ...filters, contentType: 'todos' }}
              changeFilters={(next) => setFilters({ ...next, contentType: 'todos' })}
              changeScope={setStackScope}
              {...(stackReadError ? { readError: stackReadError } : {})}
              retryRead={() => setStackReadAttempt((value) => value + 1)}
              restartRead={() => setStackReadAttempt((value) => value + 1)}
              move={async (work, destinationPosition) => {
                const displayed =
                  remoteStackItems?.map((item) => item.reference) ??
                  rankedStackItems.map((item) => item.work.reference);
                const fullScope = allRankedStackItems.map((item) => item.work.reference);
                const currentPosition =
                  displayed.findIndex(
                    (reference) => workReferenceIdentity(reference) === workReferenceIdentity(work),
                  ) + 1;
                if (currentPosition < 1 || currentPosition === destinationPosition) return;
                const existing = await readLocalStack(session.userId, stackScope);
                const existingIdentities = new Set(existing?.work.map(workReferenceIdentity) ?? []);
                const needsReconciliation =
                  !existing ||
                  fullScope.length !== existing.work.length ||
                  fullScope.some(
                    (reference) => !existingIdentities.has(workReferenceIdentity(reference)),
                  );
                const current = needsReconciliation
                  ? await initializeLocalStack({
                      ownerId: session.userId,
                      scope: stackScope,
                      version: existing?.version ?? 0,
                      work: fullScope,
                    })
                  : existing;
                const isFiltered = displayed.length !== fullScope.length;
                const destinationIndex = Math.max(
                  0,
                  Math.min(displayed.length - 1, destinationPosition - 1),
                );
                const remaining = current.work.filter(
                  (reference) => workReferenceIdentity(reference) !== workReferenceIdentity(work),
                );
                const fullDestinationIndex = Math.max(
                  0,
                  Math.min(remaining.length, destinationPosition - 1),
                );
                const beforeWork = remaining[fullDestinationIndex - 1];
                const afterWork = remaining[fullDestinationIndex];
                const queryHash = isFiltered ? await searchBasisHash(filters.query) : undefined;
                await queuePersonalStackReorder({
                  ownerId: session.userId,
                  scope: stackScope,
                  baseVersion: current.version,
                  move: isFiltered
                    ? {
                        kind: 'filtered_permutation',
                        movedWork: work,
                        destinationIndex,
                        affectedWork: displayed,
                        filterBasis: {
                          ...(filters.urgencies.length ? { urgencies: filters.urgencies } : {}),
                          ...(filters.from ? { from: filters.from } : {}),
                          ...(filters.to ? { to: filters.to } : {}),
                          ...(taskAssigneeIds(filters).length
                            ? { assigneeIds: taskAssigneeIds(filters) }
                            : {}),
                          ...(filters.groupIds?.length ? { groupIds: filters.groupIds } : {}),
                          match: filters.match ?? 'all',
                          ...(filters.categoryId ? { categoryId: filters.categoryId } : {}),
                          ...(filters.projectId ? { projectId: filters.projectId } : {}),
                          ...(filters.progress && filters.progress !== 'all'
                            ? { progress: filters.progress }
                            : {}),
                          lifecycle: 'active',
                          contentType: 'todos',
                          ...(queryHash ? { searchBasisHash: queryHash } : {}),
                        },
                      }
                    : {
                        kind: 'simple_move',
                        movedWork: work,
                        ...(beforeWork ? { beforeWork } : {}),
                        ...(afterWork ? { afterWork } : {}),
                      },
                });
                const moved = eligibleStackWork.find(
                  (item) => workReferenceIdentity(item.reference) === workReferenceIdentity(work),
                );
                const scopeName =
                  stackScope.scopeType === 'overall'
                    ? 'Overall stack'
                    : `${projects.find((project) => project.id === stackScope.scopeId)?.name ?? 'Project'} Project stack`;
                setStackAnnouncement(
                  `Moved ${moved?.label ?? 'work'} to position ${destinationPosition} of ${displayed.length} in ${scopeName}.`,
                );
              }}
              reapplyConflicts={async () => {
                for (const conflict of stackConflicts)
                  await resolveLocalStackConflict(conflict.id, 'reapply');
                setRemoteStackItems(undefined);
              }}
              discardConflicts={async () => {
                for (const conflict of stackConflicts)
                  await resolveLocalStackConflict(conflict.id, 'discard');
                setStackReadAttempt((value) => value + 1);
              }}
            />
          ) : section === 'profile' ? (
            <ProfilePage
              csrfToken={session.csrfToken}
              role={session.role}
              userId={session.userId}
              refreshUsers={refreshUsers}
            />
          ) : section === 'admin' || section === 'admin-categories' ? (
            session.role !== 'admin' ? (
              <section role="alert" className="panel">
                <h1>Administrator access required</h1>
                <p>Your account cannot open system administration.</p>
              </section>
            ) : section === 'admin' ? (
              <>
                {adminLoadError && (
                  <div role="alert">
                    {adminLoadError}
                    <button onClick={() => setAdminLoadAttempt((attempt) => attempt + 1)}>
                      Retry loading users
                    </button>
                  </div>
                )}
                <UsersAdminPage
                  users={adminUsers}
                  currentUserId={session.userId}
                  online={online}
                  {...(adminUsersCursor
                    ? {
                        nextCursor: adminUsersCursor,
                        loadMore: async () => {
                          const page = await listAdminUsersPage(
                            session.csrfToken,
                            adminUsersCursor,
                          );
                          setAdminUsers((users) => [
                            ...users,
                            ...page.items.filter(
                              (item) => !users.some((user) => user.id === item.id),
                            ),
                          ]);
                          setAdminUsersCursor(page.nextCursor);
                        },
                      }
                    : {})}
                  create={async (input) => {
                    const created = await createAdminUser(input, session.csrfToken);
                    void refreshUsers().catch(() => undefined);
                    setAdminUsers((users) => [
                      ...users.filter((user) => user.id !== created.id),
                      created,
                    ]);
                  }}
                  toggle={async (userId, active, version) => {
                    const updated = await changeAdminUserStatus(
                      userId,
                      active,
                      session.csrfToken,
                      version,
                    );
                    void refreshUsers().catch(() => undefined);
                    setAdminUsers((users) =>
                      users.map((user) => (user.id === userId ? updated : user)),
                    );
                  }}
                  update={async (userId, input, version) => {
                    const updated = await updateAdminUser(
                      userId,
                      input,
                      session.csrfToken,
                      version,
                    );
                    void refreshUsers().catch(() => undefined);
                    setAdminUsers((users) =>
                      users.map((user) => (user.id === userId ? updated : user)),
                    );
                  }}
                />
              </>
            ) : (
              <CategoriesAdminPage
                categories={categories}
                projects={projects}
                assignees={assignees}
                createCategory={async (value) => {
                  await saveNewLocalCategory(value);
                }}
                updateCategory={async (category, patch) => {
                  await updateLocalCategory(category, patch);
                }}
                createProject={async (value) => {
                  await saveNewLocalProject(value);
                }}
                updateProject={async (project, patch) => {
                  await updateLocalProject(project, patch);
                }}
                actorId={session.userId}
                csrfToken={session.csrfToken}
                changeCategoryLifecycle={(category, action, actorId) =>
                  void changeLocalCategoryLifecycle(category, action, actorId)
                }
                changeProjectLifecycle={(project, action, actorId) =>
                  void changeLocalProjectLifecycle(project, action, actorId)
                }
              />
            )
          ) : section === 'groups' ? (
            <GroupPage
              groups={groups}
              online={online}
              users={directoryUsers}
              create={async (name, pin) => {
                await createRemoteGroup(name, pin, session.csrfToken);
              }}
              rename={async (group, name) => {
                await renameRemoteGroup(group, name, session.csrfToken);
              }}
              join={async (group, pin) => {
                await joinRemoteGroup(group, pin, session.csrfToken);
              }}
              read={readGroupMembers}
              addMember={async (group, userId) => {
                await addRemoteGroupMember(group, userId, session.csrfToken);
              }}
              removeMember={async (group, userId) => {
                await removeRemoteGroupMember(group, userId, session.csrfToken);
              }}
              deleteGroup={async (group) => {
                await deleteRemoteGroup(group, session.csrfToken);
              }}
            />
          ) : section === 'projects' ? (
            <ProjectTree
              tree={workloadTree}
              selectedUrgencies={filters.urgencies}
              changeUrgencies={(urgencies) =>
                setFilters((current) => ({
                  ...current,
                  urgencies: urgencies as Filters['urgencies'],
                }))
              }
              detailRows={projectDetailRows}
              detailScope={
                filters.projectId === 'unassigned'
                  ? 'unassigned'
                  : filters.projectId
                    ? 'project'
                    : 'category'
              }
              orderBy={projectReportOrder}
              changeOrder={setProjectReportOrder}
              move={moveProjectWork}
              announcement={stackAnnouncement}
            />
          ) : section === 'dashboard' ? (
            <CompletionDashboard
              events={completionEvents}
              tasks={tasks}
              categories={categories}
              projects={projects}
              groups={joinedGroupOptions.map((group) => ({ id: group.id, name: group.label }))}
              assignees={assignees}
              pending={pending}
              {...(completionReport
                ? { urgencyCounts: completionReport.urgencyCounts, remoteReport: completionReport }
                : {})}
              selectedUrgencies={completionFilters.urgencies}
              changeFilters={setCompletionFilters}
              detailRows={completionDetailRows}
              orderBy="completedAt"
              {...(completionReportState ? { reportState: completionReportState } : {})}
              retry={() => setCompletionReportAttempt((value) => value + 1)}
              restart={() => setCompletionReportAttempt((value) => value + 1)}
              refreshAfterReconnect={() => setCompletionReportAttempt((value) => value + 1)}
            />
          ) : section === 'archive' ? (
            <ArchivePage
              entries={archive}
              csrfToken={session.csrfToken}
              filters={filters}
              changeFilters={setFilters}
              categories={categories}
              projects={projects}
              assignees={assignees}
              groups={groups.map((group) => ({ id: group.id, name: group.name }))}
              currentUserId={session.userId}
              currentUserGroupIds={joinedGroupOptions.map((group) => group.id)}
              restore={async (entry) => {
                if (entry.task)
                  await completionUndo.save(entry.task, { status: 'open' }, session.userId);
                if (entry.list)
                  await updateLocalList(entry.list, { status: 'active', lifecycle: 'active' });
                if (entry.listItem)
                  await updateLocalListItem(entry.listItem, { status: 'open' }, session.userId);
              }}
            />
          ) : section === 'directory' ? (
            <GlobalDirectoryPage
              actorId={session.userId}
              lists={lists.filter((list) => list.lifecycle !== 'archived')}
              addToList={async (listId, item) => {
                await addLocalListItem(listId, { name: item.name }, session.userId, item);
              }}
            />
          ) : section === 'lists' ? (
            <ListPage
              csrfToken={session.csrfToken}
              lists={lists.filter((list) => list.lifecycle !== 'archived')}
              items={listItems}
              {...(selectedListId ? { selectedId: selectedListId } : {})}
              openList={(list) => navigate({ section: 'lists', listId: list.id })}
              openArchive={() => navigate({ section: 'archive' })}
              openGroups={() => navigate({ section: 'groups' })}
              currentUserId={session.userId}
              groups={joinedGroupOptions.map((group) => ({ id: group.id, name: group.label }))}
              categories={categories}
              projects={projects}
              createList={async (name, projectId, urgency, categoryId) => {
                return saveNewList(name, session.userId, projectId, urgency, categoryId);
              }}
              addItem={async (listId, input) => {
                return addLocalListItem(listId, input, session.userId);
              }}
              changeList={async (list, patch) => {
                await updateLocalList(list, patch);
              }}
              editItem={(item, input) => {
                void editLocalListItem(item, input, session.userId);
              }}
              resetItem={(item) => {
                void resetLocalListItemOverrides(item);
              }}
              promoteItem={(item, name) => {
                void saveDirectoryItem({ name, amountMinor: null }, session.userId).then(
                  (directory) => linkLocalListItemToDirectory(item, directory, session.userId),
                );
              }}
              reorderItems={(ordered) => {
                void reorderLocalListItems(ordered);
              }}
              moveItem={(item, destinationListId) => {
                void moveLocalListItem(item, destinationListId, session.userId);
              }}
              copyReady={() => {
                void synchronize();
              }}
              toggle={(item) => {
                void updateLocalListItem(
                  item,
                  { status: item.status === 'completed' ? 'open' : 'completed' },
                  session.userId,
                );
              }}
              remove={(item) => {
                void updateLocalListItem(item, { status: 'removed' }, session.userId);
              }}
            />
          ) : (
            <>
              <section className="welcome">
                <div>
                  <p className="eyebrow">My tasks</p>
                  <h1>Ready when you are, {session.displayName.trim().split(/\s+/u)[0]}.</h1>
                </div>
                <ViewSwitcher
                  view={view}
                  change={(next) => {
                    setView(next);
                    void saveView(next);
                  }}
                />
              </section>
              <TaskForm
                save={addTask}
                csrfToken={session.csrfToken}
                categories={categories}
                projects={projects}
                assignees={assignees}
                parentTasks={tasks}
                groupOptions={joinedGroupOptions}
                defaultAssigneeId={session.userId}
                financeOptions={financeOptions}
              />
              <div className="view-toggle" role="group" aria-label="Task browsing">
                <button aria-pressed={taskTab === 'all'} onClick={() => setTaskTab('all')}>
                  My tasks and groups
                </button>
                <button
                  aria-pressed={taskTab === 'filtered'}
                  onClick={() => setTaskTab('filtered')}
                >
                  Filtered tasks
                </button>
              </div>
              {taskTab === 'filtered' && (
                <>
                  <section className="filters" aria-label="Search and filters">
                    <TaskSearchBar
                      value={filters.query}
                      setValue={(query) => setFilters({ ...filters, query })}
                      count={visible.length + matchingLists.length}
                    />
                    <TaskFilters
                      value={filters}
                      tasks={tasks}
                      change={setFilters}
                      resultCount={visible.length + matchingLists.length}
                      categories={categories}
                      projects={projects}
                      assignees={assignees}
                      groups={groups.map((group) => ({ id: group.id, name: group.name }))}
                      currentUserId={session.userId}
                      currentUserGroupIds={joinedGroupOptions.map((group) => group.id)}
                    />
                    {(filters.query ||
                      filters.from ||
                      filters.to ||
                      filters.datePresets?.length ||
                      filters.assigneeId ||
                      filters.assigneeIds?.length ||
                      filters.groupIds?.length ||
                      filters.categoryId ||
                      filters.projectId ||
                      filters.parentId ||
                      filters.urgencies.length > 0 ||
                      (filters.contentType && filters.contentType !== 'all') ||
                      (filters.lifecycle && filters.lifecycle !== 'active') ||
                      (filters.progress && filters.progress !== 'all')) && (
                      <button className="quiet" onClick={() => setFilters(emptyFilters)}>
                        Clear filters
                      </button>
                    )}
                  </section>
                  <SearchResults
                    lists={matchingLists}
                    items={listItems}
                    open={(list) => navigate({ section: 'lists', listId: list.id })}
                  />
                </>
              )}
              {view === 'list' ? (
                <TaskListPage
                  csrfToken={session.csrfToken}
                  categories={categories}
                  projects={projects}
                  assignees={assignees}
                  parentTasks={tasks}
                  groupOptions={joinedGroupOptions}
                  groups={groups.map((group) => ({ id: group.id, name: group.name }))}
                  defaultAssigneeId={session.userId}
                  currentUserId={session.userId}
                  financeOptions={financeOptions}
                  tasks={visible}
                  collapseFutureTasks={taskTab === 'all'}
                  loading={taskResult === undefined}
                  {...(!tasks.length && taskResult?.unreadable.length
                    ? { error: 'Saved tasks need recovery.' }
                    : {})}
                  selected={tasks.find((item) => item.id === selectedId)}
                  revisions={revisions}
                  onToggle={toggle}
                  onSelect={(task) => {
                    history.pushState(
                      {},
                      '',
                      `/tasks/${encodeURIComponent(task.id)}${location.search}`,
                    );
                    setSelectedId(task.id);
                  }}
                  onClose={() => {
                    history.pushState({}, '', `/${location.search}`);
                    setSelectedId(undefined);
                  }}
                  onUpdate={updateTaskAndFinanceLinks}
                />
              ) : (
                <PostItBoard
                  tasks={visible}
                  parentTasks={tasks}
                  groupOptions={joinedGroupOptions}
                  groups={groups.map((group) => ({ id: group.id, name: group.name }))}
                  categories={categories}
                  projects={projects}
                  assignees={assignees}
                  currentUserId={session.userId}
                  csrfToken={session.csrfToken}
                  onToggle={toggle}
                  onUpdate={async (task, patch) => {
                    await completionUndo.save(task, patch, session.userId);
                  }}
                />
              )}
            </>
          )}
        </main>
      </div>
    </UserDirectoryContext.Provider>
  );
}
