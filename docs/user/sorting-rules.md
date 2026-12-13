# Sorting rules

This is the current user-visible sorting inventory. It is intentionally explicit so the rules can be
simplified without accidentally changing a different screen.

## Tasks and Post-its

The task table's automatic order is:

1. Overdue tasks come first, from highest to lowest priority. Equal priorities sort by due date and
   time, earliest first.
2. Upcoming tasks sort by calendar due date, earliest first. On the same date, higher priorities come
   first, followed by earlier due times within each priority.
3. Undated tasks come last. Tasks in the Personal Stack follow their overall stack rank, followed by
   unstacked tasks in newest-created order.

The Post-it view shows past calendar dates first, then tasks by overall stack rank, followed by
unstacked tasks in due-date order. Undated unstacked tasks appear newest-created first.

The task table can override that order by Due date, Category, Project, or Priority. The first click is
ascending and the second is descending. Empty values are always last. Category uses the task's
Category, or its Project's Category when the task has no direct Category. Priority order is Low,
Medium, High, Critical when ascending and the reverse when descending.

A manual task-table sort is stored in this browser and survives navigation and browser restart.
**Reset sort** removes it and returns to the automatic order. The manual table sort does not reorder
the Personal Stack and does not change the Post-it order.

## Personal Stack and workload details

- The overall stack follows the user's explicit overall rank.
- A Project stack follows that Project's independent explicit rank.
- Filters hide nonmatching rows but do not renumber ranks.
- Project workload details default to overall rank. Project rank is available only when exactly one
  Project is selected. Stable ID breaks equal ranks.

## Reports and archive

- Completed-task detail defaults to the report/source order (normally completion time). It can be
  changed to overall rank or Project rank; missing ranks are last.
- Archive entries are newest archived first.
- Journal entries are newest calendar date first.

## Lists and selection controls

- List items follow their explicit manual `orderKey`; stable ID breaks ties.
- The Lists index is newest-updated first.
- Projects inside a Category picker are alphabetical by Project name.
- Eligible parent tasks are alphabetical by task label.
- Assignee choices are alphabetical by display name after aliases and duplicates are consolidated.

Category and Project records outside those named controls do not currently have one universal
display-order rule; each consuming view is responsible for its presentation order. That inconsistency
is a good candidate for the next sorting cleanup.
