import 'server-only';
import { createClient, getAuthenticatedUser } from '@/lib/supabase/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { getOrCreatePlayerWallet, getWalletPaymentSettings } from '@/services/walletService';
import { generatePaymentProofUrl, isValidPaymentProofPublicId } from '@/lib/cloudinary/payment-proof';
import {
  buildAccountPerformanceRows,
  computeUpiAnalyticsDateRange,
  getAccountRemainingCapacity,
  selectNextEligibleAccount,
} from '@/lib/upi/circleEngine';
import type {
  UpiAccountRecord,
  UpiAdminAlert,
  UpiAnalyticsReport,
  UpiAnalyticsTimeframe,
  UpiCircleOverviewKpis,
  UpiCircleSettings,
  UpiPaymentSession,
  UpiRecoveryActionType,
  UpiRecoveryPreview,
  UpiRotationEvent,
  UpiRotationMode,
} from '@/types/upiCircle';
import type { WalletDepositRecord } from '@/types/wallet';

function mapAccountRow(row: any): UpiAccountRecord {
  const maxTx = Number(row.max_successful_transactions ?? 17);
  const countTx = Number(row.verified_transactions_count ?? 0);
  const totalPaise = Number(row.total_approved_amount_paise ?? 0);
  const cyclePaise = Number(row.cycle_approved_amount_paise ?? 0);

  return {
    id: row.id,
    accountCode: row.account_code || `UPI-${String(row.id).slice(0, 6).toUpperCase()}`,
    displayName: row.display_name || row.account_holder_name,
    upiId: row.upi_id,
    accountHolderName: row.account_holder_name,
    phoneNumber: row.phone_number ?? null,
    qrCodeUrl: row.qr_code_url ?? null,
    status: row.status || (row.is_active ? 'active' : row.is_enabled ? 'queued' : 'disabled'),
    maxSuccessfulTransactions: maxTx,
    verifiedTransactionsCount: countTx,
    remainingCapacity: getAccountRemainingCapacity({
      maxSuccessfulTransactions: maxTx,
      verifiedTransactionsCount: countTx,
    }),
    totalVerifiedCount: Number(row.total_verified_count ?? 0),
    totalApprovedAmountPaise: totalPaise,
    totalApprovedAmountInr: totalPaise / 100,
    cycleApprovedAmountPaise: cyclePaise,
    cycleApprovedAmountInr: cyclePaise / 100,
    rotationCount: Number(row.rotation_count ?? 0),
    isActive: Boolean(row.is_active),
    isEnabled: Boolean(row.is_enabled),
    priority: Number(row.priority ?? 100),
    queueOrder: Number(row.queue_order ?? 0),
    scheduledActivateAt: row.scheduled_activate_at ?? null,
    holdUntil: row.hold_until ?? null,
    firstActivatedAt: row.first_activated_at ?? null,
    lastActivatedAt: row.last_activated_at ?? null,
    lastRotatedAt: row.last_rotated_at ?? null,
    lastPaymentAt: row.last_payment_at ?? null,
    totalActiveSeconds: Number(row.total_active_seconds ?? 0),
    isArchived: Boolean(row.is_archived),
    notes: row.notes ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapSettingsRow(row: any): UpiCircleSettings {
  return {
    defaultTransactionLimit: Number(row?.default_transaction_limit ?? 17),
    rotationMode: (row?.rotation_mode as UpiRotationMode) || 'automatic',
    autoActivate: row?.auto_activate !== false,
    skipUnavailable: row?.skip_unavailable !== false,
    pauseBetweenRotationsSeconds: Number(row?.pause_between_rotations_seconds ?? 0),
    rotationCooldownUntil: row?.rotation_cooldown_until ?? null,
    maxActiveAccounts: Number(row?.max_active_accounts ?? 1),
    globalUpiEnabled: row?.global_upi_enabled !== false,
    emergencyPaused: Boolean(row?.emergency_paused),
    emergencyPauseReason: row?.emergency_pause_reason ?? null,
    sessionExpiryMinutes: Number(row?.session_expiry_minutes ?? 20),
    nextForcedAccountId: row?.next_forced_account_id ?? null,
    updatedAt: row?.updated_at ?? null,
  };
}

export async function getActiveUpiAvailability(): Promise<{
  available: boolean;
  message?: string;
  account?: {
    id: string | null;
    accountCode?: string | null;
    displayName?: string | null;
    upiId: string;
    accountHolderName: string;
    phoneNumber?: string | null;
    qrCodeUrl?: string | null;
  } | null;
  sessionExpiryMinutes: number;
}> {
  const adminClient = createAdminClient();
  const { data, error } = await (adminClient.rpc as any)('get_active_upi_account');

  if (!error && data && data.success) {
    return {
      available: Boolean(data.has_active_account),
      message: data.message,
      sessionExpiryMinutes: Number(data.session_expiry_minutes ?? 20),
      account: data.account
        ? {
            id: data.account.id || null,
            accountCode: data.account.account_code || null,
            displayName: data.account.display_name || data.account.account_holder_name,
            upiId: data.account.upi_id,
            accountHolderName: data.account.account_holder_name,
            phoneNumber: data.account.phone_number || null,
            qrCodeUrl: data.account.qr_code_url || null,
          }
        : null,
    };
  }

  // Fallback to legacy wallet_payment_settings before migration is applied
  const legacy = await getWalletPaymentSettings(adminClient);
  return {
    available: Boolean(legacy.upiId),
    sessionExpiryMinutes: 20,
    account: {
      id: null,
      upiId: legacy.upiId,
      accountHolderName: legacy.accountHolderName,
      phoneNumber: legacy.upiPhoneNumber || null,
      qrCodeUrl: legacy.upiQrImageUrl || null,
    },
  };
}

export async function createOrResumeCustomerPaymentSession(
  userId: string,
  amountInr?: number
): Promise<{ success: boolean; session?: UpiPaymentSession; resumed?: boolean; error?: string; code?: string }> {
  const wallet = await getOrCreatePlayerWallet(userId);
  const authUser = await getAuthenticatedUser();
  const client = authUser && authUser.id === userId ? await createClient() : createAdminClient();

  const { data, error } = await (client.rpc as any)('create_upi_payment_session', {
    p_user_id: userId,
    p_wallet_id: wallet.id,
    p_amount_inr: amountInr ?? null,
  });

  if (error) {
    // Graceful fallback if migration is not yet applied
    if (/function public\.create_upi_payment_session/i.test(error.message || '')) {
      const fallback = await getWalletPaymentSettings(client);
      const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      return {
        success: true,
        resumed: false,
        session: {
          id: '',
          sessionRef: `SES-${dateStr}-LEGACY`,
          depositReference: `DEP-${dateStr}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`,
          upiAccountId: '',
          assignedUpiId: fallback.upiId,
          assignedAccountName: fallback.accountHolderName,
          assignedHolderName: fallback.accountHolderName,
          assignedPhoneNumber: fallback.upiPhoneNumber || null,
          assignedQrUrl: fallback.upiQrImageUrl || null,
          expiresAt: new Date(Date.now() + 20 * 60 * 1000).toISOString(),
          amountInr: amountInr ?? null,
        },
      };
    }
    return { success: false, code: 'DB_ERROR', error: error.message };
  }

  if (!data?.success || !data?.session) {
    return {
      success: false,
      code: data?.code || 'NO_ELIGIBLE_UPI',
      error: data?.error || 'Unable to assign a payment QR right now.',
    };
  }

  const s = data.session;
  return {
    success: true,
    resumed: Boolean(data.resumed),
    session: {
      id: s.id,
      sessionRef: s.session_ref,
      depositReference: s.deposit_reference,
      upiAccountId: s.upi_account_id,
      assignedUpiId: s.assigned_upi_id,
      assignedAccountName: s.assigned_account_name,
      assignedHolderName: s.assigned_holder_name,
      assignedPhoneNumber: s.assigned_phone_number ?? null,
      assignedQrUrl: s.assigned_qr_url ?? null,
      assignedAccountCode: s.assigned_account_code ?? null,
      expiresAt: s.expires_at,
      amountInr: s.amount_inr !== null && s.amount_inr !== undefined ? Number(s.amount_inr) : null,
    },
  };
}

export interface UpiCircleDashboardBundle {
  schemaReady: boolean;
  accounts: UpiAccountRecord[];
  activeAccount: UpiAccountRecord | null;
  nextQueuedAccount: UpiAccountRecord | null;
  settings: UpiCircleSettings;
  kpis: UpiCircleOverviewKpis;
  rotationEvents: UpiRotationEvent[];
  alerts: UpiAdminAlert[];
  analytics: UpiAnalyticsReport;
  deposits: WalletDepositRecord[];
  depositsTotalCount: number;
}

export async function getUpiCircleDashboardBundle(options?: {
  timeframe?: UpiAnalyticsTimeframe;
  customFrom?: string | null;
  customTo?: string | null;
  depositStatus?: string;
  depositAccountId?: string;
  depositSearch?: string;
  depositAmountMin?: number | null;
  depositAmountMax?: number | null;
  depositApproverId?: string;
  depositPage?: number;
  depositPageSize?: number;
}): Promise<UpiCircleDashboardBundle> {
  const adminClient = createAdminClient();
  const timeframe: UpiAnalyticsTimeframe = options?.timeframe || 'this_month';
  const { fromIso, toIso } = computeUpiAnalyticsDateRange(
    timeframe,
    options?.customFrom,
    options?.customTo
  );

  const [accountsRes, settingsRes, eventsRes, alertsRes, allDepositsAnalyticsRes] = await Promise.all([
    (adminClient.from('upi_accounts') as any).select('*').order('queue_order', { ascending: true }).order('created_at', { ascending: true }),
    (adminClient.from('upi_circle_settings') as any).select('*').eq('id', 1).maybeSingle(),
    (adminClient.from('upi_rotation_events') as any).select('*').order('created_at', { ascending: false }).limit(50),
    (adminClient.from('upi_admin_alerts') as any).select('*').order('created_at', { ascending: false }).limit(40),
    (adminClient.from('wallet_deposits') as any)
      .select('id, user_id, amount_paise, amount_inr, status, upi_account_id, approved_at, reviewed_at, created_at')
      .order('created_at', { ascending: false }),
  ]);

  const schemaReady = !accountsRes.error && !settingsRes.error;
  const accounts: UpiAccountRecord[] = schemaReady ? (accountsRes.data || []).map(mapAccountRow) : [];
  const settings = mapSettingsRow(settingsRes?.data);

  const accountNameMap = new Map<string, string>(
    accounts.map((a) => [a.id, `${a.displayName} (${a.upiId})`])
  );

  const activeAccount = accounts.find((a) => a.isActive && a.status === 'active') || null;
  const nextQueuedAccount = selectNextEligibleAccount(accounts, activeAccount?.id || null, settings);

  // Analytics & KPI dates (IST boundaries)
  const todayRange = computeUpiAnalyticsDateRange('today');
  const yestRange = computeUpiAnalyticsDateRange('yesterday');
  const weekRange = computeUpiAnalyticsDateRange('last_7_days');
  const monthRange = computeUpiAnalyticsDateRange('this_month');

  const rawDeps = (allDepositsAnalyticsRes.data || []) as Array<{
    id: string;
    user_id: string;
    amount_paise: number;
    amount_inr: number;
    status: string;
    upi_account_id?: string | null;
    approved_at?: string | null;
    reviewed_at?: string | null;
    created_at: string;
  }>;

  let todayCount = 0;
  let todayInr = 0;
  let yestInr = 0;
  let weekInr = 0;
  let monthInr = 0;
  let lifetimeInr = 0;
  let pendingInr = 0;
  let pendingCount = 0;
  let rejectedInr = 0;
  let rejectedCount = 0;

  const periodApprovedDeps: typeof rawDeps = [];
  const periodCustomerIds = new Set<string>();
  let periodPendingCount = 0;
  let periodPendingInr = 0;
  let periodRejectedCount = 0;
  let periodRejectedInr = 0;

  const inRange = (ts: string | null | undefined, r: { fromIso: string | null; toIso: string | null }) => {
    if (!ts) return false;
    if (r.fromIso && ts < r.fromIso) return false;
    if (r.toIso && ts > r.toIso) return false;
    return true;
  };

  for (const d of rawDeps) {
    const inr = Number(d.amount_inr || 0);
    if (d.status === 'approved') {
      const apprAt = d.approved_at || d.reviewed_at || d.created_at;
      lifetimeInr += inr;
      if (inRange(apprAt, todayRange)) {
        todayCount += 1;
        todayInr += inr;
      }
      if (inRange(apprAt, yestRange)) yestInr += inr;
      if (inRange(apprAt, weekRange)) weekInr += inr;
      if (inRange(apprAt, monthRange)) monthInr += inr;
      if (inRange(apprAt, { fromIso, toIso })) {
        periodApprovedDeps.push(d);
        periodCustomerIds.add(d.user_id);
      }
    } else if (d.status === 'under_review' || d.status === 'pending') {
      pendingCount += 1;
      pendingInr += inr;
      if (inRange(d.created_at, { fromIso, toIso })) {
        periodPendingCount += 1;
        periodPendingInr += inr;
      }
    } else if (d.status === 'rejected') {
      rejectedCount += 1;
      rejectedInr += inr;
      if (inRange(d.reviewed_at || d.created_at, { fromIso, toIso })) {
        periodRejectedCount += 1;
        periodRejectedInr += inr;
      }
    }
  }

  const nonArchived = accounts.filter((a) => !a.isArchived);
  const kpis: UpiCircleOverviewKpis = {
    totalAccounts: nonArchived.length,
    activeAccounts: nonArchived.filter((a) => a.status === 'active').length,
    queuedAccounts: nonArchived.filter((a) => a.status === 'queued').length,
    exhaustedAccounts: nonArchived.filter((a) => a.status === 'exhausted').length,
    completedAccounts: nonArchived.filter((a) => a.status === 'completed').length,
    pausedAccounts: nonArchived.filter((a) => a.status === 'paused' || a.status === 'maintenance').length,
    disabledAccounts: nonArchived.filter((a) => a.status === 'disabled').length,
    todaySuccessfulTransfers: todayCount,
    todayCollectionInr: Number(todayInr.toFixed(2)),
    yesterdayCollectionInr: Number(yestInr.toFixed(2)),
    weekCollectionInr: Number(weekInr.toFixed(2)),
    monthCollectionInr: Number(monthInr.toFixed(2)),
    lifetimeCollectionInr: Number(lifetimeInr.toFixed(2)),
    pendingDepositAmountInr: Number(pendingInr.toFixed(2)),
    pendingDepositCount: pendingCount,
    rejectedDepositAmountInr: Number(rejectedInr.toFixed(2)),
    rejectedDepositCount: rejectedCount,
    currentAccountRemainingCapacity: activeAccount ? activeAccount.remainingCapacity : 0,
  };

  // Daily series for selected period (up to 30 days bucketed in IST)
  const dayBuckets = new Map<string, { approvedAmountInr: number; approvedCount: number }>();
  for (const d of periodApprovedDeps) {
    const ts = new Date(d.approved_at || d.reviewed_at || d.created_at);
    const istDateStr = new Date(ts.getTime() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
    const cur = dayBuckets.get(istDateStr) || { approvedAmountInr: 0, approvedCount: 0 };
    cur.approvedAmountInr += Number(d.amount_inr || 0);
    cur.approvedCount += 1;
    dayBuckets.set(istDateStr, cur);
  }

  const dailySeries = Array.from(dayBuckets.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .slice(-30)
    .map(([date, stats]) => ({
      date,
      label: date.slice(5),
      approvedAmountInr: Number(stats.approvedAmountInr.toFixed(2)),
      approvedCount: stats.approvedCount,
    }));

  const accountPerformance = buildAccountPerformanceRows(nonArchived, periodApprovedDeps);
  const bestAcc = [...accountPerformance].sort((a, b) => b.totalApprovedAmountInr - a.totalApprovedAmountInr)[0];

  const periodTotalInr = periodApprovedDeps.reduce((sum, d) => sum + Number(d.amount_inr || 0), 0);
  const rotationEvents: UpiRotationEvent[] = (eventsRes.data || []).map((ev: any) => ({
    id: ev.id,
    fromUpiAccountId: ev.from_upi_account_id,
    toUpiAccountId: ev.to_upi_account_id,
    fromAccountName: ev.from_upi_account_id ? accountNameMap.get(ev.from_upi_account_id) || null : null,
    toAccountName: ev.to_upi_account_id ? accountNameMap.get(ev.to_upi_account_id) || null : null,
    triggerType: ev.trigger_type,
    rotationMode: ev.rotation_mode,
    verifiedPaymentsAtRotation: Number(ev.verified_payments_at_rotation ?? 0),
    configuredLimit: Number(ev.configured_limit ?? 17),
    triggeredBy: ev.triggered_by,
    depositIdTrigger: ev.deposit_id_trigger,
    notes: ev.notes,
    createdAt: ev.created_at,
  }));

  const rotationsInPeriod = rotationEvents.filter((ev) => inRange(ev.createdAt, { fromIso, toIso })).length;

  const analytics: UpiAnalyticsReport = {
    timeframe,
    fromIso,
    toIso,
    totalSuccessfulDeposits: periodApprovedDeps.length,
    totalApprovedAmountInr: Number(periodTotalInr.toFixed(2)),
    averageDepositInr:
      periodApprovedDeps.length > 0 ? Number((periodTotalInr / periodApprovedDeps.length).toFixed(2)) : 0,
    pendingDepositsCount: periodPendingCount,
    pendingDepositsAmountInr: Number(periodPendingInr.toFixed(2)),
    rejectedDepositsCount: periodRejectedCount,
    rejectedDepositsAmountInr: Number(periodRejectedInr.toFixed(2)),
    uniqueCustomers: periodCustomerIds.size,
    totalRotationsInPeriod: rotationsInPeriod,
    bestPerformingAccountName: bestAcc && bestAcc.totalApprovedAmountInr > 0 ? bestAcc.displayName : null,
    bestPerformingAccountAmountInr: bestAcc ? bestAcc.totalApprovedAmountInr : 0,
    dailySeries,
    accountPerformance,
    liabilityNotice:
      'Approved UPI collections represent gross player wallet deposits (custodial liability until spent on tournament or 1v1 fees) — distinct from platform commission revenue. Pending/rejected deposits are excluded.',
  };

  // Paginated, searchable UPI transactions list
  const page = Math.max(1, options?.depositPage || 1);
  const pageSize = Math.max(1, Math.min(100, options?.depositPageSize || 25));
  const offset = (page - 1) * pageSize;

  let depQuery = (adminClient.from('wallet_deposits') as any).select('*', { count: 'exact' });
  if (options?.depositStatus && options.depositStatus !== 'all') {
    depQuery = depQuery.eq('status', options.depositStatus);
  }
  if (options?.depositAccountId && options.depositAccountId !== 'all') {
    depQuery = depQuery.eq('upi_account_id', options.depositAccountId);
  }
  if (options?.depositApproverId && options.depositApproverId !== 'all') {
    depQuery = depQuery.eq('reviewed_by', options.depositApproverId);
  }
  if (typeof options?.depositAmountMin === 'number' && !Number.isNaN(options.depositAmountMin)) {
    depQuery = depQuery.gte('amount_inr', options.depositAmountMin);
  }
  if (typeof options?.depositAmountMax === 'number' && !Number.isNaN(options.depositAmountMax)) {
    depQuery = depQuery.lte('amount_inr', options.depositAmountMax);
  }
  if (fromIso) {
    depQuery = depQuery.gte('created_at', fromIso);
  }
  if (toIso) {
    depQuery = depQuery.lte('created_at', toIso);
  }
  if (options?.depositSearch && options.depositSearch.trim()) {
    const term = `%${options.depositSearch.trim()}%`;
    depQuery = depQuery.or(
      `utr_reference.ilike.${term},deposit_reference.ilike.${term},assigned_upi_id.ilike.${term},assigned_account_name.ilike.${term}`
    );
  }

  depQuery = depQuery.order('created_at', { ascending: false }).range(offset, offset + pageSize - 1);
  const { data: pagedDepositsRaw, count: pagedCount } = await depQuery;

  const userIds = [
    ...new Set((pagedDepositsRaw || []).flatMap((r: any) => [r.user_id, r.reviewed_by]).filter(Boolean)),
  ];
  const profileMap = new Map<string, any>();
  if (userIds.length > 0) {
    const { data: profiles } = await (adminClient.from('profiles') as any)
      .select('id, display_name, efootball_id')
      .in('id', userIds);
    for (const p of profiles || []) profileMap.set(p.id, p);
  }

  const deposits: WalletDepositRecord[] = await Promise.all(
    (pagedDepositsRaw || []).map(async (row: any) => {
      let proofSignedUrl: string | null = null;
      if (row.proof_cloudinary_public_id && isValidPaymentProofPublicId(row.proof_cloudinary_public_id)) {
        try {
          proofSignedUrl = generatePaymentProofUrl(row.proof_cloudinary_public_id, 3600);
        } catch {
          // non-blocking
        }
      }
      const p = profileMap.get(row.user_id);
      const rev = row.reviewed_by ? profileMap.get(row.reviewed_by) : null;
      return {
        id: row.id,
        depositReference: row.deposit_reference,
        userId: row.user_id,
        userName: p?.display_name || p?.efootball_id || 'Player',
        userEmail: null,
        walletId: row.wallet_id,
        amountPaise: Number(row.amount_paise),
        amountInr: Number(row.amount_inr),
        status: row.status,
        paymentMethod: row.payment_method,
        utrReference: row.utr_reference,
        proofImagePath: row.proof_image_path,
        proofCloudinaryPublicId: row.proof_cloudinary_public_id || null,
        proofSignedUrl,
        adminNotes: row.admin_notes,
        rejectionReason: row.rejection_reason,
        reviewedBy: row.reviewed_by,
        reviewedByName: rev?.display_name || rev?.efootball_id || null,
        reviewedAt: row.reviewed_at,
        approvedAt: row.approved_at,
        upiAccountId: row.upi_account_id || null,
        sessionId: row.session_id || null,
        assignedUpiId: row.assigned_upi_id || null,
        assignedAccountName: row.assigned_account_name || null,
        assignedHolderName: row.assigned_holder_name || null,
        assignedQrUrl: row.assigned_qr_url || null,
        assignedAccountCode: row.assigned_account_code || null,
        expiresAt: row.expires_at || null,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      };
    })
  );

  const alerts: UpiAdminAlert[] = (alertsRes.data || []).map((a: any) => ({
    id: a.id,
    alertType: a.alert_type,
    severity: a.severity,
    upiAccountId: a.upi_account_id,
    depositId: a.deposit_id,
    title: a.title,
    message: a.message,
    metadata: a.metadata || {},
    isAcknowledged: Boolean(a.is_acknowledged),
    createdAt: a.created_at,
  }));

  return {
    schemaReady,
    accounts,
    activeAccount,
    nextQueuedAccount,
    settings,
    kpis,
    rotationEvents,
    alerts,
    analytics,
    deposits,
    depositsTotalCount: pagedCount || 0,
  };
}

export async function executeUpiCircleOperation(
  operation: string,
  payload: Record<string, any>,
  adminId: string
): Promise<{ success: boolean; data?: any; error?: string }> {
  const adminClient = createAdminClient();
  const { data, error } = await (adminClient.rpc as any)('admin_upi_circle_operation', {
    p_operation: operation,
    p_payload: payload,
    p_admin_id: adminId,
  });

  if (error) {
    return { success: false, error: error.message };
  }
  if (!data || data.success === false) {
    return { success: false, error: data?.error || 'UPI Circle operation failed.' };
  }
  return { success: true, data };
}

export async function previewUpiRecoveryAction(
  action: UpiRecoveryActionType,
  targetAccountId?: string | null
): Promise<UpiRecoveryPreview> {
  const adminClient = createAdminClient();
  const [accountsRes, depositsRes] = await Promise.all([
    (adminClient.from('upi_accounts') as any).select('*').order('queue_order', { ascending: true }),
    (adminClient.from('wallet_deposits') as any)
      .select('id, amount_paise, amount_inr, status, upi_account_id')
      .eq('status', 'approved'),
  ]);

  const accounts = (accountsRes.data || []).map(mapAccountRow) as UpiAccountRecord[];
  const approved = (depositsRes.data || []) as Array<{
    id: string;
    amount_paise: number;
    amount_inr: number;
    upi_account_id?: string | null;
  }>;

  if (action === 'reset_account_capacity' || action === 'reset_exhausted_account') {
    const acc = accounts.find((a) => a.id === targetAccountId);
    return {
      action,
      title: action === 'reset_exhausted_account' ? 'Reset Exhausted Account' : 'Reset Account Operational Capacity',
      description: 'Resets active cycle counter to 0 while preserving all historical deposits and lifetime stats.',
      affectedCount: acc ? 1 : 0,
      affectedRecords: acc
        ? [{ code: acc.accountCode, name: acc.displayName, currentCount: acc.verifiedTransactionsCount, limit: acc.maxSuccessfulTransactions, status: acc.status }]
        : [],
      expectedOutcome: acc
        ? `${acc.displayName} cycle count will become 0/${acc.maxSuccessfulTransactions} and status ${acc.isActive ? 'active' : 'queued'}.`
        : 'Select a target account.',
      warnings: acc ? [] : ['Target UPI account must be selected.'],
    };
  }

  if (action === 'reset_all_eligible_accounts') {
    const eligible = accounts.filter((a) => !a.isArchived && !['disabled', 'maintenance', 'draft'].includes(a.status));
    return {
      action,
      title: 'Reset All Eligible Accounts Capacity',
      description: 'Resets current cycle counters for all active/queued/completed/exhausted accounts without altering historical approved deposits.',
      affectedCount: eligible.length,
      affectedRecords: eligible.map((a) => ({ code: a.accountCode, name: a.displayName, cycleCount: a.verifiedTransactionsCount, status: a.status })),
      expectedOutcome: `${eligible.length} accounts will have fresh 0/${accounts[0]?.maxSuccessfulTransactions || 17} cycle capacity.`,
      warnings: ['Audit entry and rotation reset event will be recorded.'],
    };
  }

  if (action === 'rebuild_queue') {
    const nonArchived = accounts.filter((a) => !a.isArchived);
    return {
      action,
      title: 'Rebuild Rotation Queue Sequence',
      description: 'Re-numbers queue_order sequentially (1..N) by active flag, priority, and existing order.',
      affectedCount: nonArchived.length,
      affectedRecords: nonArchived.map((a, i) => ({ code: a.accountCode, name: a.displayName, oldOrder: a.queueOrder, newOrder: i + 1 })),
      expectedOutcome: `${nonArchived.length} accounts re-indexed cleanly.`,
      warnings: [],
    };
  }

  if (action === 'recalculate_counters' || action === 'reconcile_totals') {
    const diffs = accounts.map((a) => {
      const matched = approved.filter((d) => d.upi_account_id === a.id);
      const authCount = matched.length;
      const authPaise = matched.reduce((s, d) => s + Number(d.amount_paise || 0), 0);
      return {
        code: a.accountCode,
        name: a.displayName,
        storedLifetimeCount: a.totalVerifiedCount,
        authoritativeCount: authCount,
        storedLifetimeInr: a.totalApprovedAmountInr,
        authoritativeInr: authPaise / 100,
      };
    });
    return {
      action,
      title: 'Reconcile Counters & Collection Totals',
      description: 'Derives authoritative lifetime counts and INR totals directly from approved wallet_deposits records.',
      affectedCount: diffs.length,
      affectedRecords: diffs,
      expectedOutcome: 'All account lifetime counters and totals match authoritative deposit history.',
      warnings: [],
    };
  }

  if (action === 'verify_wallet_consistency') {
    const [walletsRes, txRes] = await Promise.all([
      (adminClient.from('player_wallets') as any).select('id, available_balance_paise, locked_balance_paise'),
      (adminClient.from('wallet_transactions') as any)
        .select('reference_id, amount_paise')
        .eq('transaction_type', 'DEPOSIT_APPROVED')
        .eq('status', 'completed'),
    ]);
    const negWallets = (walletsRes.data || []).filter(
      (w: any) => Number(w.available_balance_paise) < 0 || Number(w.locked_balance_paise) < 0
    );
    const txByDep = new Set((txRes.data || []).map((t: any) => String(t.reference_id)));
    const missingTx = approved.filter((d) => !txByDep.has(String(d.id)));
    return {
      action,
      title: 'Verify Wallet & Deposit Consistency',
      description: 'Read-only integrity check comparing approved deposits, DEPOSIT_APPROVED ledger entries, and wallet balances.',
      affectedCount: negWallets.length + missingTx.length,
      affectedRecords: [
        ...negWallets.map((w: any) => ({ issue: 'negative_wallet', walletId: w.id })),
        ...missingTx.map((d) => ({ issue: 'approved_deposit_missing_tx', depositId: d.id, amountInr: d.amount_inr })),
      ],
      expectedOutcome:
        negWallets.length + missingTx.length === 0
          ? `Verified ${approved.length} approved deposits: 0 negative wallets, 0 missing ledger transactions.`
          : `Found ${negWallets.length} negative wallets and ${missingTx.length} missing ledger entries.`,
      warnings: negWallets.length + missingTx.length > 0 ? ['Discrepancies found — inspect affected records.'] : [],
    };
  }

  // repair_states / recover_interrupted_rotation
  const exhaustedOrBroken = accounts.filter(
    (a) =>
      (a.verifiedTransactionsCount >= a.maxSuccessfulTransactions && ['active', 'queued'].includes(a.status)) ||
      (a.status === 'active' && !a.isActive)
  );
  return {
    action,
    title: 'Repair Account States & Recover Rotation',
    description: 'Marks over-limit accounts exhausted/completed, expires stale sessions, and ensures an eligible QR is active.',
    affectedCount: exhaustedOrBroken.length,
    affectedRecords: exhaustedOrBroken.map((a) => ({ code: a.accountCode, name: a.displayName, status: a.status, count: a.verifiedTransactionsCount, limit: a.maxSuccessfulTransactions })),
    expectedOutcome: 'Consistent lifecycle state across all accounts with 1 active eligible QR if available.',
    warnings: [],
  };
}
