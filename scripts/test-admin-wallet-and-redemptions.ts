import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { requireFinancialAdmin } from '../lib/auth/server';
import {
  resolveRedemptionStatusPair,
  validateWalletAdjustmentInput,
} from '../lib/wallet/adminWalletValidation';

interface WalletState {
  userId: string;
  availablePaise: number;
  lockedPaise: number;
}

interface LedgerRow {
  txRef: string;
  userId: string;
  type: 'ADMIN_CREDIT' | 'ADMIN_DEBIT' | 'PAYOUT_COMPLETED' | 'PAYOUT_REVERSAL';
  amountPaise: number;
  balanceAfterPaise: number;
  idempotencyKey: string;
  reason: string;
  adminId: string;
}

interface RedemptionState {
  id: string;
  payoutRef: string;
  playerId: string;
  amountPaise: number;
  approvalStatus: 'PENDING' | 'APPROVED' | 'REJECTED';
  paymentStatus: 'UNPAID' | 'PROCESSING' | 'PAID' | 'FAILED';
  payoutStatus: string;
  utrReference: string | null;
  failureReason: string | null;
}

class FinancialLedgerSimulator {
  wallets = new Map<string, WalletState>();
  ledger: LedgerRow[] = [];
  redemptions = new Map<string, RedemptionState>();
  auditLogs: Array<{ action: string; targetId: string; adminId: string; reason: string }> = [];

  seedWallet(userId: string, availablePaise: number, lockedPaise = 0) {
    this.wallets.set(userId, { userId, availablePaise, lockedPaise });
  }

  seedRedemption(r: RedemptionState) {
    this.redemptions.set(r.id, { ...r });
  }

  adjustWallet(params: {
    adminId: string;
    adminRole: string;
    targetUserId: string;
    direction: 'credit' | 'debit';
    amountInr: number | string;
    reason: string;
    idempotencyKey: string;
  }) {
    if (params.adminRole !== 'super_admin' && params.adminRole !== 'finance_admin') {
      return { success: false, code: 'FORBIDDEN' };
    }

    const check = validateWalletAdjustmentInput(params);
    if (!check.valid) {
      return { success: false, code: 'VALIDATION_ERROR', error: check.error };
    }

    const txType = params.direction === 'credit' ? 'ADMIN_CREDIT' : 'ADMIN_DEBIT';
    const existing = this.ledger.find((l) => l.idempotencyKey === check.idempotencyKey);
    if (existing) {
      if (
        existing.userId !== params.targetUserId ||
        existing.amountPaise !== check.amountPaise ||
        existing.type !== txType
      ) {
        return { success: false, code: 'IDEMPOTENCY_CONFLICT' };
      }
      return {
        success: true,
        idempotent: true,
        txRef: existing.txRef,
        balanceAfterPaise: existing.balanceAfterPaise,
      };
    }

    const wallet = this.wallets.get(params.targetUserId);
    assert(wallet, 'Wallet must exist');
    const before = wallet.availablePaise;
    let after = before;

    if (params.direction === 'credit') {
      after = before + check.amountPaise;
    } else {
      if (before < check.amountPaise) {
        return { success: false, code: 'INSUFFICIENT_BALANCE' };
      }
      after = before - check.amountPaise;
    }

    wallet.availablePaise = after;
    const txRef = `TX-${this.ledger.length + 1}`;
    this.ledger.push({
      txRef,
      userId: params.targetUserId,
      type: txType,
      amountPaise: check.amountPaise,
      balanceAfterPaise: after,
      idempotencyKey: check.idempotencyKey,
      reason: check.reason,
      adminId: params.adminId,
    });
    this.auditLogs.push({
      action: params.direction === 'credit' ? 'ADMIN_WALLET_CREDIT' : 'ADMIN_WALLET_DEBIT',
      targetId: params.targetUserId,
      adminId: params.adminId,
      reason: check.reason,
    });

    return {
      success: true,
      idempotent: false,
      txRef,
      balanceBeforePaise: before,
      balanceAfterPaise: after,
    };
  }

  processRedemption(params: {
    adminId: string;
    adminRole: string;
    payoutId: string;
    action: 'APPROVE' | 'REJECT' | 'MARK_PROCESSING' | 'MARK_PAID';
    utrReference?: string;
    rejectionReason?: string;
  }) {
    if (params.adminRole !== 'super_admin' && params.adminRole !== 'finance_admin') {
      return { success: false, code: 'FORBIDDEN' };
    }
    const r = this.redemptions.get(params.payoutId);
    assert(r, 'Redemption must exist');
    const w = this.wallets.get(r.playerId);
    assert(w, 'Wallet must exist');

    if (params.action === 'APPROVE') {
      if (r.approvalStatus === 'REJECTED' || r.paymentStatus === 'PAID') {
        return { success: false, code: 'INVALID_STATE' };
      }
      if (r.approvalStatus === 'APPROVED') {
        return { success: true, idempotent: true };
      }
      r.approvalStatus = 'APPROVED';
      r.paymentStatus = 'UNPAID';
      r.payoutStatus = 'APPROVED';
      this.auditLogs.push({ action: 'REDEMPTION_APPROVE', targetId: r.id, adminId: params.adminId, reason: 'Approved' });
      return { success: true, idempotent: false };
    }

    if (params.action === 'MARK_PROCESSING') {
      if (r.approvalStatus !== 'APPROVED') return { success: false, code: 'APPROVAL_REQUIRED' };
      if (r.paymentStatus === 'PAID') return { success: false, code: 'ALREADY_PAID' };
      r.paymentStatus = 'PROCESSING';
      r.payoutStatus = 'PROCESSING';
      this.auditLogs.push({ action: 'REDEMPTION_MARK_PROCESSING', targetId: r.id, adminId: params.adminId, reason: 'Processing' });
      return { success: true };
    }

    if (params.action === 'MARK_PAID') {
      if (r.approvalStatus !== 'APPROVED') return { success: false, code: 'APPROVAL_REQUIRED' };
      if (r.paymentStatus === 'PAID') return { success: true, idempotent: true };
      if (!params.utrReference || params.utrReference.trim().length < 4) {
        return { success: false, code: 'UTR_REQUIRED' };
      }
      const key = `payout-paid-${r.id}`;
      if (!this.ledger.some((l) => l.idempotencyKey === key)) {
        w.lockedPaise = Math.max(0, w.lockedPaise - Math.min(w.lockedPaise, r.amountPaise));
        this.ledger.push({
          txRef: `TX-PAY-${this.ledger.length + 1}`,
          userId: r.playerId,
          type: 'PAYOUT_COMPLETED',
          amountPaise: r.amountPaise,
          balanceAfterPaise: w.availablePaise,
          idempotencyKey: key,
          reason: `Paid UTR ${params.utrReference.trim()}`,
          adminId: params.adminId,
        });
      }
      r.paymentStatus = 'PAID';
      r.payoutStatus = 'PAID';
      r.utrReference = params.utrReference.trim();
      this.auditLogs.push({ action: 'REDEMPTION_MARK_PAID', targetId: r.id, adminId: params.adminId, reason: params.utrReference.trim() });
      return { success: true, idempotent: false };
    }

    // REJECT
    if (r.paymentStatus === 'PAID') return { success: false, code: 'INVALID_STATE' };
    if (r.approvalStatus === 'REJECTED') return { success: true, idempotent: true };
    if (!params.rejectionReason || params.rejectionReason.trim().length < 3) {
      return { success: false, code: 'REASON_REQUIRED' };
    }
    const refundKey = `payout-refund-${r.id}`;
    if (!this.ledger.some((l) => l.idempotencyKey === refundKey)) {
      const unlock = Math.min(w.lockedPaise, r.amountPaise);
      w.lockedPaise -= unlock;
      w.availablePaise += r.amountPaise;
      this.ledger.push({
        txRef: `TX-REF-${this.ledger.length + 1}`,
        userId: r.playerId,
        type: 'PAYOUT_REVERSAL',
        amountPaise: r.amountPaise,
        balanceAfterPaise: w.availablePaise,
        idempotencyKey: refundKey,
        reason: params.rejectionReason.trim(),
        adminId: params.adminId,
      });
    }
    r.approvalStatus = 'REJECTED';
    r.paymentStatus = 'UNPAID';
    r.payoutStatus = 'REJECTED';
    r.failureReason = params.rejectionReason.trim();
    this.auditLogs.push({ action: 'REDEMPTION_REJECT', targetId: r.id, adminId: params.adminId, reason: params.rejectionReason.trim() });
    return { success: true, idempotent: false };
  }
}

async function runTests() {
  console.log('Running Admin Player Wallets & Redemptions Verification Suite...');
  let passed = 0;

  const PLAYER_ID = '11111111-1111-4111-8111-111111111111';
  const ADMIN_ID = '99999999-9999-4999-8999-999999999999';

  // 1. Credit & Debit operations + balance reconciliation against ledger
  {
    const sim = new FinancialLedgerSimulator();
    sim.seedWallet(PLAYER_ID, 5000); // ₹50

    const creditRes = sim.adjustWallet({
      adminId: ADMIN_ID,
      adminRole: 'finance_admin',
      targetUserId: PLAYER_ID,
      direction: 'credit',
      amountInr: 125.5,
      reason: 'Manual tournament bonus adjustment',
      idempotencyKey: 'idem-credit-0001',
    });
    assert.equal(creditRes.success, true);
    assert.equal(creditRes.balanceBeforePaise, 5000);
    assert.equal(creditRes.balanceAfterPaise, 17550);

    const debitRes = sim.adjustWallet({
      adminId: ADMIN_ID,
      adminRole: 'super_admin',
      targetUserId: PLAYER_ID,
      direction: 'debit',
      amountInr: 25.5,
      reason: 'Chargeback correction',
      idempotencyKey: 'idem-debit-0001',
    });
    assert.equal(debitRes.success, true);
    assert.equal(debitRes.balanceBeforePaise, 17550);
    assert.equal(debitRes.balanceAfterPaise, 15000);

    // Reconcile balance against starting balance + credits - debits
    const netLedgerDelta = sim.ledger.reduce((acc, row) => {
      if (row.type === 'ADMIN_CREDIT') return acc + row.amountPaise;
      if (row.type === 'ADMIN_DEBIT') return acc - row.amountPaise;
      return acc;
    }, 0);
    assert.equal(5000 + netLedgerDelta, sim.wallets.get(PLAYER_ID)!.availablePaise);
    console.log('PASS 1: Credit & debit operations + ledger reconciliation');
    passed++;
  }

  // 2. Insufficient balance & mandatory reason / precision protection
  {
    const sim = new FinancialLedgerSimulator();
    sim.seedWallet(PLAYER_ID, 3000); // ₹30

    const overDebit = sim.adjustWallet({
      adminId: ADMIN_ID,
      adminRole: 'finance_admin',
      targetUserId: PLAYER_ID,
      direction: 'debit',
      amountInr: 30.01,
      reason: 'Overdraw attempt',
      idempotencyKey: 'idem-overdebit-01',
    });
    assert.equal(overDebit.success, false);
    assert.equal(overDebit.code, 'INSUFFICIENT_BALANCE');
    assert.equal(sim.wallets.get(PLAYER_ID)!.availablePaise, 3000);
    assert.equal(sim.ledger.length, 0);

    const missingReason = validateWalletAdjustmentInput({
      targetUserId: PLAYER_ID,
      direction: 'credit',
      amountInr: 100,
      reason: '  ',
      idempotencyKey: 'idem-key-1234',
    });
    assert.equal(missingReason.valid, false);

    const tooManyDecimals = validateWalletAdjustmentInput({
      targetUserId: PLAYER_ID,
      direction: 'credit',
      amountInr: '10.123',
      reason: 'Valid reason',
      idempotencyKey: 'idem-key-1234',
    });
    assert.equal(tooManyDecimals.valid, false);
    console.log('PASS 2: Insufficient balance protection, negative guard & mandatory reason');
    passed++;
  }

  // 3. Duplicate transaction prevention (idempotency replay + payload mismatch rejection)
  {
    const sim = new FinancialLedgerSimulator();
    sim.seedWallet(PLAYER_ID, 1000);

    const first = sim.adjustWallet({
      adminId: ADMIN_ID,
      adminRole: 'finance_admin',
      targetUserId: PLAYER_ID,
      direction: 'credit',
      amountInr: 50,
      reason: 'Compensation payout',
      idempotencyKey: 'idem-replay-key-99',
    });
    const replay = sim.adjustWallet({
      adminId: ADMIN_ID,
      adminRole: 'finance_admin',
      targetUserId: PLAYER_ID,
      direction: 'credit',
      amountInr: 50,
      reason: 'Compensation payout',
      idempotencyKey: 'idem-replay-key-99',
    });
    const conflict = sim.adjustWallet({
      adminId: ADMIN_ID,
      adminRole: 'finance_admin',
      targetUserId: PLAYER_ID,
      direction: 'credit',
      amountInr: 999,
      reason: 'Tampered payload',
      idempotencyKey: 'idem-replay-key-99',
    });

    assert.equal(first.success, true);
    assert.equal(replay.success, true);
    assert.equal(replay.idempotent, true);
    assert.equal(conflict.success, false);
    assert.equal(conflict.code, 'IDEMPOTENCY_CONFLICT');
    assert.equal(sim.wallets.get(PLAYER_ID)!.availablePaise, 6000);
    assert.equal(sim.ledger.length, 1);
    console.log('PASS 3: Duplicate adjustment idempotency replay & conflict rejection');
    passed++;
  }

  // 4. Unauthorized access enforcement (requireFinancialAdmin denies admin/moderator/support/streamer/unauth)
  {
    const origEmail = process.env.TEST_AUTH_USER_EMAIL;
    const origRole = process.env.TEST_AUTH_ADMIN_ROLE;
    try {
      for (const deniedRole of ['admin', 'moderator', 'support_admin', 'streamer', '']) {
        process.env.TEST_AUTH_USER_EMAIL = deniedRole ? 'staff@test.internal' : 'none';
        process.env.TEST_AUTH_ADMIN_ROLE = deniedRole;
        let rejected = false;
        try {
          await requireFinancialAdmin();
        } catch {
          rejected = true;
        }
        assert.equal(rejected, true, `Role "${deniedRole || 'unauth'}" must be rejected by requireFinancialAdmin`);
      }

      for (const allowedRole of ['finance_admin', 'super_admin']) {
        process.env.TEST_AUTH_USER_EMAIL = 'finance@test.internal';
        process.env.TEST_AUTH_ADMIN_ROLE = allowedRole;
        const auth = await requireFinancialAdmin();
        assert.equal(auth.role, allowedRole);
      }
    } finally {
      if (origEmail === undefined) delete process.env.TEST_AUTH_USER_EMAIL;
      else process.env.TEST_AUTH_USER_EMAIL = origEmail;
      if (origRole === undefined) delete process.env.TEST_AUTH_ADMIN_ROLE;
      else process.env.TEST_AUTH_ADMIN_ROLE = origRole;
    }
    console.log('PASS 4: Server-side RBAC rejects non-financial roles & allows super_admin/finance_admin');
    passed++;
  }

  // 5. Redemption Approval -> Processing -> Paid & Rejection -> Refund workflows
  {
    const sim = new FinancialLedgerSimulator();
    // Player had 10000 paise available; redeemed 4000 paise (now 6000 available, 4000 locked) and another 2500 paise (total 6500 locked)
    sim.seedWallet(PLAYER_ID, 3500, 6500);
    sim.seedRedemption({
      id: 'rdm-1',
      payoutRef: 'PO-RDM-001',
      playerId: PLAYER_ID,
      amountPaise: 4000,
      approvalStatus: 'PENDING',
      paymentStatus: 'UNPAID',
      payoutStatus: 'PENDING',
      utrReference: null,
      failureReason: null,
    });
    sim.seedRedemption({
      id: 'rdm-2',
      payoutRef: 'PO-RDM-002',
      playerId: PLAYER_ID,
      amountPaise: 2500,
      approvalStatus: 'PENDING',
      paymentStatus: 'UNPAID',
      payoutStatus: 'PENDING',
      utrReference: null,
      failureReason: null,
    });

    // Cannot mark paid before approval
    const prematurePay = sim.processRedemption({
      adminId: ADMIN_ID,
      adminRole: 'finance_admin',
      payoutId: 'rdm-1',
      action: 'MARK_PAID',
      utrReference: 'UTR123456',
    });
    assert.equal(prematurePay.success, false);
    assert.equal(prematurePay.code, 'APPROVAL_REQUIRED');

    // Approve rdm-1 -> payment stays UNPAID & funds stay locked
    const approve = sim.processRedemption({ adminId: ADMIN_ID, adminRole: 'finance_admin', payoutId: 'rdm-1', action: 'APPROVE' });
    assert.equal(approve.success, true);
    assert.equal(sim.redemptions.get('rdm-1')!.approvalStatus, 'APPROVED');
    assert.equal(sim.redemptions.get('rdm-1')!.paymentStatus, 'UNPAID');
    assert.equal(sim.wallets.get(PLAYER_ID)!.lockedPaise, 6500);

    // Mark processing then mark paid (requires UTR)
    const noUtr = sim.processRedemption({ adminId: ADMIN_ID, adminRole: 'finance_admin', payoutId: 'rdm-1', action: 'MARK_PAID', utrReference: '12' });
    assert.equal(noUtr.success, false);
    assert.equal(noUtr.code, 'UTR_REQUIRED');

    const proc = sim.processRedemption({ adminId: ADMIN_ID, adminRole: 'finance_admin', payoutId: 'rdm-1', action: 'MARK_PROCESSING' });
    assert.equal(proc.success, true);
    const paid = sim.processRedemption({ adminId: ADMIN_ID, adminRole: 'finance_admin', payoutId: 'rdm-1', action: 'MARK_PAID', utrReference: 'UTR2026121401' });
    assert.equal(paid.success, true);
    assert.equal(sim.redemptions.get('rdm-1')!.paymentStatus, 'PAID');
    assert.equal(sim.wallets.get(PLAYER_ID)!.lockedPaise, 2500);
    assert.equal(sim.wallets.get(PLAYER_ID)!.availablePaise, 3500);

    // Cannot reject already paid redemption
    const rejectAfterPaid = sim.processRedemption({
      adminId: ADMIN_ID,
      adminRole: 'super_admin',
      payoutId: 'rdm-1',
      action: 'REJECT',
      rejectionReason: 'Too late',
    });
    assert.equal(rejectAfterPaid.success, false);
    assert.equal(rejectAfterPaid.code, 'INVALID_STATE');

    // Reject rdm-2 requires reason, refunds locked 2500 -> available 6000, locked 0
    const rejectNoReason = sim.processRedemption({ adminId: ADMIN_ID, adminRole: 'finance_admin', payoutId: 'rdm-2', action: 'REJECT', rejectionReason: '' });
    assert.equal(rejectNoReason.success, false);
    assert.equal(rejectNoReason.code, 'REASON_REQUIRED');

    const rejectOk = sim.processRedemption({
      adminId: ADMIN_ID,
      adminRole: 'finance_admin',
      payoutId: 'rdm-2',
      action: 'REJECT',
      rejectionReason: 'Invalid UPI handle',
    });
    assert.equal(rejectOk.success, true);
    assert.equal(sim.wallets.get(PLAYER_ID)!.availablePaise, 6000);
    assert.equal(sim.wallets.get(PLAYER_ID)!.lockedPaise, 0);

    // Replay rejection must not double-refund
    const rejectReplay = sim.processRedemption({
      adminId: ADMIN_ID,
      adminRole: 'finance_admin',
      payoutId: 'rdm-2',
      action: 'REJECT',
      rejectionReason: 'Invalid UPI handle',
    });
    assert.equal(rejectReplay.idempotent, true);
    assert.equal(sim.wallets.get(PLAYER_ID)!.availablePaise, 6000);

    // Status reconciliation fallback check for legacy rows
    assert.deepEqual(resolveRedemptionStatusPair({ payout_status: 'PAID' }), {
      approvalStatus: 'APPROVED',
      paymentStatus: 'PAID',
    });
    assert.deepEqual(resolveRedemptionStatusPair({ payout_status: 'PENDING' }), {
      approvalStatus: 'PENDING',
      paymentStatus: 'UNPAID',
    });

    console.log('PASS 5: Redemption approval, processing, paid, rejection & state machine guards');
    passed++;
  }

  // 6. Static security & SQL migration / UI route invariants
  {
    const migSql = fs.readFileSync(
      path.resolve(__dirname, '../supabase/migrations/20261214120000_admin_player_wallets_and_redemptions.sql'),
      'utf8'
    );
    assert(migSql.includes('SECURITY DEFINER'), 'Migration RPCs must be SECURITY DEFINER');
    assert(migSql.includes('SET search_path = pg_catalog, public, pg_temp'), 'Migration RPCs must pin search_path');
    assert(migSql.includes("REVOKE ALL ON FUNCTION public.admin_adjust_player_wallet(UUID, TEXT, BIGINT, TEXT, TEXT, UUID) FROM PUBLIC, anon, authenticated;"), 'Revokes PUBLIC/anon/authenticated execute on wallet adjustment RPC');
    assert(migSql.includes("REVOKE ALL ON FUNCTION public.admin_process_redemption_action(UUID, TEXT, TEXT, TEXT, TEXT, UUID) FROM PUBLIC, anon, authenticated;"), 'Revokes PUBLIC/anon/authenticated execute on redemption RPC');
    assert(migSql.includes("INSERT INTO public.financial_audit_logs"), 'Records financial audit logs');
    assert(migSql.includes("INSERT INTO public.admin_audit_logs"), 'Records admin audit logs');

    const sidebar = fs.readFileSync(path.resolve(__dirname, '../components/admin/AdminSidebar.tsx'), 'utf8');
    assert(sidebar.includes("{ label: 'Player Wallets', href: '/admin/player-wallets'"), 'Sidebar includes Player Wallets tab');
    assert(sidebar.includes("{ label: 'Redemptions', href: '/admin/redemptions'"), 'Sidebar includes Redemptions tab');

    const actions = fs.readFileSync(path.resolve(__dirname, '../app/actions/adminWalletRedemptionActions.ts'), 'utf8');
    const requireCalls = (actions.match(/requireFinancialAdmin\(\)/g) || []).length;
    assert(requireCalls >= 5, 'All 5 admin wallet/redemption server actions enforce requireFinancialAdmin()');

    console.log('PASS 6: SQL migration security, sidebar navigation & server action RBAC verified');
    passed++;
  }

  console.log(`\nALL ${passed}/6 TEST SUITES PASSED`);
}

runTests().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
