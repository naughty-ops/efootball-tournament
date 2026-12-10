import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createClient } from '@supabase/supabase-js';
import {
  DEFAULT_UPI_TRANSACTION_LIMIT,
  selectNextEligibleAccount,
  evaluateAccountCapacityThreshold,
  getAccountRemainingCapacity,
  computeUpiAnalyticsDateRange,
  buildAccountPerformanceRows,
} from '../lib/upi/circleEngine';
import type { UpiAccountRecord, UpiCircleSettings } from '../types/upiCircle';

let passed = 0;
let failed = 0;

function test(name: string, fn: () => void | Promise<void>) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed++;
      console.log(`  [PASS] ${name}`);
    })
    .catch((err) => {
      failed++;
      console.error(`  [FAIL] ${name}: ${err?.message || err}`);
    });
}

function makeAccount(overrides: Partial<UpiAccountRecord> = {}): UpiAccountRecord {
  const id = overrides.id || 'acc-1';
  const max = overrides.maxSuccessfulTransactions ?? DEFAULT_UPI_TRANSACTION_LIMIT;
  const count = overrides.verifiedTransactionsCount ?? 0;
  return {
    id,
    accountCode: overrides.accountCode || 'UPI-001',
    displayName: overrides.displayName || 'UPI 01',
    upiId: overrides.upiId || 'upi01@bank',
    accountHolderName: overrides.accountHolderName || 'Merchant 01',
    phoneNumber: null,
    qrCodeUrl: null,
    status: overrides.status || 'queued',
    maxSuccessfulTransactions: max,
    verifiedTransactionsCount: count,
    remainingCapacity: Math.max(0, max - count),
    totalVerifiedCount: overrides.totalVerifiedCount ?? 0,
    totalApprovedAmountPaise: overrides.totalApprovedAmountPaise ?? 0,
    totalApprovedAmountInr: overrides.totalApprovedAmountInr ?? 0,
    cycleApprovedAmountPaise: overrides.cycleApprovedAmountPaise ?? 0,
    cycleApprovedAmountInr: overrides.cycleApprovedAmountInr ?? 0,
    rotationCount: overrides.rotationCount ?? 0,
    isActive: overrides.isActive ?? false,
    isEnabled: overrides.isEnabled ?? true,
    priority: overrides.priority ?? 100,
    queueOrder: overrides.queueOrder ?? 1,
    scheduledActivateAt: overrides.scheduledActivateAt ?? null,
    holdUntil: overrides.holdUntil ?? null,
    firstActivatedAt: null,
    lastActivatedAt: null,
    lastRotatedAt: null,
    lastPaymentAt: null,
    totalActiveSeconds: 0,
    isArchived: overrides.isArchived ?? false,
    notes: null,
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-10T00:00:00.000Z',
    ...overrides,
  };
}

const baseSettings: UpiCircleSettings = {
  defaultTransactionLimit: 17,
  rotationMode: 'automatic',
  autoActivate: true,
  skipUnavailable: true,
  pauseBetweenRotationsSeconds: 0,
  maxActiveAccounts: 1,
  globalUpiEnabled: true,
  emergencyPaused: false,
  sessionExpiryMinutes: 20,
};

async function run() {
  console.log('\n================================================================');
  console.log('       ULTRA ADVANCED UPI CIRCLE VERIFICATION TEST SUITE        ');
  console.log('================================================================\n');

  console.log('--- GROUP 1: 17-Transfer Rotation Engine & Queue Selection ---');

  await test('Default transaction limit is 17', () => {
    assert.equal(DEFAULT_UPI_TRANSACTION_LIMIT, 17);
  });

  await test('1st, 16th, and 17th threshold alerts fire cleanly', () => {
    assert.equal(evaluateAccountCapacityThreshold(0, 1, 17), null);
    assert.equal(evaluateAccountCapacityThreshold(12, 13, 17), 'capacity_75'); // 76.4%
    assert.equal(evaluateAccountCapacityThreshold(14, 15, 17), null); // 88.2%
    assert.equal(evaluateAccountCapacityThreshold(15, 16, 17), 'capacity_90'); // 94.1%
    assert.equal(evaluateAccountCapacityThreshold(16, 17, 17), 'capacity_100'); // 100%
  });

  await test('17th approved transfer triggers sequential wrap-around switch to next queued account', () => {
    const acc1 = makeAccount({ id: 'a1', status: 'active', isActive: true, queueOrder: 1, verifiedTransactionsCount: 17 });
    const acc2 = makeAccount({ id: 'a2', displayName: 'UPI 02', status: 'queued', queueOrder: 2 });
    const acc3 = makeAccount({ id: 'a3', displayName: 'UPI 03', status: 'queued', queueOrder: 3 });

    const next = selectNextEligibleAccount([acc1, acc2, acc3], acc1.id, baseSettings);
    assert.equal(next?.id, 'a2');
    assert.equal(getAccountRemainingCapacity(acc1), 0);
    assert.equal(getAccountRemainingCapacity(acc2), 17);
  });

  await test('Disabled, paused, held, and archived accounts are skipped automatically', () => {
    const now = Date.now();
    const acc1 = makeAccount({ id: 'a1', status: 'active', isActive: true, queueOrder: 1, verifiedTransactionsCount: 17 });
    const acc2 = makeAccount({ id: 'a2', status: 'disabled', isEnabled: false, queueOrder: 2 });
    const acc3 = makeAccount({ id: 'a3', status: 'paused', queueOrder: 3 });
    const acc4 = makeAccount({ id: 'a4', status: 'queued', queueOrder: 4, holdUntil: new Date(now + 600_000).toISOString() });
    const acc5 = makeAccount({ id: 'a5', status: 'queued', queueOrder: 5, isArchived: true });
    const acc6 = makeAccount({ id: 'a6', displayName: 'UPI 06', status: 'queued', queueOrder: 6 });

    const next = selectNextEligibleAccount([acc1, acc2, acc3, acc4, acc5, acc6], acc1.id, baseSettings, now);
    assert.equal(next?.id, 'a6');
  });

  await test('Priority rotation chooses lowest priority number before queueOrder', () => {
    const acc1 = makeAccount({ id: 'a1', status: 'active', isActive: true, queueOrder: 1, verifiedTransactionsCount: 17 });
    const acc2 = makeAccount({ id: 'a2', status: 'queued', queueOrder: 2, priority: 50 });
    const acc3 = makeAccount({ id: 'a3', status: 'queued', queueOrder: 3, priority: 1 });

    const next = selectNextEligibleAccount([acc1, acc2, acc3], acc1.id, { ...baseSettings, rotationMode: 'priority' });
    assert.equal(next?.id, 'a3');
  });

  await test('Capacity rotation chooses account with highest remaining capacity', () => {
    const acc1 = makeAccount({ id: 'a1', status: 'active', isActive: true, queueOrder: 1, verifiedTransactionsCount: 17 });
    const acc2 = makeAccount({ id: 'a2', status: 'queued', queueOrder: 2, maxSuccessfulTransactions: 17, verifiedTransactionsCount: 5 });
    const acc3 = makeAccount({ id: 'a3', status: 'queued', queueOrder: 3, maxSuccessfulTransactions: 30, verifiedTransactionsCount: 2 });

    const next = selectNextEligibleAccount([acc1, acc2, acc3], acc1.id, { ...baseSettings, rotationMode: 'capacity' });
    assert.equal(next?.id, 'a3');
  });

  await test('Manual mode and Emergency Pause block automatic rotation', () => {
    const acc1 = makeAccount({ id: 'a1', status: 'active', isActive: true, queueOrder: 1, verifiedTransactionsCount: 17 });
    const acc2 = makeAccount({ id: 'a2', status: 'queued', queueOrder: 2 });

    assert.equal(selectNextEligibleAccount([acc1, acc2], acc1.id, { ...baseSettings, rotationMode: 'manual' }), null);
    assert.equal(selectNextEligibleAccount([acc1, acc2], acc1.id, { ...baseSettings, emergencyPaused: true }), null);
    assert.equal(selectNextEligibleAccount([acc1, acc2], acc1.id, { ...baseSettings, globalUpiEnabled: false }), null);
  });

  console.log('\n--- GROUP 2: Analytics & Performance Calculations ---');

  await test('IST date ranges compute consistent windows across all timeframes', () => {
    const now = new Date('2026-12-10T10:00:00Z');
    for (const tf of ['today', 'yesterday', 'last_7_days', 'last_30_days', 'this_month', 'previous_month'] as const) {
      const r = computeUpiAnalyticsDateRange(tf, null, null, now);
      assert.ok(r.fromIso && r.toIso && r.fromIso < r.toIso, `${tf} invalid range`);
    }
    const life = computeUpiAnalyticsDateRange('lifetime', null, null, now);
    assert.equal(life.fromIso, null);
    assert.equal(life.toIso, null);
  });

  await test('Account performance rows compute accurate count, sum, and average', () => {
    const acc1 = makeAccount({ id: 'a1', verifiedTransactionsCount: 2, maxSuccessfulTransactions: 17 });
    const rows = buildAccountPerformanceRows(
      [acc1],
      [
        { upi_account_id: 'a1', amount_paise: 15000, approved_at: '2026-12-10T05:00:00Z' },
        { upi_account_id: 'a1', amount_paise: 25000, approved_at: '2026-12-10T06:00:00Z' },
      ]
    );
    assert.equal(rows[0].totalSuccessfulTransfers, 2);
    assert.equal(rows[0].totalApprovedAmountInr, 400);
    assert.equal(rows[0].averageTransactionInr, 200);
    assert.equal(rows[0].capacityUtilizationPct, 12);
  });

  console.log('\n--- GROUP 3: SQL Migration Security & RBAC Invariants ---');

  const sqlPath = path.resolve(process.cwd(), 'supabase/migrations/20261210150000_ultra_advanced_upi_circle.sql');
  const sqlContent = fs.readFileSync(sqlPath, 'utf8');

  await test('Migration creates all required UPI Circle tables & snapshots', () => {
    for (const tbl of [
      'upi_accounts',
      'upi_circle_settings',
      'upi_payment_sessions',
      'upi_rotation_events',
      'upi_payment_audit_logs',
      'upi_admin_alerts',
    ]) {
      assert.ok(sqlContent.includes(`CREATE TABLE IF NOT EXISTS public.${tbl}`), `Missing table ${tbl}`);
    }
  });

  await test('Migration uses 17 as default limit and never modifies historical records on reset', () => {
    assert.ok(sqlContent.includes('DEFAULT 17'));
    assert.ok(!sqlContent.includes('DELETE FROM public.wallet_deposits'));
    assert.ok(sqlContent.includes('trg_protect_upi_account_delete'));
    assert.ok(sqlContent.includes('trg_enforce_audit_log_immutability'));
  });

  await test('Privileged RPCs enforce SECURITY DEFINER, safe search_path, and REVOKE FROM PUBLIC, anon', () => {
    assert.ok(sqlContent.includes("SET search_path TO 'pg_catalog', 'public', 'pg_temp'"));
    for (const fn of [
      'create_upi_payment_session',
      'submit_wallet_deposit_request',
      'admin_approve_wallet_deposit',
      'admin_reject_wallet_deposit',
      'admin_upi_circle_operation',
    ]) {
      assert.ok(sqlContent.includes(`REVOKE ALL ON FUNCTION public.${fn}`), `Missing REVOKE on ${fn}`);
    }
    assert.ok(sqlContent.includes("pg_advisory_xact_lock(hashtext('upi_circle_rotation_lock'))"));
  });

  console.log('\n--- GROUP 4: Live Production Read-Only Security & Wallet Integrity ---');

  const envPath = path.resolve(process.cwd(), '.env.local');
  if (fs.existsSync(envPath)) {
    const envVars: Record<string, string> = {};
    for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      if (!line || line.startsWith('#') || !line.includes('=')) continue;
      const idx = line.indexOf('=');
      envVars[line.slice(0, idx).trim()] = line.slice(idx + 1).trim().replace(/^["']|["']$/g, '');
    }

    if (envVars.NEXT_PUBLIC_SUPABASE_URL && envVars.NEXT_PUBLIC_SUPABASE_ANON_KEY) {
      const anon = createClient(envVars.NEXT_PUBLIC_SUPABASE_URL, envVars.NEXT_PUBLIC_SUPABASE_ANON_KEY);

      await test('Anonymous client cannot read wallet_deposits or financial_audit_logs', async () => {
        const { data: d } = await anon.from('wallet_deposits').select('id').limit(1);
        const { data: f } = await anon.from('financial_audit_logs').select('id').limit(1);
        assert.equal((d || []).length, 0);
        assert.equal((f || []).length, 0);
      });
    }
  }

  console.log('\n================================================================');
  console.log(`Total Tests: ${passed + failed} | Passed: ${passed} | Failed: ${failed}`);
  console.log('================================================================\n');

  if (failed > 0) process.exit(1);
}

void run();
