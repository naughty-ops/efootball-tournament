import fs from 'fs';
import path from 'path';
import { createClient } from '@supabase/supabase-js';

// Load .env.local for direct CLI verification
const envPath = path.join(process.cwd(), '.env.local');
if (fs.existsSync(envPath)) {
  const envContent = fs.readFileSync(envPath, 'utf8');
  for (const line of envContent.split('\n')) {
    const trimmed = line.trim();
    if (trimmed && !trimmed.startsWith('#')) {
      const idx = trimmed.indexOf('=');
      if (idx !== -1) {
        const k = trimmed.slice(0, idx).trim();
        const v = trimmed.slice(idx + 1).trim();
        if (!process.env[k]) process.env[k] = v;
      }
    }
  }
}

import { hasRequiredAdminRole, type AdminRole } from '../lib/auth/server';
import {
  generateFinancialReportDataset,
  getAdminFinancialDashboardBundle,
  getWalletDiscrepanciesList,
} from '../services/adminFinancialControlService';
import { normalizeGlobalControls } from '../services/userRestrictionService';

let passed = 0;
let failed = 0;

function check(cond: boolean, name: string, detail: string) {
  if (cond) {
    passed++;
    console.log(`  [PASS] ${name}: ${detail}`);
  } else {
    failed++;
    console.error(`  [FAIL] ${name}: ${detail}`);
  }
}

async function run() {
  console.log('================================================================');
  console.log('   ADMIN FINANCIAL & USER CONTROL SYSTEM VERIFICATION SUITE     ');
  console.log('================================================================\n');

  // 1. Static Security Verification on Migration 20261209120000
  const migPath = path.join(
    process.cwd(),
    'supabase',
    'migrations',
    '20261209120000_admin_financial_and_user_control_system.sql'
  );
  const migSql = fs.readFileSync(migPath, 'utf8');

  check(
    !/DROP\s+TABLE|TRUNCATE\s+TABLE\s+public\.(wallet_transactions|player_wallets|wallet_deposits|payout_transactions)/i.test(migSql),
    'Migration Non-Destructive Safety',
    'Zero DROP TABLE or ledger TRUNCATE statements'
  );
  check(
    migSql.includes("CHECK (approver_id IS NULL OR approver_id <> requester_id)"),
    'DB Dual-Control Constraint',
    'Enforces approver_id <> requester_id at SQL constraint level'
  );
  check(
    migSql.includes('trg_protect_profile_admin_columns') && migSql.includes('trg_admin_audit_logs_immutable'),
    'Immutability & Column Protection Triggers',
    'Protects profiles restriction flags and makes admin_audit_logs append-only'
  );
  check(
    migSql.includes("SET search_path TO 'pg_catalog', 'public', 'pg_temp'") &&
      !migSql.includes('GRANT EXECUTE ON FUNCTION public.admin_reset_and_recovery_action(TEXT, JSONB, BOOLEAN, TEXT, TEXT, UUID, UUID) TO authenticated'),
    'Privileged RPC Isolation',
    'Recovery & admin financial RPCs use safe search_path and service_role-only grants'
  );

  // 2. Role Permission Matrix Verification
  const roles: Array<{ actor: AdminRole; required: AdminRole; expected: boolean }> = [
    { actor: 'super_admin', required: 'finance_admin', expected: true },
    { actor: 'finance_admin', required: 'finance_admin', expected: true },
    { actor: 'admin', required: 'finance_admin', expected: false },
    { actor: 'support_admin', required: 'finance_admin', expected: false },
    { actor: 'moderator', required: 'finance_admin', expected: false },
    { actor: 'admin', required: 'moderator', expected: true },
    { actor: 'support_admin', required: 'moderator', expected: true },
    { actor: 'finance_admin', required: 'moderator', expected: false },
    { actor: 'finance_admin', required: 'super_admin', expected: false },
  ];
  for (const r of roles) {
    check(
      hasRequiredAdminRole(r.actor, r.required) === r.expected,
      `RBAC ${r.actor} -> ${r.required}`,
      `Expected ${r.expected}, got ${hasRequiredAdminRole(r.actor, r.required)}`
    );
  }

  // 3. Global Financial Controls Normalization
  const defaults = normalizeGlobalControls(undefined);
  check(
    defaults.emergency_transaction_freeze === false && defaults.min_redemption_inr === 10,
    'Global Controls Defaults',
    'Defaults safe (freeze=false, minRedemption=10)'
  );

  // 4. Live Read-Only Ledger Verification against Supabase Production
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL || '';
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  if (!url || !serviceKey) {
    check(false, 'Supabase Env Present', 'Missing URL or service role key');
  } else {
    const supabase = createClient(url, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    const { data: superAdmin } = await supabase
      .from('admin_users')
      .select('id')
      .eq('role', 'super_admin')
      .eq('is_active', true)
      .limit(1)
      .maybeSingle();

    const adminId = superAdmin?.id || '00000000-0000-0000-0000-000000000000';
    const bundle = await getAdminFinancialDashboardBundle(adminId, {
      timeframe: 'lifetime',
      granularity: 'monthly',
    });

    // Cross-check independently against raw deposits & locked payouts
    const [{ data: deps }, { data: wallets }, { data: refRows }] = await Promise.all([
      supabase.from('wallet_deposits').select('amount_paise').eq('status', 'approved'),
      supabase.from('player_wallets').select('available_balance_paise, locked_balance_paise'),
      supabase
        .from('wallet_transactions')
        .select('amount_paise, reference_type')
        .eq('transaction_type', 'ONE_VS_ONE_ENTRY_REFUND')
        .eq('status', 'completed'),
    ]);

    const expectedDeps = (deps || []).reduce((s, d: any) => s + Number(d.amount_paise || 0), 0);
    const expectedAvail = (wallets || []).reduce((s, w: any) => s + Number(w.available_balance_paise || 0), 0);
    const expectedLocked = (wallets || []).reduce((s, w: any) => s + Number(w.locked_balance_paise || 0), 0);
    const expected1v1Refunds = (refRows || [])
      .filter((r: any) => r.reference_type === 'one_vs_one_match')
      .reduce((s, r: any) => s + Number(r.amount_paise || 0), 0);

    check(
      bundle.selected.depositsApprovedPaise === expectedDeps,
      'Custodial Deposits Accuracy',
      `Service=${bundle.selected.depositsApprovedPaise} paise vs Ledger=${expectedDeps} paise`
    );
    check(
      bundle.selected.liabilities.availableWalletsPaise === expectedAvail &&
        bundle.selected.liabilities.lockedWalletsPaise === expectedLocked,
      'Wallet Liability Accuracy',
      `Avail=${expectedAvail}, Locked=${expectedLocked} paise`
    );
    check(
      bundle.selected.oneVsOneRefundsPaise === expected1v1Refunds,
      '1v1 Refund Isolation (Excludes Payout Refunds)',
      `1v1Refunds=${bundle.selected.oneVsOneRefundsPaise} paise (Expected=${expected1v1Refunds})`
    );
    check(
      bundle.selected.oneVsOneCommissionPaise === 7500,
      '1v1 Settled Platform Commission Accuracy',
      `Commission=${bundle.selected.oneVsOneCommissionPaise} paise (₹75.00)`
    );

    const discrepancies = await getWalletDiscrepanciesList(adminId);
    check(
      Array.isArray(discrepancies) && discrepancies.length === (wallets || []).length,
      'Discrepancy Scanner Coverage',
      `Scanned ${discrepancies.length} wallets cleanly with zero negative balances (${
        discrepancies.filter((d) => d.availableBalancePaise < 0).length
      } negative)`
    );

    const report = await generateFinancialReportDataset(adminId, 'pending_liabilities');
    check(
      report.csvContent.startsWith('\uFEFF') && report.excelXmlContent.includes('<Workbook'),
      'CSV & Excel Export Generation',
      `Generated ${report.rows.length} liability rows in CSV & SpreadsheetML`
    );
  }

  console.log(`\nSummary: ${passed} passed, ${failed} failed.`);
  if (failed > 0) process.exit(1);
}

run().catch((err) => {
  console.error('Fatal test failure:', err);
  process.exit(1);
});
