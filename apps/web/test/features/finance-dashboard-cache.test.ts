// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';

const f = vi.hoisted(() => ({
  rows: [] as Array<{ id: string; entityType: string }>,
  decrypt: vi.fn(),
  current: undefined as unknown,
}));

vi.mock('../../src/db/database.js', () => ({
  db: {
    secureFinanceRecords: {
      where: () => ({
        equals: () => ({
          toArray: async () => f.rows,
        }),
      }),
    },
    settings: {
      get: async () => undefined,
      put: async () => undefined,
    },
  },
}));

vi.mock('../../src/db/finance-repository.js', () => ({
  financeDeviceKey: async () => 'key',
  decryptFinanceRecord: f.decrypt,
}));

vi.mock('../../src/crypto/vault.js', () => ({
  encryptText: async () => ({ ciphertext: '', nonce: '', tag: '' }),
  decryptText: async () => '',
}));

vi.mock('../../src/sync/finance-cache-access.js', () => ({
  readFinanceCachedData: async (operation: (lease: unknown) => Promise<unknown>) => {
    const controller = f.current as { read: (operation: () => Promise<unknown>) => Promise<unknown> };
    return controller.read(() => operation({}));
  },
}));

import { readCachedDashboardItems } from '../../src/features/finance/dashboard/dashboard-cache.js';

const account = {
  id: '01J00000000000000000000001',
  friendlyName: 'Household checking',
  currency: 'USD',
  currencyExponent: 2,
  currentBalanceMinor: 12345,
  freshness: { lastUpdatedAt: '2026-11-14T18:00:00Z', stale: false },
  status: 'active',
};
const budget = {
  id: '01J00000000000000000000002',
  status: 'active',
};
const expense = {
  id: '01J00000000000000000000003',
  groupId: '01J00000000000000000000010',
  accountId: account.id,
  budgetId: budget.id,
  description: 'Rent',
  dueDate: '2026-12-01',
  currency: 'USD',
  currencyExponent: 2,
  expectedAmountMinor: 2500,
  entryContext: {
    enteredAt: '2026-11-30T18:00:00.000Z',
    localDate: '2026-11-30',
    timeZone: 'America/Denver',
  },
  dateChangeHistory: [],
  lifecycle: 'active' as const,
  creatorId: 'local-steve',
  acceptedAt: '2026-11-30T18:00:00.000Z',
  createdAt: '2026-11-30T18:00:00.000Z',
  updatedAt: '2026-11-30T18:00:00.000Z',
  version: 1,
};

function setup(rows: Array<{ id: string; entityType: string }>, decrypt: Record<string, unknown>) {
  f.rows = rows;
  f.decrypt.mockImplementation(async (row: { id: string }) => decrypt[row.id]);
  f.current = {
    read: async (operation: () => Promise<unknown>) => {
      const result = await operation();
      return result;
    },
  };
}

afterEach(() => {
  vi.clearAllMocks();
});

describe('cached dashboard widget data', () => {
  it('derives active accounts with stale freshness and hides revoked records', async () => {
    setup(
      [
        { id: account.id, entityType: 'financeAccount' },
        { id: '01J00000000000000000000009', entityType: 'financeAccount' },
        { id: '01J00000000000000000000008', entityType: 'financeAccount' },
      ],
      {
        [account.id]: account,
        '01J00000000000000000000009': { ...account, id: '01J00000000000000000000009', status: 'archived' },
        '01J00000000000000000000008': { ...account, id: '01J00000000000000000000008', status: 'active', currentBalanceMinor: 'not-a-number' },
      },
    );
    const accounts = await readCachedDashboardItems('/finance/accounts');
    expect(accounts).toHaveLength(1);
    expect(accounts[0]).toMatchObject({
      id: account.id,
      freshness: { lastUpdatedAt: '2026-11-14T18:00:00Z', stale: true },
    });
  });

  it('derives expenses only for visible accounts and non-tombstone budgets', async () => {
    setup(
      [
        { id: account.id, entityType: 'financeAccount' },
        { id: budget.id, entityType: 'financeBudget' },
        { id: expense.id, entityType: 'financeUpcomingExpense' },
        { id: '01J00000000000000000000007', entityType: 'financeUpcomingExpense' },
      ],
      {
        [account.id]: account,
        [budget.id]: budget,
        [expense.id]: expense,
        '01J00000000000000000000007': {
          ...expense,
          id: '01J00000000000000000000007',
          accountId: '01J00000000000000000000009',
        },
      },
    );
    const expenses = await readCachedDashboardItems('/finance/upcoming-expenses');
    expect(expenses).toHaveLength(1);
    expect(expenses[0].expense.id).toBe(expense.id);
  });
});
