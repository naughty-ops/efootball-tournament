'use server';

import { revalidatePath } from 'next/cache';
import { requireFinancialAdmin, requireSuperAdmin } from '@/lib/auth/server';
import { createAdminClient } from '@/lib/supabase/admin';
import {
  executeUpiCircleOperation,
  getUpiCircleDashboardBundle,
  previewUpiRecoveryAction,
  type UpiCircleDashboardBundle,
} from '@/services/upiCircleService';
import type {
  UpiAnalyticsTimeframe,
  UpiRecoveryActionType,
  UpiRecoveryPreview,
} from '@/types/upiCircle';

export interface UpiActionResult<T = any> {
  success: boolean;
  data?: T;
  error?: string;
}

export async function fetchUpiCircleBundleAction(options?: {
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
}): Promise<UpiActionResult<UpiCircleDashboardBundle>> {
  try {
    await requireFinancialAdmin();
    const bundle = await getUpiCircleDashboardBundle(options);
    return { success: true, data: bundle };
  } catch (err: any) {
    return { success: false, error: err.message || 'Failed to load UPI Circle data.' };
  }
}

export async function upiCircleOperationAction(
  operation: string,
  payload: Record<string, any> = {}
): Promise<UpiActionResult> {
  try {
    const superAdminOnlyOps = new Set(['delete_unused_account']);
    const { user: adminUser } = superAdminOnlyOps.has(operation)
      ? await requireSuperAdmin()
      : await requireFinancialAdmin();

    const res = await executeUpiCircleOperation(operation, payload, adminUser.id);
    if (!res.success) {
      return { success: false, error: res.error };
    }

    revalidatePath('/admin/upi-circle');
    revalidatePath('/admin/wallet');
    revalidatePath('/admin/finance');
    revalidatePath('/dashboard/wallet');

    return { success: true, data: res.data };
  } catch (err: any) {
    return { success: false, error: err.message || 'Operation failed.' };
  }
}

export async function uploadUpiAccountQrAction(
  formData: FormData
): Promise<UpiActionResult<{ publicUrl: string }>> {
  try {
    const { user: adminUser } = await requireFinancialAdmin();
    const file = formData.get('file') as File | null;
    const accountId = (formData.get('accountId') as string) || '';

    if (!file || file.size === 0) {
      return { success: false, error: 'Please select a QR image file.' };
    }

    const validTypes = ['image/jpeg', 'image/png', 'image/webp', 'image/svg+xml'];
    if (!validTypes.includes(file.type)) {
      return { success: false, error: 'Supported QR formats: PNG, JPG, WEBP, SVG.' };
    }

    if (file.size > 5 * 1024 * 1024) {
      return { success: false, error: 'QR image exceeds 5MB size limit.' };
    }

    const ext = file.name.split('.').pop()?.toLowerCase() || 'png';
    const fileName = `upi_circle_${accountId ? accountId.slice(0, 8) : 'new'}_${Date.now()}.${ext}`;
    const storagePath = `qr/${fileName}`;

    const adminClient = createAdminClient();
    const buffer = Buffer.from(await file.arrayBuffer());

    const { error: uploadErr } = await adminClient.storage
      .from('payment-assets')
      .upload(storagePath, buffer, {
        contentType: file.type,
        upsert: true,
      });

    if (uploadErr) {
      return { success: false, error: `QR upload failed: ${uploadErr.message}` };
    }

    const { data: pub } = adminClient.storage.from('payment-assets').getPublicUrl(storagePath);
    const publicUrl = pub.publicUrl;

    if (accountId) {
      await executeUpiCircleOperation(
        'update_account',
        { account_id: accountId, qr_code_url: publicUrl },
        adminUser.id
      );
      revalidatePath('/admin/upi-circle');
      revalidatePath('/admin/wallet');
      revalidatePath('/dashboard/wallet');
    }

    return { success: true, data: { publicUrl } };
  } catch (err: any) {
    return { success: false, error: err.message || 'QR upload failed.' };
  }
}

export async function previewUpiRecoveryActionAction(
  action: UpiRecoveryActionType,
  targetAccountId?: string | null
): Promise<UpiActionResult<UpiRecoveryPreview>> {
  try {
    await requireFinancialAdmin();
    const preview = await previewUpiRecoveryAction(action, targetAccountId);
    return { success: true, data: preview };
  } catch (err: any) {
    return { success: false, error: err.message || 'Failed to compute recovery preview.' };
  }
}
