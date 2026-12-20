import { useState } from 'react';
import type { CategoryRecord, Project, Task, TaskInput, WorkReference } from '@naaseh/domain';
import type { LocalStackScope } from '../../db/personal-stack-repository.js';
import { StackList } from './StackList.js';
import type { StackDisplayItem } from './StackRow.js';
import { StackScopePicker, type StackProjectOption } from './StackScopePicker.js';
import { TaskFilters } from '../search/TaskFilters.js';
import type { Filters } from '../../search/task-search.js';
import { TaskForm } from '../tasks/TaskForm.js';
import type { AssigneeOption } from '../../components/AssigneePicker.js';
import { TaskEditDialog } from '../tasks/TaskEditDialog.js';
import type { ReturnTypeWorkloadTree } from '../projects/project-tree-types.js';
import { AttachmentPanelForParent } from '../attachments/AttachmentPanelForParent.js';
import { ProjectStatus } from '../projects/ProjectStatus.js';

export interface PersonalStackPageProps {
  scope: LocalStackScope;
  projects: readonly StackProjectOption[];
  projectRecords?: readonly Project[];
  categories?: readonly CategoryRecord[];
  assignees?: readonly AssigneeOption[];
  parentTasks?: readonly Task[];
  groupOptions?: readonly { id: string; label: string; context?: string }[];
  groups?: readonly { id: string; name: string }[];
  currentUserId?: string;
  currentUserGroupIds?: readonly string[];
  defaultAssigneeId?: string;
  items: readonly StackDisplayItem[];
  announcement: string;
  pendingOperationIds: readonly string[];
  conflictCount: number;
  lastSyncedAt?: string;
  changeScope: (scope: LocalStackScope) => void;
  move: (work: WorkReference, destinationPosition: number) => void | Promise<void>;
  reapplyConflicts?: () => void | Promise<void>;
  discardConflicts?: () => void | Promise<void>;
  filters?: Filters;
  changeFilters?: (filters: Filters) => void;
  createTask?: (task: TaskInput) => Promise<Task | void>;
  csrfToken?: string;
  updateTask?: (task: Task, patch: Partial<Task>) => Promise<void>;
  readError?: 'invalid_cursor' | 'expired_cursor' | 'context_changed' | 'failed' | 'timeout';
  retryRead?: () => void;
  restartRead?: () => void;
  workloadTree?: ReturnTypeWorkloadTree;
}

export function formatStackSyncTime(
  value: string,
  timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone,
) {
  return new Intl.DateTimeFormat(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
    timeZone,
    timeZoneName: 'short',
  }).format(new Date(value));
}

const readErrorCopy = {
  invalid_cursor: 'Invalid filtered stack cursor.',
  expired_cursor: 'The filtered stack cursor expired.',
  context_changed: 'The stack or access context changed; restart the filtered read.',
  failed: 'Unable to read the filtered stack.',
  timeout: 'The filtered stack read timed out.',
} as const;

export function PersonalStackPage({
  scope,
  projects,
  projectRecords = [],
  categories = [],
  assignees = [],
  parentTasks = [],
  groupOptions = [],
  groups = [],
  currentUserId,
  currentUserGroupIds = [],
  defaultAssigneeId,
  items,
  announcement,
  pendingOperationIds,
  conflictCount,
  lastSyncedAt,
  changeScope,
  move,
  reapplyConflicts,
  discardConflicts,
  filters,
  changeFilters,
  createTask,
  csrfToken,
  updateTask,
  readError,
  retryRead,
  restartRead,
  workloadTree,
}: PersonalStackPageProps) {
  const pendingCount = pendingOperationIds.length;
  const [editingId, setEditingId] = useState<string>();
  const [resolutionError, setResolutionError] = useState('');
  const [resolving, setResolving] = useState(false);
  const resolve = async (action: () => void | Promise<void>) => {
    setResolving(true);
    setResolutionError('');
    try {
      await action();
    } catch (error) {
      setResolutionError(
        error instanceof Error ? error.message : 'Unable to resolve the stack change.',
      );
    } finally {
      setResolving(false);
    }
  };
  const editing = parentTasks.find((task) => task.id === editingId);
  return (
    <section className="personal-stack-page projects-page">
      <header className="personal-stack-header projects-header">
        <div>
          <p className="eyebrow">My priorities</p>
          <h1>Personal Stack</h1>
          <p>View and order tasks assigned to you or associated with your groups.</p>
        </div>
        <StackScopePicker scope={scope} projects={projects} change={changeScope} />
      </header>

      {workloadTree ? (
        <details className="stack-workload-overview">
          <summary>Category and project overview</summary>
          <ul>
            {workloadTree.categories.map(({ category, count, projects: categoryProjects }) => (
              <li key={category.id}>
                <strong>{category.name}</strong>
                <span>
                  {count.taskCount} to-dos · {count.listCount} lists
                </span>
                {categoryProjects.length ? (
                  <ul>
                    {categoryProjects.map(({ project, count: projectCount }) => (
                      <li key={project.id}>
                        <strong>{project.name}</strong>
                        <span>
                          {projectCount.taskCount} to-dos · {projectCount.listCount} lists
                        </span>
                        <ProjectStatus
                          project={project}
                          remaining={projectCount.taskCount + projectCount.listCount}
                        />
                      </li>
                    ))}
                  </ul>
                ) : null}
              </li>
            ))}
            <li>
              <strong>Unassigned</strong>
              <span>
                {workloadTree.unassigned.taskCount} to-dos · {workloadTree.unassigned.listCount}{' '}
                lists
              </span>
            </li>
          </ul>
        </details>
      ) : null}

      {createTask ? (
        <details className="stack-task-composer">
          <summary>New task</summary>
          <TaskForm
            save={createTask}
            {...(csrfToken ? { csrfToken } : {})}
            categories={categories}
            projects={projectRecords}
            assignees={assignees}
            parentTasks={parentTasks}
            groupOptions={groupOptions}
            {...(defaultAssigneeId ? { defaultAssigneeId } : {})}
            submitLabel="Add to stack"
          />
        </details>
      ) : null}

      {filters && changeFilters ? (
        <section className="filters projects-filter-panel" aria-label="Search and filters">
          <TaskFilters
            value={filters}
            change={changeFilters}
            resultCount={items.length}
            categories={categories}
            projects={projectRecords}
            assignees={assignees}
            groups={groups}
            {...(currentUserId ? { currentUserId } : {})}
            currentUserGroupIds={currentUserGroupIds}
            contentType="tasks"
          />
        </section>
      ) : null}

      <div className="visually-hidden" aria-live="polite" aria-atomic="true">
        {announcement}
      </div>

      <div className="stack-sync-state" role="status" aria-live="polite">
        {pendingCount > 0
          ? `${pendingCount} change${pendingCount === 1 ? '' : 's'} pending synchronization`
          : conflictCount > 0
            ? `${conflictCount} stack change${conflictCount === 1 ? '' : 's'} need synchronization attention`
            : lastSyncedAt
              ? `Stack changes synced · Last sync ${formatStackSyncTime(lastSyncedAt)}`
              : 'No stack changes have been synced yet'}
      </div>

      {conflictCount > 0 ? (
        <div className="stack-conflict" role="alert">
          <p>
            {conflictCount} stack conflict{conflictCount === 1 ? '' : 's'} need your attention.
          </p>
          {reapplyConflicts ? (
            <button
              type="button"
              disabled={resolving}
              onClick={() => void resolve(reapplyConflicts)}
            >
              Reapply
            </button>
          ) : null}
          {discardConflicts ? (
            <button
              type="button"
              disabled={resolving}
              onClick={() => void resolve(discardConflicts)}
            >
              Discard
            </button>
          ) : null}
          {resolutionError && <p role="alert">{resolutionError}</p>}
        </div>
      ) : null}

      {readError ? (
        <div role="alert">
          <p>{readErrorCopy[readError]}</p>
          {readError === 'failed' || readError === 'timeout' ? (
            retryRead ? (
              <button onClick={retryRead}>Retry filtered read</button>
            ) : null
          ) : restartRead ? (
            <button onClick={restartRead}>Restart filtered read</button>
          ) : null}
        </div>
      ) : null}

      <StackList
        items={items}
        scope={scope}
        move={move}
        {...(updateTask ? { editTask: setEditingId } : {})}
      />
      {editing && updateTask ? (
        <TaskEditDialog
          task={editing}
          {...(csrfToken ? { csrfToken } : {})}
          categories={categories}
          projects={projectRecords}
          assignees={assignees}
          parentTasks={parentTasks}
          groupOptions={groupOptions}
          save={(patch) => updateTask(editing, patch)}
          close={() => setEditingId(undefined)}
          primaryContent={
            csrfToken ? (
              <AttachmentPanelForParent
                parentType="task"
                parentId={editing.id}
                csrfToken={csrfToken}
              />
            ) : undefined
          }
        />
      ) : null}
    </section>
  );
}
