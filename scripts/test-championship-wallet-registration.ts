import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { selfRegisterTournament, normalizeTournamentRegistrationResult } from '../services/playerDashboardService';

const TOURNAMENT_ID = 'fc73e0d7-503e-419f-a76a-3b9c10368dcf'; // THE CHAMPIONSHIP
const ENTRY_FEE_PAISE = 3000; // ₹30

interface SimWallet {
  id: string;
  user_id: string;
  available_balance_paise: number;
  total_spent_paise: number;
  status: 'active' | 'frozen' | 'suspended';
  version: number;
}

interface SimTx {
  id: string;
  user_id: string;
  tournament_id: string;
  transaction_type: 'TOURNAMENT_ENTRY_FEE' | 'TOURNAMENT_ENTRY_REFUND';
  amount_paise: number;
  status: 'completed';
  idempotency_key: string;
  created_at: number;
}

interface SimRegRow {
  id: string;
  tournament_id: string;
  user_id: string;
  participant_id: string | null;
  status: string;
  payment_method: string;
  created_at: number;
}

/**
 * Stateful in-memory PostgreSQL RPC simulator modeling the exact concurrency,
 * locking, atomic rollback, partial-unique-index enforcement, and multi-cycle
 * idempotency guarantees of 20261211160000_fix_tournament_wallet_registration.sql.
 */
class ChampionshipSqlSimulator {
  tourney = {
    id: TOURNAMENT_ID,
    name: 'THE CHAMPIONSHIP',
    status: 'registration',
    is_paid: true,
    entry_fee_paise: ENTRY_FEE_PAISE,
    max_participants: 32,
    confirmed_slots_count: 3,
  };

  wallets = new Map<string, SimWallet>();
  participants: Array<{ id: string; tournament_id: string; user_id: string; username: string }> = [];
  registrations: SimRegRow[] = [];
  walletTransactions: SimTx[] = [];
  private lockQueue = Promise.resolve();
  private txCounter = 0;

  seedWallet(userId: string, balancePaise: number, status: 'active' | 'frozen' = 'active') {
    this.wallets.set(userId, {
      id: `wal-${userId}`,
      user_id: userId,
      available_balance_paise: balancePaise,
      total_spent_paise: 0,
      status,
      version: 1,
    });
  }

  private async withTxLock<T>(fn: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const prev = this.lockQueue;
    this.lockQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      // Snapshot state for atomic rollback on unhandled exception
      const snapshot = {
        tourney: { ...this.tourney },
        wallets: new Map(Array.from(this.wallets.entries()).map(([k, v]) => [k, { ...v }])),
        participants: this.participants.map((p) => ({ ...p })),
        registrations: this.registrations.map((r) => ({ ...r })),
        walletTransactions: this.walletTransactions.map((t) => ({ ...t })),
      };
      try {
        return await fn();
      } catch (err) {
        this.tourney = snapshot.tourney;
        this.wallets = snapshot.wallets;
        this.participants = snapshot.participants;
        this.registrations = snapshot.registrations;
        this.walletTransactions = snapshot.walletTransactions;
        throw err;
      }
    } finally {
      release();
    }
  }

  private assertUniqueConstraints() {
    const seenKeys = new Set<string>();
    for (const tx of this.walletTransactions) {
      if (seenKeys.has(tx.idempotency_key)) {
        throw new Error(`23505: duplicate key value violates unique constraint "wallet_transactions_idempotency_key_key"`);
      }
      seenKeys.add(tx.idempotency_key);
    }

    const activeRegPairs = new Set<string>();
    for (const r of this.registrations) {
      if (r.status === 'pending_payment' || r.status === 'confirmed') {
        const key = `${r.tournament_id}:${r.user_id}`;
        if (activeRegPairs.has(key)) {
          throw new Error(`23505: duplicate key value violates unique constraint "idx_active_tournament_registration"`);
        }
        activeRegPairs.add(key);
      }
    }
  }

  async registerTournamentWithWallet(
    userId: string,
    opts?: { simulatePostDebitFailure?: boolean }
  ): Promise<Record<string, any>> {
    return this.withTxLock(async () => {
      if (this.tourney.status !== 'registration') {
        return { success: false, code: 'REGISTRATION_CLOSED', message: 'Tournament registration is currently closed.' };
      }

      if (this.participants.some((p) => p.tournament_id === this.tourney.id && p.user_id === userId)) {
        return { success: false, code: 'ALREADY_REGISTERED', message: 'You are already registered for this tournament.' };
      }

      if (this.participants.length >= this.tourney.max_participants) {
        return { success: false, code: 'CAPACITY_FULL', message: 'Tournament capacity is full. No more slots available.' };
      }

      const wallet = this.wallets.get(userId);
      if (!wallet) {
        return { success: false, code: 'INSUFFICIENT_WALLET_BALANCE', message: 'Insufficient wallet balance. Please add funds.' };
      }
      if (wallet.status !== 'active') {
        return { success: false, code: 'WALLET_RESTRICTED', message: `Your wallet is ${wallet.status}.` };
      }
      if (wallet.available_balance_paise < this.tourney.entry_fee_paise) {
        return {
          success: false,
          code: 'INSUFFICIENT_WALLET_BALANCE',
          available_balance_paise: wallet.available_balance_paise,
          entry_fee_paise: this.tourney.entry_fee_paise,
          message: 'Insufficient wallet balance. Please add funds.',
        };
      }

      wallet.available_balance_paise -= this.tourney.entry_fee_paise;
      wallet.total_spent_paise += this.tourney.entry_fee_paise;
      wallet.version += 1;

      this.txCounter += 1;
      this.walletTransactions.push({
        id: `tx-${this.txCounter}`,
        user_id: userId,
        tournament_id: this.tourney.id,
        transaction_type: 'TOURNAMENT_ENTRY_FEE',
        amount_paise: this.tourney.entry_fee_paise,
        status: 'completed',
        idempotency_key: `tourney-wallet-entry-${this.tourney.id}-${userId}-${crypto.randomUUID()}`,
        created_at: Date.now() + this.txCounter,
      });

      if (opts?.simulatePostDebitFailure) {
        throw new Error('Simulated participant enrollment DB failure');
      }

      const partId = `part-${userId}-${this.txCounter}`;
      this.participants.push({
        id: partId,
        tournament_id: this.tourney.id,
        user_id: userId,
        username: `Player-${userId}`,
      });

      // Step 16: supersede stale pending/active rows before confirmed upsert
      for (const r of this.registrations) {
        if (
          r.tournament_id === this.tourney.id &&
          r.user_id === userId &&
          ['pending_payment', 'payment_submitted', 'under_verification', 'approved', 'confirmed'].includes(r.status)
        ) {
          r.status = 'cancelled';
        }
      }

      const latest = this.registrations
        .filter((r) => r.tournament_id === this.tourney.id && r.user_id === userId)
        .sort((a, b) => b.created_at - a.created_at)[0];

      let regId: string;
      if (latest) {
        latest.participant_id = partId;
        latest.status = 'confirmed';
        latest.payment_method = 'wallet';
        regId = latest.id;
      } else {
        regId = `reg-${this.txCounter}`;
        this.registrations.push({
          id: regId,
          tournament_id: this.tourney.id,
          user_id: userId,
          participant_id: partId,
          status: 'confirmed',
          payment_method: 'wallet',
          created_at: Date.now() + this.txCounter,
        });
      }

      this.tourney.confirmed_slots_count = this.participants.length;
      this.assertUniqueConstraints();

      return {
        success: true,
        is_paid: true,
        payment_method: 'wallet',
        participant_id: partId,
        registration_id: regId,
        amount_paise: this.tourney.entry_fee_paise,
        entry_fee_inr: 30,
        balance_after_paise: wallet.available_balance_paise,
        balance_after_inr: wallet.available_balance_paise / 100,
        message: 'Registration successful! Your wallet has been charged.',
      };
    });
  }

  async cancelRegistrationWithRefund(userId: string): Promise<Record<string, any>> {
    return this.withTxLock(async () => {
      const idx = this.participants.findIndex((p) => p.tournament_id === this.tourney.id && p.user_id === userId);
      if (idx === -1) {
        return { success: false, message: 'No active participant record found.' };
      }

      const latestEntry = this.walletTransactions
        .filter((t) => t.user_id === userId && t.tournament_id === this.tourney.id && t.transaction_type === 'TOURNAMENT_ENTRY_FEE')
        .sort((a, b) => b.created_at - a.created_at)[0];

      if (latestEntry) {
        const refundKey = `tourney-wallet-refund-${latestEntry.id}`;
        const legacyKey = `tourney-wallet-refund-${this.tourney.id}-${userId}`;
        const alreadyRefunded = this.walletTransactions.some(
          (t) =>
            t.idempotency_key === refundKey ||
            (t.idempotency_key === legacyKey && t.created_at >= latestEntry.created_at)
        );
        if (!alreadyRefunded) {
          const w = this.wallets.get(userId)!;
          w.available_balance_paise += latestEntry.amount_paise;
          this.txCounter += 1;
          this.walletTransactions.push({
            id: `tx-ref-${this.txCounter}`,
            user_id: userId,
            tournament_id: this.tourney.id,
            transaction_type: 'TOURNAMENT_ENTRY_REFUND',
            amount_paise: latestEntry.amount_paise,
            status: 'completed',
            idempotency_key: refundKey,
            created_at: Date.now() + this.txCounter,
          });
        }
      }

      this.participants.splice(idx, 1);
      for (const r of this.registrations) {
        if (r.tournament_id === this.tourney.id && r.user_id === userId) {
          r.status = 'cancelled';
        }
      }
      this.assertUniqueConstraints();
      return { success: true };
    });
  }
}

function makeRpcSupabaseMock(sim: ChampionshipSqlSimulator, opts?: { simulatePostDebitFailure?: boolean; rpcMissing?: boolean }) {
  return {
    rpc: async (fnName: string, params: Record<string, any>) => {
      if (opts?.rpcMissing) {
        return { data: null, error: { code: 'PGRST202', message: `Could not find the function public.${fnName}` } };
      }
      if (fnName === 'register_tournament_with_wallet') {
        try {
          const data = await sim.registerTournamentWithWallet(params.p_user_id, {
            simulatePostDebitFailure: opts?.simulatePostDebitFailure,
          });
          return { data, error: null };
        } catch (err: any) {
          return { data: null, error: { message: err.message } };
        }
      }
      return { data: null, error: { code: 'PGRST202', message: 'Not found' } };
    },
    from: () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({ data: sim.tourney, error: null }),
          eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }),
          ilike: () => ({ maybeSingle: async () => ({ data: null, error: null }) }),
          limit: () => ({ maybeSingle: async () => ({ data: null, error: null }) }),
        }),
      }),
    }),
    auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) },
  } as any;
}

async function runTests() {
  console.log('Running THE CHAMPIONSHIP Wallet Registration Verification Suite...');
  let passed = 0;

  // Scenario 1: Sufficient wallet balance (₹50 -> ₹20)
  {
    const sim = new ChampionshipSqlSimulator();
    sim.seedWallet('u1', 5000);
    const sb = makeRpcSupabaseMock(sim);
    const res = await selfRegisterTournament(sb, 'u1', TOURNAMENT_ID, { rulesAccepted: true });
    assert.equal(res.success, true);
    assert.equal(res.message, 'Registration successful! Your wallet has been charged.');
    assert.equal(res.paymentMethod, 'wallet');
    assert.equal(sim.wallets.get('u1')!.available_balance_paise, 2000);
    assert.equal(sim.walletTransactions.filter((t) => t.user_id === 'u1' && t.transaction_type === 'TOURNAMENT_ENTRY_FEE').length, 1);
    console.log('PASS 1: Sufficient wallet balance -> registration succeeds and deducts ₹30');
    passed++;
  }

  // Scenario 2: Exact wallet balance (₹30 -> ₹0)
  {
    const sim = new ChampionshipSqlSimulator();
    sim.seedWallet('u2', 3000);
    const sb = makeRpcSupabaseMock(sim);
    const res = await selfRegisterTournament(sb, 'u2', TOURNAMENT_ID, { rulesAccepted: true });
    assert.equal(res.success, true);
    assert.equal(res.message, 'Registration successful! Your wallet has been charged.');
    assert.equal(sim.wallets.get('u2')!.available_balance_paise, 0);
    console.log('PASS 2: Exact wallet balance -> registration succeeds with ₹0 remaining');
    passed++;
  }

  // Scenario 3: Insufficient wallet balance (₹29.99 -> rejected, no negative balance, no WhatsApp/UPI)
  {
    const sim = new ChampionshipSqlSimulator();
    sim.seedWallet('u3', 2999);
    const sb = makeRpcSupabaseMock(sim);
    const res = await selfRegisterTournament(sb, 'u3', TOURNAMENT_ID, { rulesAccepted: true });
    assert.equal(res.success, false);
    assert.equal(res.code, 'INSUFFICIENT_WALLET_BALANCE');
    assert.equal(res.message, 'Insufficient wallet balance. Please add funds.');
    assert.equal(sim.wallets.get('u3')!.available_balance_paise, 2999);
    assert.equal(sim.walletTransactions.length, 0);
    assert.equal(sim.participants.length, 0);
    console.log('PASS 3: Insufficient wallet balance -> rejected cleanly with zero deduction');
    passed++;
  }

  // Scenario 4: Repeated registration click -> only one deduction
  {
    const sim = new ChampionshipSqlSimulator();
    sim.seedWallet('u4', 10000);
    const sb = makeRpcSupabaseMock(sim);
    const r1 = await selfRegisterTournament(sb, 'u4', TOURNAMENT_ID, { rulesAccepted: true });
    const r2 = await selfRegisterTournament(sb, 'u4', TOURNAMENT_ID, { rulesAccepted: true });
    assert.equal(r1.success, true);
    assert.equal(r2.success, false);
    assert.equal(r2.code, 'ALREADY_REGISTERED');
    assert.equal(r2.message, 'You are already registered for this tournament.');
    assert.equal(sim.wallets.get('u4')!.available_balance_paise, 7000);
    assert.equal(sim.walletTransactions.length, 1);
    console.log('PASS 4: Repeated registration click -> only one deduction');
    passed++;
  }

  // Scenario 5: Network interruption / retry & Production Bug Repro (withdraw + dirty whatsapp_manual row -> re-register -> withdraw again)
  {
    const sim = new ChampionshipSqlSimulator();
    sim.seedWallet('u5', 5000);
    // Pre-seed legacy production failure state: user joined, withdrew with legacy refund key, and old buggy code created a dirty pending_payment row
    sim.walletTransactions.push(
      {
        id: 'legacy-entry',
        user_id: 'u5',
        tournament_id: TOURNAMENT_ID,
        transaction_type: 'TOURNAMENT_ENTRY_FEE',
        amount_paise: 3000,
        status: 'completed',
        idempotency_key: `tourney-wallet-entry-${TOURNAMENT_ID}-u5`,
        created_at: 100,
      },
      {
        id: 'legacy-refund',
        user_id: 'u5',
        tournament_id: TOURNAMENT_ID,
        transaction_type: 'TOURNAMENT_ENTRY_REFUND',
        amount_paise: 3000,
        status: 'completed',
        idempotency_key: `tourney-wallet-refund-${TOURNAMENT_ID}-u5`,
        created_at: 200,
      }
    );
    sim.registrations.push(
      {
        id: 'reg-old-cancelled',
        tournament_id: TOURNAMENT_ID,
        user_id: 'u5',
        participant_id: null,
        status: 'cancelled',
        payment_method: 'wallet',
        created_at: 100,
      },
      {
        id: 'reg-dirty-whatsapp',
        tournament_id: TOURNAMENT_ID,
        user_id: 'u5',
        participant_id: null,
        status: 'pending_payment',
        payment_method: 'whatsapp_manual',
        created_at: 300,
      }
    );

    const sb = makeRpcSupabaseMock(sim);
    const reReg = await selfRegisterTournament(sb, 'u5', TOURNAMENT_ID, { rulesAccepted: true });
    assert.equal(reReg.success, true, `Expected re-registration after withdrawal to succeed, got: ${reReg.message}`);
    assert.equal(sim.wallets.get('u5')!.available_balance_paise, 2000);
    // Network retry right after success must NOT deduct again
    const retryAfterNetworkDrop = await selfRegisterTournament(sb, 'u5', TOURNAMENT_ID, { rulesAccepted: true });
    assert.equal(retryAfterNetworkDrop.success, false);
    assert.equal(retryAfterNetworkDrop.code, 'ALREADY_REGISTERED');
    assert.equal(sim.wallets.get('u5')!.available_balance_paise, 2000);
    // Withdraw again -> must refund cleanly without legacy refund key blocking it
    const cancelAgain = await sim.cancelRegistrationWithRefund('u5');
    assert.equal(cancelAgain.success, true);
    assert.equal(sim.wallets.get('u5')!.available_balance_paise, 5000);
    console.log('PASS 5: Network retry & post-withdrawal re-registration (THE CHAMPIONSHIP root cause) -> exact balance & zero collisions');
    passed++;
  }

  // Scenario 6: Registration failure -> wallet deduction rolled back atomically
  {
    const sim = new ChampionshipSqlSimulator();
    sim.seedWallet('u6', 6000);
    const failingSb = makeRpcSupabaseMock(sim, { simulatePostDebitFailure: true });
    const res = await selfRegisterTournament(failingSb, 'u6', TOURNAMENT_ID, { rulesAccepted: true });
    assert.equal(res.success, false);
    assert.equal(sim.wallets.get('u6')!.available_balance_paise, 6000);
    assert.equal(sim.walletTransactions.length, 0);
    assert.equal(sim.participants.length, 0);
    console.log('PASS 6: Registration failure mid-transaction -> wallet deduction rolled back');
    passed++;
  }

  // Scenario 7: Two simultaneous registration requests -> serialized, no double charging
  {
    const sim = new ChampionshipSqlSimulator();
    sim.seedWallet('u7', 6000);
    const sb = makeRpcSupabaseMock(sim);
    const [rA, rB] = await Promise.all([
      selfRegisterTournament(sb, 'u7', TOURNAMENT_ID, { rulesAccepted: true }),
      selfRegisterTournament(sb, 'u7', TOURNAMENT_ID, { rulesAccepted: true }),
    ]);
    const successes = [rA, rB].filter((r) => r.success);
    const failures = [rA, rB].filter((r) => !r.success);
    assert.equal(successes.length, 1);
    assert.equal(failures.length, 1);
    assert.equal(failures[0].code, 'ALREADY_REGISTERED');
    assert.equal(sim.wallets.get('u7')!.available_balance_paise, 3000);
    assert.equal(sim.walletTransactions.length, 1);
    console.log('PASS 7: Two simultaneous registration requests -> exactly one charge');
    passed++;
  }

  // Scenario 8: Full tournament -> registration rejected without deduction
  {
    const sim = new ChampionshipSqlSimulator();
    sim.tourney.max_participants = 1;
    sim.seedWallet('u8-first', 5000);
    sim.seedWallet('u8-second', 5000);
    const sb = makeRpcSupabaseMock(sim);
    const first = await selfRegisterTournament(sb, 'u8-first', TOURNAMENT_ID, { rulesAccepted: true });
    const second = await selfRegisterTournament(sb, 'u8-second', TOURNAMENT_ID, { rulesAccepted: true });
    assert.equal(first.success, true);
    assert.equal(second.success, false);
    assert.equal(second.code, 'CAPACITY_FULL');
    assert.equal(sim.wallets.get('u8-second')!.available_balance_paise, 5000);
    assert.equal(sim.walletTransactions.filter((t) => t.user_id === 'u8-second').length, 0);
    console.log('PASS 8: Full tournament -> rejected cleanly without wallet deduction');
    passed++;
  }

  // Scenario 9: Static & code invariants (Wallet-only payment, no UPI/QR/WhatsApp fallback, migration hardening)
  {
    const cardPath = path.resolve(__dirname, '../components/tournament/TournamentRegistrationCard.tsx');
    const cardSrc = fs.readFileSync(cardPath, 'utf8');
    assert(!cardSrc.includes('AddMoneyModal'), 'TournamentRegistrationCard must not render AddMoneyModal');
    assert(!cardSrc.includes('generateWhatsAppPaymentLink'), 'TournamentRegistrationCard must not use WhatsApp payment fallback');
    assert(cardSrc.includes('Insufficient wallet balance. Please add funds.'), 'TournamentRegistrationCard includes exact insufficient balance message');
    assert(cardSrc.includes('Registration successful! Your wallet has been charged.'), 'TournamentRegistrationCard includes exact success message');

    const svcPath = path.resolve(__dirname, '../services/playerDashboardService.ts');
    const svcSrc = fs.readFileSync(svcPath, 'utf8');
    assert(!svcSrc.includes("payment_method: 'whatsapp_manual'"), 'playerDashboardService must not create whatsapp_manual paid registrations');
    assert(svcSrc.includes('if (isPaidTournament)'), 'Paid tournament without RPC fails closed');

    const migPath = path.resolve(__dirname, '../supabase/migrations/20261211160000_fix_tournament_wallet_registration.sql');
    const migSrc = fs.readFileSync(migPath, 'utf8');
    assert(migSrc.includes('SECURITY DEFINER'), 'Migration RPCs are SECURITY DEFINER');
    assert(migSrc.includes('SET search_path = pg_catalog, public, extensions, pg_temp'), 'register_tournament_with_wallet sets safe search_path');
    assert(migSrc.includes('pg_advisory_xact_lock'), 'Serializes registration attempts');
    assert(migSrc.includes('gen_random_uuid()'), 'Uses unique entry idempotency key per entry cycle');
    assert(migSrc.includes("WHERE id = v_wallet.id\n      AND available_balance_paise >= v_tourney.entry_fee_paise"), 'Wallet update enforces non-negative atomic predicate');
    assert(migSrc.includes("REVOKE ALL ON FUNCTION public.register_tournament_with_wallet(UUID, UUID, BOOLEAN, TEXT) FROM PUBLIC, anon;"), 'Revokes PUBLIC and anon grants');
    assert(migSrc.includes("tourney-wallet-refund-' || v_entry_tx.id::text"), 'Refund RPC keys refunds per entry tx');

    // Verify normalization helper
    const closedNorm = normalizeTournamentRegistrationResult({ success: false, code: 'REGISTRATION_CLOSED', message: 'old' });
    assert.equal(closedNorm.message, 'Tournament registration is currently closed.');
    console.log('PASS 9: Code & SQL migration invariants verified (wallet-only payment enforced)');
    passed++;
  }

  console.log(`\nALL ${passed}/9 TEST SUITES PASSED`);
}

runTests().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
