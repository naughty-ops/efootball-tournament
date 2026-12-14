import 'server-only';
import { createAdminClient } from '@/lib/supabase/admin';
import { invalidateWalletCache, paiseToInr } from '@/services/walletService';
import {
  resolveRedemptionStatusPair,
  validateWalletAdjustmentInput,
  type RedemptionApprovalStatus,
  type RedemptionPaymentStatus,
} from '@/lib/wallet/adminWalletValidation';

export type { RedemptionApprovalStatus, RedemptionPaymentStatus };
export { resolveRedemptionStatusPair, validateWalletAdjustmentInput };

export interface AdminPlayerWalletRow {
  userId: string;
  displayName: string;
  email: string | null;
  efootballId: string | null;
  whatsappNumber: string | null;
  accountStatus: string;
  walletId: string | null;
  walletStatus: 'active' | 'frozen' | 'suspended';
  availableBalancePaise: number;
  availableBalanceInr: number;
  lockedBalancePaise: number;
  lockedBalanceInr: number;
  openRedemptionsCount: number;
  openRedemptionsPaise: number;
  totalDepositedPaise: number;
  totalSpentPaise: number;
  updatedAt: string | null;
  createdAt: string | null;
}

export interface AdminPlayerWalletsOverview {
  players: AdminPlayerWalletRow[];
  summary: {
    totalPlayers: number;
    walletsWithBalance: number;
    restrictedWallets: number;
    totalAvailablePaise: number;
    totalLockedPaise: number;
  };
}

export interface AdminPlayerWalletTx {
  id: string;
  transactionRef: string;
  transactionType: string;
  amountPaise: number;
  amountInr: number;
  balanceAfterPaise: number | null;
  status: string;
  referenceType: string;
  referenceId: string | null;
  description: string;
  idempotencyKey: string | null;
  createdBy: string | null;
  metadata: Record<string, any> | null;
  createdAt: string;
}

export interface AdminPlayerWalletAuditItem {
  id: string;
  adminId: string;
  action: string;
  reason: string | null;
  previousValues: Record<string, any> | null;
  newValues: Record<string, any> | null;
  details: Record<string, any> | null;
  createdAt: string;
}

export interface AdminPlayerWalletDetail {
  player: AdminPlayerWalletRow;
  transactions: AdminPlayerWalletTx[];
  auditLogs: AdminPlayerWalletAuditItem[];
}

export interface AdminRedemptionItem {
  id: string;
  payoutReference: string;
  playerId: string;
  playerName: string;
  playerEmail: string | null;
  efootballId: string | null;
  whatsappNumber: string | null;
  amountPaise: number;
  amountInr: number;
  paymentMethodType: string;
  upiId: string | null;
  bankDetails: string | null;
  approvalStatus: RedemptionApprovalStatus;
  paymentStatus: RedemptionPaymentStatus;
  payoutStatus: string;
  utrReference: string | null;
  failureReason: string | null;
  adminNotes: string | null;
  userNotes: string | null;
  ticketId: string | null;
  processedBy: string | null;
  approvedBy: string | null;
  approvedAt: string | null;
  rejectedBy: string | null;
  rejectedAt: string | null;
  paidAt: string | null;
  deadlineAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AdminRedemptionsSummary {
  totalCount: number;
  pendingCount: number;
  pendingAmountPaise: number;
  approvedCount: number;
  approvedAmountPaise: number;
  rejectedCount: number;
  rejectedAmountPaise: number;
  paidCount: number;
  paidAmountPaise: number;
}

export interface AdminRedemptionsDirectory {
  redemptions: AdminRedemptionItem[];
  summary: AdminRedemptionsSummary;
}

/**
 * Fetches paginated auth.users map (email + created_at) cleanly without truncating beyond page 1.
 */
async function fetchAuthUsersMap(): Promise<Map<string, { email: string | null; createdAt: string | null }>> {
  const adminClient = createAdminClient();
  const userMap = new Map<string, { email: string | null; createdAt: string | null }>();
  let page = 1;
  const perPage = 1000;

  while (page <= 10) {
    const { data, error } = await adminClient.auth.admin.listUsers({ page, perPage });
    if (error || !data?.users?.length) break;
    for (const u of data.users) {
      userMap.set(u.id, {
        email: u.email || null,
        createdAt: u.created_at || null,
      });
    }
    if (data.users.length < perPage) break;
    page += 1;
  }

  return userMap;
}

export async function getAdminPlayerWalletsDirectory(options?: {
  search?: string;
  statusFilter?: 'all' | 'active' | 'restricted' | 'with_balance';
}): Promise<AdminPlayerWalletsOverview> {
  const adminClient = createAdminClient();

  const [authUsersMap, profilesRes, walletsRes, openRedemptionsRes] = await Promise.all([
    fetchAuthUsersMap(),
    (adminClient.from('profiles') as any)
      .select('id, display_name, efootball_id, whatsapp_number, account_status, created_at')
      .order('created_at', { ascending: false }),
    (adminClient.from('player_wallets') as any)
      .select('id, user_id, available_balance_paise, locked_balance_paise, total_deposited_paise, total_spent_paise, status, updated_at, created_at'),
    (adminClient.from('payout_transactions') as any)
      .select('player_id, payout_reference, amount_paise, payout_status')
      .ilike('payout_reference', 'PO-RDM-%')
      .in('payout_status', ['PENDING', 'PENDING_APPROVAL', 'APPROVED', 'PROCESSING']),
  ]);

  const openRdmMap = new Map<string, { count: number; totalPaise: number }>();
  for (const r of openRedemptionsRes?.data || []) {
    const cur = openRdmMap.get(r.player_id) || { count: 0, totalPaise: 0 };
    cur.count += 1;
    cur.totalPaise += Number(r.amount_paise || 0);
    openRdmMap.set(r.player_id, cur);
  }

  const profilesMap = new Map<string, any>();
  for (const p of profilesRes.data || []) {
    profilesMap.set(p.id, p);
  }

  const walletsMap = new Map<string, any>();
  for (const w of walletsRes.data || []) {
    walletsMap.set(w.user_id, w);
  }

  const allUserIds = new Set<string>([
    ...authUsersMap.keys(),
    ...profilesMap.keys(),
    ...walletsMap.keys(),
  ]);

  const allPlayers: AdminPlayerWalletRow[] = [];
  for (const userId of allUserIds) {
    const authInfo = authUsersMap.get(userId);
    const profile = profilesMap.get(userId);
    const wallet = walletsMap.get(userId);

    const availableBalancePaise = Number(wallet?.available_balance_paise || 0);
    const lockedBalancePaise = Number(wallet?.locked_balance_paise || 0);
    const openRdm = openRdmMap.get(userId) || { count: 0, totalPaise: 0 };
    const walletStatus = (wallet?.status as 'active' | 'frozen' | 'suspended') || 'active';

    allPlayers.push({
      userId,
      displayName: profile?.display_name?.trim() || authInfo?.email?.split('@')[0] || 'Player',
      email: authInfo?.email || null,
      efootballId: profile?.efootball_id || null,
      whatsappNumber: profile?.whatsapp_number || null,
      accountStatus: profile?.account_status || 'active',
      walletId: wallet?.id || null,
      walletStatus,
      availableBalancePaise,
      availableBalanceInr: paiseToInr(availableBalancePaise),
      lockedBalancePaise,
      lockedBalanceInr: paiseToInr(lockedBalancePaise),
      openRedemptionsCount: openRdm.count,
      openRedemptionsPaise: openRdm.totalPaise,
      totalDepositedPaise: Number(wallet?.total_deposited_paise || 0),
      totalSpentPaise: Number(wallet?.total_spent_paise || 0),
      updatedAt: wallet?.updated_at || null,
      createdAt: profile?.created_at || authInfo?.createdAt || wallet?.created_at || null,
    });
  }

  allPlayers.sort((a, b) => {
    if (b.availableBalancePaise !== a.availableBalancePaise) {
      return b.availableBalancePaise - a.availableBalancePaise;
    }
    return a.displayName.localeCompare(b.displayName);
  });

  const summary = {
    totalPlayers: allPlayers.length,
    walletsWithBalance: allPlayers.filter((p) => p.availableBalancePaise > 0 || p.lockedBalancePaise > 0).length,
    restrictedWallets: allPlayers.filter((p) => p.walletStatus !== 'active').length,
    totalAvailablePaise: allPlayers.reduce((sum, p) => sum + p.availableBalancePaise, 0),
    totalLockedPaise: allPlayers.reduce((sum, p) => sum + p.lockedBalancePaise, 0),
  };

  let filtered = allPlayers;
  const statusFilter = options?.statusFilter || 'all';
  if (statusFilter === 'active') {
    filtered = filtered.filter((p) => p.walletStatus === 'active');
  } else if (statusFilter === 'restricted') {
    filtered = filtered.filter((p) => p.walletStatus !== 'active');
  } else if (statusFilter === 'with_balance') {
    filtered = filtered.filter((p) => p.availableBalancePaise > 0 || p.lockedBalancePaise > 0);
  }

  const q = (options?.search || '').trim().toLowerCase();
  if (q) {
    filtered = filtered.filter(
      (p) =>
        p.displayName.toLowerCase().includes(q) ||
        (p.email && p.email.toLowerCase().includes(q)) ||
        (p.efootballId && p.efootballId.toLowerCase().includes(q)) ||
        p.userId.toLowerCase().includes(q)
    );
  }

  return { players: filtered, summary };
}

export async function getAdminPlayerWalletDetail(userId: string): Promise<AdminPlayerWalletDetail | null> {
  const adminClient = createAdminClient();

  const [authUserRes, profileRes, walletRes, txRes, auditRes, openRdmRes] = await Promise.all([
    adminClient.auth.admin.getUserById(userId).catch(() => ({ data: { user: null } })),
    (adminClient.from('profiles') as any)
      .select('id, display_name, efootball_id, whatsapp_number, account_status, created_at')
      .eq('id', userId)
      .maybeSingle(),
    (adminClient.from('player_wallets') as any)
      .select('id, user_id, available_balance_paise, locked_balance_paise, total_deposited_paise, total_spent_paise, status, updated_at, created_at')
      .eq('user_id', userId)
      .maybeSingle(),
    (adminClient.from('wallet_transactions') as any)
      .select('*')
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
      .limit(100),
    (adminClient.from('admin_audit_logs') as any)
      .select('id, admin_id, action, reason, previous_values, new_values, details, created_at')
      .eq('target_user_id', userId)
      .eq('entity_type', 'player_wallets')
      .order('created_at', { ascending: false })
      .limit(40),
    (adminClient.from('payout_transactions') as any)
      .select('amount_paise')
      .eq('player_id', userId)
      .ilike('payout_reference', 'PO-RDM-%')
      .in('payout_status', ['PENDING', 'PENDING_APPROVAL', 'APPROVED', 'PROCESSING']),
  ]);

  const authUser = authUserRes?.data?.user || null;
  const profile = profileRes?.data || null;
  if (!authUser && !profile && !walletRes?.data) {
    return null;
  }

  const w = walletRes?.data || null;
  const availableBalancePaise = Number(w?.available_balance_paise || 0);
  const lockedBalancePaise = Number(w?.locked_balance_paise || 0);
  const openRedemptionsCount = (openRdmRes?.data || []).length;
  const openRedemptionsPaise = (openRdmRes?.data || []).reduce(
    (sum: number, r: any) => sum + Number(r.amount_paise || 0),
    0
  );

  const player: AdminPlayerWalletRow = {
    userId,
    displayName: profile?.display_name?.trim() || authUser?.email?.split('@')[0] || 'Player',
    email: authUser?.email || null,
    efootballId: profile?.efootball_id || null,
    whatsappNumber: profile?.whatsapp_number || null,
    accountStatus: profile?.account_status || 'active',
    walletId: w?.id || null,
    walletStatus: (w?.status as 'active' | 'frozen' | 'suspended') || 'active',
    availableBalancePaise,
    availableBalanceInr: paiseToInr(availableBalancePaise),
    lockedBalancePaise,
    lockedBalanceInr: paiseToInr(lockedBalancePaise),
    openRedemptionsCount,
    openRedemptionsPaise,
    totalDepositedPaise: Number(w?.total_deposited_paise || 0),
    totalSpentPaise: Number(w?.total_spent_paise || 0),
    updatedAt: w?.updated_at || null,
    createdAt: profile?.created_at || authUser?.created_at || null,
  };

  const transactions: AdminPlayerWalletTx[] = (txRes?.data || []).map((t: any) => ({
    id: t.id,
    transactionRef: t.transaction_ref,
    transactionType: t.transaction_type,
    amountPaise: Number(t.amount_paise || 0),
    amountInr: Number(t.amount_inr ?? paiseToInr(Number(t.amount_paise || 0))),
    balanceAfterPaise:
      t.balance_after_paise !== null && t.balance_after_paise !== undefined
        ? Number(t.balance_after_paise)
        : null,
    status: t.status,
    referenceType: t.reference_type,
    referenceId: t.reference_id || null,
    description: t.description,
    idempotencyKey: t.idempotency_key || null,
    createdBy: t.created_by || null,
    metadata: t.metadata || null,
    createdAt: t.created_at,
  }));

  const auditLogs: AdminPlayerWalletAuditItem[] = (auditRes?.data || []).map((a: any) => ({
    id: a.id,
    adminId: a.admin_id,
    action: a.action,
    reason: a.reason || null,
    previousValues: a.previous_values || null,
    newValues: a.new_values || null,
    details: a.details || null,
    createdAt: a.created_at,
  }));

  return { player, transactions, auditLogs };
}

export async function executeAdminWalletAdjustment(params: {
  targetUserId: string;
  direction: 'credit' | 'debit';
  amountInr: number | string;
  reason: string;
  idempotencyKey: string;
  adminUserId: string;
}) {
  const check = validateWalletAdjustmentInput(params);
  if (!check.valid) {
    return { success: false as const, error: check.error };
  }

  const adminClient = createAdminClient();
  const { data, error } = await (adminClient.rpc as any)('admin_adjust_player_wallet', {
    p_target_user_id: params.targetUserId.trim(),
    p_direction: params.direction,
    p_amount_paise: check.amountPaise,
    p_reason: check.reason,
    p_idempotency_key: check.idempotencyKey,
    p_admin_id: params.adminUserId,
  });

  if (error) {
    if (error.code === 'PGRST202' || /could not find the function/i.test(error.message || '')) {
      return {
        success: false as const,
        error: 'Database migration 20261214120000_admin_player_wallets_and_redemptions.sql has not been applied to Supabase yet (or schema cache needs reload).',
      };
    }
    return { success: false as const, error: error.message || 'Wallet adjustment failed.' };
  }
  if (!data?.success) {
    return { success: false as const, code: data?.code, error: data?.error || 'Wallet adjustment rejected.' };
  }

  invalidateWalletCache(params.targetUserId.trim());

  return {
    success: true as const,
    idempotent: Boolean(data.idempotent),
    transactionRef: data.transaction_ref as string,
    transactionType: data.transaction_type as string,
    amountPaise: Number(data.amount_paise || check.amountPaise),
    balanceBeforePaise: Number(data.balance_before_paise || 0),
    balanceAfterPaise: Number(data.balance_after_paise || 0),
    reason: (data.reason as string) || check.reason,
    adminId: (data.admin_id as string) || params.adminUserId,
    timestamp: (data.timestamp as string) || new Date().toISOString(),
  };
}

export async function getAdminRedemptionsDirectory(options?: {
  filter?: 'all' | 'pending' | 'approved' | 'rejected' | 'completed';
  search?: string;
}): Promise<AdminRedemptionsDirectory> {
  const adminClient = createAdminClient();

  const [authUsersMap, payoutsRes, profilesRes, paymentMethodsRes] = await Promise.all([
    fetchAuthUsersMap(),
    (adminClient.from('payout_transactions') as any)
      .select('*')
      .ilike('payout_reference', 'PO-RDM-%')
      .order('created_at', { ascending: false })
      .limit(500),
    (adminClient.from('profiles') as any)
      .select('id, display_name, efootball_id, whatsapp_number'),
    (adminClient.from('player_payment_methods') as any)
      .select('id, user_id, payment_method_type, upi_id, masked_account_number, bank_name, account_holder_name'),
  ]);

  const profilesMap = new Map<string, any>();
  for (const p of profilesRes.data || []) {
    profilesMap.set(p.id, p);
  }

  const pmById = new Map<string, any>();
  const pmByUser = new Map<string, any>();
  for (const pm of paymentMethodsRes.data || []) {
    pmById.set(pm.id, pm);
    if (!pmByUser.has(pm.user_id) || pm.payment_method_type === 'upi') {
      pmByUser.set(pm.user_id, pm);
    }
  }

  // Strictly wallet redemptions (PO-RDM-*) so legacy prize payouts (PAY-*) stay in Prize Payouts
  const rawRows: any[] = (payoutsRes.data || []).filter((r: any) =>
    String(r.payout_reference || '').startsWith('PO-RDM-')
  );

  const items: AdminRedemptionItem[] = rawRows.map((r) => {
    const authInfo = authUsersMap.get(r.player_id);
    const prof = profilesMap.get(r.player_id);
    const pm = (r.payment_method_id ? pmById.get(r.payment_method_id) : null) || pmByUser.get(r.player_id) || null;
    const { approvalStatus, paymentStatus } = resolveRedemptionStatusPair(r);

    const amountPaise = Number(r.amount_paise || 0);
    const bankInfo = pm?.masked_account_number
      ? `${pm.bank_name ? `${pm.bank_name} ` : ''}${pm.masked_account_number}`
      : null;

    return {
      id: r.id,
      payoutReference: r.payout_reference,
      playerId: r.player_id,
      playerName: prof?.display_name?.trim() || authInfo?.email?.split('@')[0] || 'Player',
      playerEmail: authInfo?.email || null,
      efootballId: prof?.efootball_id || null,
      whatsappNumber: prof?.whatsapp_number || null,
      amountPaise,
      amountInr: Number(r.amount_inr ?? paiseToInr(amountPaise)),
      paymentMethodType: r.payment_method_type || pm?.payment_method_type || 'upi',
      upiId: pm?.upi_id || null,
      bankDetails: bankInfo,
      approvalStatus,
      paymentStatus,
      payoutStatus: r.payout_status,
      utrReference: r.utr_reference || null,
      failureReason: r.failure_reason || null,
      adminNotes: r.admin_notes || null,
      userNotes: r.user_notes || null,
      ticketId: r.ticket_id || null,
      processedBy: r.processed_by || null,
      approvedBy: r.approved_by || null,
      approvedAt: r.approved_at || null,
      rejectedBy: r.rejected_by || null,
      rejectedAt: r.rejected_at || null,
      paidAt: r.paid_at || null,
      deadlineAt: r.deadline_at || null,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  });

  const pendingItems = items.filter((i) => i.approvalStatus === 'PENDING');
  const approvedAwaitingPay = items.filter(
    (i) => i.approvalStatus === 'APPROVED' && i.paymentStatus !== 'PAID'
  );
  const rejectedItems = items.filter((i) => i.approvalStatus === 'REJECTED');
  const paidItems = items.filter((i) => i.paymentStatus === 'PAID');

  const summary: AdminRedemptionsSummary = {
    totalCount: items.length,
    pendingCount: pendingItems.length,
    pendingAmountPaise: pendingItems.reduce((s, i) => s + i.amountPaise, 0),
    approvedCount: approvedAwaitingPay.length,
    approvedAmountPaise: approvedAwaitingPay.reduce((s, i) => s + i.amountPaise, 0),
    rejectedCount: rejectedItems.length,
    rejectedAmountPaise: rejectedItems.reduce((s, i) => s + i.amountPaise, 0),
    paidCount: paidItems.length,
    paidAmountPaise: paidItems.reduce((s, i) => s + i.amountPaise, 0),
  };

  let filtered = items;
  const filter = options?.filter || 'all';
  if (filter === 'pending') {
    filtered = pendingItems;
  } else if (filter === 'approved') {
    filtered = approvedAwaitingPay;
  } else if (filter === 'rejected') {
    filtered = rejectedItems;
  } else if (filter === 'completed') {
    filtered = paidItems;
  }

  const q = (options?.search || '').trim().toLowerCase();
  if (q) {
    filtered = filtered.filter(
      (i) =>
        i.payoutReference.toLowerCase().includes(q) ||
        i.playerName.toLowerCase().includes(q) ||
        (i.playerEmail && i.playerEmail.toLowerCase().includes(q)) ||
        (i.efootballId && i.efootballId.toLowerCase().includes(q)) ||
        (i.upiId && i.upiId.toLowerCase().includes(q)) ||
        (i.utrReference && i.utrReference.toLowerCase().includes(q))
    );
  }

  return { redemptions: filtered, summary };
}

export async function processAdminRedemptionAction(params: {
  payoutId: string;
  action: 'APPROVE' | 'REJECT' | 'MARK_PROCESSING' | 'MARK_PAID';
  utrReference?: string;
  rejectionReason?: string;
  adminNotes?: string;
  adminUserId: string;
}) {
  const adminClient = createAdminClient();

  if (params.action === 'REJECT') {
    const cleanReason = (params.rejectionReason || '').trim();
    if (cleanReason.length < 3) {
      return { success: false as const, error: 'A mandatory rejection reason (minimum 3 characters) is required.' };
    }
  }
  if (params.action === 'MARK_PAID') {
    const cleanUtr = (params.utrReference || '').trim();
    if (cleanUtr.length < 4) {
      return { success: false as const, error: 'A valid UTR / Payment Reference (minimum 4 characters) is required.' };
    }
  }

  const { data, error } = await (adminClient.rpc as any)('admin_process_redemption_action', {
    p_payout_id: params.payoutId,
    p_action: params.action,
    p_utr_reference: params.utrReference?.trim() || null,
    p_rejection_reason: params.rejectionReason?.trim() || null,
    p_admin_notes: params.adminNotes?.trim() || null,
    p_admin_id: params.adminUserId,
  });

  if (error) {
    if (error.code === 'PGRST202' || /could not find the function/i.test(error.message || '')) {
      return {
        success: false as const,
        error: 'Database migration 20261214120000_admin_player_wallets_and_redemptions.sql has not been applied to Supabase yet (or schema cache needs reload).',
      };
    }
    return { success: false as const, error: error.message || 'Failed to process redemption action.' };
  }
  if (!data?.success) {
    return { success: false as const, code: data?.code, error: data?.error || 'Redemption action rejected.' };
  }

  invalidateWalletCache();

  return {
    success: true as const,
    idempotent: Boolean(data.idempotent),
    payoutReference: data.payout_reference as string,
    action: params.action,
    timestamp: (data.timestamp as string) || new Date().toISOString(),
  };
}
