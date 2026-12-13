import type { CategoryRecord, Project, Task } from '@naaseh/domain';
import { describe, expect, it, vi } from 'vitest';
import {
  sortTasksForTable,
  type TaskListSortKey,
} from '../../src/features/tasks/task-list-sort.js';

const categories = [
  { id: 'category-b', name: 'Home' },
  { id: 'category-a', name: 'Clients' },
] as CategoryRecord[];
const projects = [
  { id: '01J00000000000000000000001', name: 'Zebra', categoryId: 'category-b' },
  { id: '01J00000000000000000000002', name: 'Alpha', categoryId: 'category-a' },
] as Project[];
const task = (label: string, patch: Partial<Task> = {}) =>
  ({
    id: `01J0000000000000000000000${label.length}`,
    ownerId: 'owner',
    label,
    memo: '',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    visibility: 'public',
    urgency: 'medium',
    percentComplete: 0,
    status: 'open',
    version: 1,
    ...patch,
  }) as Task;

const tasks = [
  task('No assignment', { urgency: 'medium' }),
  task('Zebra work', {
    projectId: projects[0]!.id,
    urgency: 'critical',
    dueKind: 'date',
    dueDate: '2026-12-02',
  }),
  task('Alpha work', {
    projectId: projects[1]!.id,
    urgency: 'low',
    dueKind: 'date',
    dueDate: '2026-12-01',
  }),
];

describe('task list sorting', () => {
  it('orders the default table by overdue priority, then upcoming date and priority', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 12, 12));

    try {
      const nextDay = new Date(2026, 11, 13, 17).toISOString();
      const defaultOrder = [
        task('Undated critical', { urgency: 'critical' }),
        task('Future critical', { urgency: 'critical', dueKind: 'date', dueDate: '2026-12-14' }),
        task('Upcoming medium', { dueKind: 'timed', dueAt: nextDay }),
        task('Overdue medium', { dueKind: 'date', dueDate: '2026-12-10' }),
        task('Upcoming high', { urgency: 'high', dueKind: 'timed', dueAt: nextDay }),
        task('Overdue high', {
          urgency: 'high',
          dueKind: 'timed',
          dueAt: new Date(2026, 11, 12, 9).toISOString(),
        }),
      ];

      expect(
        sortTasksForTable(defaultOrder, undefined, categories, projects).map(({ label }) => label),
      ).toEqual([
        'Overdue high',
        'Overdue medium',
        'Upcoming high',
        'Upcoming medium',
        'Future critical',
        'Undated critical',
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('sorts timed tasks by their local due date before later date-only tasks', () => {
    const mixedDueTasks = [
      task('Later date only', {
        dueKind: 'date',
        dueDate: '2026-10-25',
      }),
      task('Today at 5 PM', {
        dueKind: 'timed',
        dueAt: '2026-10-12T23:00:00.000Z',
        dueTimeZone: 'America/Denver',
      }),
      task('Today at 1 PM', {
        dueKind: 'timed',
        dueAt: '2026-10-12T19:00:00.000Z',
        dueTimeZone: 'America/Denver',
      }),
    ];

    expect(
      sortTasksForTable(
        mixedDueTasks,
        { key: 'due', direction: 'ascending' },
        categories,
        projects,
      ).map(({ label }) => label),
    ).toEqual(['Today at 1 PM', 'Today at 5 PM', 'Later date only']);
  });

  it('puts timed tasks ahead of date-only tasks on the same day', () => {
    const sameDay = [
      task('Date only', { dueKind: 'date', dueDate: '2026-10-12' }),
      task('At 5 PM', {
        dueKind: 'timed',
        dueAt: '2026-10-12T23:00:00.000Z',
        dueTimeZone: 'America/Denver',
      }),
      task('At 1 PM', {
        dueKind: 'timed',
        dueAt: '2026-10-12T19:00:00.000Z',
        dueTimeZone: 'America/Denver',
      }),
    ];

    for (const key of ['due', 'priority'] as const)
      expect(
        sortTasksForTable(sameDay, { key, direction: 'ascending' }, categories, projects).map(
          ({ label }) => label,
        ),
      ).toEqual(['At 1 PM', 'At 5 PM', 'Date only']);
  });

  it.each([
    [
      'due',
      ['Alpha work', 'Zebra work', 'No assignment'],
      ['Zebra work', 'Alpha work', 'No assignment'],
    ],
    [
      'category',
      ['Alpha work', 'Zebra work', 'No assignment'],
      ['Zebra work', 'Alpha work', 'No assignment'],
    ],
    [
      'project',
      ['Alpha work', 'Zebra work', 'No assignment'],
      ['Zebra work', 'Alpha work', 'No assignment'],
    ],
    [
      'priority',
      ['Alpha work', 'No assignment', 'Zebra work'],
      ['Zebra work', 'No assignment', 'Alpha work'],
    ],
  ] satisfies Array<[TaskListSortKey, string[], string[]]>)(
    '%s sorts both directions and keeps blanks last',
    (key, ascending, descending) => {
      expect(
        sortTasksForTable(tasks, { key, direction: 'ascending' }, categories, projects).map(
          ({ label }) => label,
        ),
      ).toEqual(ascending);
      expect(
        sortTasksForTable(tasks, { key, direction: 'descending' }, categories, projects).map(
          ({ label }) => label,
        ),
      ).toEqual(descending);
      const tied = [
        task('Zebra', { urgency: 'high' }),
        task('Alpha', { urgency: 'high' }),
        task('Critical', { urgency: 'critical' }),
        task('Low', { urgency: 'low' }),
      ];
      for (const direction of ['ascending', 'descending'] as const) {
        expect(
          sortTasksForTable(tied, { key, direction }, categories, projects).map(
            ({ label }) => label,
          ),
        ).toEqual(
          key === 'priority' && direction === 'ascending'
            ? ['Low', 'Alpha', 'Zebra', 'Critical']
            : ['Critical', 'Alpha', 'Zebra', 'Low'],
        );
      }
    },
  );
});
