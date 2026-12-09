'use client';

import React, { useState, useTransition } from 'react';
import {
  ShieldAlert,
  Search,
  Users,
  Ban,
  Lock,
  CheckCircle2,
  SlidersHorizontal,
  Loader2,
  RefreshCw,
} from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import type { AdminUserControlRow, PlayerFinancialProfileDetail } from '@/types/adminControls';
import {
  getAdminUsersDirectoryAction,
  getPlayerControlProfileAction,
} from '@/app/actions/adminUserControlActions';
import PlayerControlDrawer from './PlayerControlDrawer';

interface AdminUserControlCenterProps {
  initialUsers: AdminUserControlRow[];
  canManageWallet: boolean;
}

export default function AdminUserControlCenter({
  initialUsers,
  canManageWallet,
}: AdminUserControlCenterProps) {
  const [users, setUsers] = useState<AdminUserControlRow[]>(initialUsers);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'restricted' | 'frozen'>('all');
  const [selectedDetail, setSelectedDetail] = useState<PlayerFinancialProfileDetail | null>(null);
  const [isPending, startTransition] = useTransition();
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const reloadDirectory = () => {
    startTransition(async () => {
      const res = await getAdminUsersDirectoryAction();
      if (res.success && res.data) {
        setUsers(res.data);
      }
      if (selectedDetail) {
        const prof = await getPlayerControlProfileAction(selectedDetail.user.userId);
        if (prof.success && prof.data) setSelectedDetail(prof.data);
      }
    });
  };

  const openPlayerDrawer = (userId: string) => {
    setErrorMsg(null);
    startTransition(async () => {
      const res = await getPlayerControlProfileAction(userId);
      if (!res.success || !res.data) {
        setErrorMsg(res.error || 'Could not load player profile.');
        return;
      }
      setSelectedDetail(res.data);
    });
  };

  const filtered = users.filter((u) => {
    const isRestricted =
      u.accountStatus !== 'active' ||
      u.loginDisabled ||
      u.tournamentAccessDisabled ||
      u.oneVsOneDisabled ||
      u.depositsDisabled ||
      u.withdrawalsDisabled ||
      u.chatDisabled;

    if (statusFilter === 'active' && (isRestricted || u.walletStatus !== 'active')) return false;
    if (statusFilter === 'restricted' && !isRestricted) return false;
    if (statusFilter === 'frozen' && u.walletStatus === 'active') return false;

    if (search.trim()) {
      const q = search.toLowerCase().trim();
      return (
        u.displayName.toLowerCase().includes(q) ||
        (u.email || '').toLowerCase().includes(q) ||
        (u.efootballId || '').toLowerCase().includes(q) ||
        u.userId.toLowerCase().includes(q)
      );
    }
    return true;
  });

  const restrictedCount = users.filter(
    (u) =>
      u.accountStatus !== 'active' ||
      u.loginDisabled ||
      u.tournamentAccessDisabled ||
      u.oneVsOneDisabled ||
      u.chatDisabled
  ).length;
  const frozenWalletsCount = users.filter((u) => u.walletStatus !== 'active').length;

  return (
    <div className="space-y-6 text-white">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <Badge className="bg-[#0A0A7A] text-[#FFFF00] border border-white/20 gap-1.5 py-1 px-3 rounded-full text-xs font-black uppercase tracking-wider mb-2">
            <ShieldAlert className="h-3.5 w-3.5 text-[#FFFF00]" />
            <span>Player &amp; Wallet Compliance</span>
          </Badge>
          <h1 className="text-2xl sm:text-3xl font-black font-display uppercase tracking-wider text-white">
            User Account &amp; Wallet Control Center
          </h1>
          <p className="text-xs sm:text-sm text-white/70 mt-1">
            Manage granular access restrictions, expiration schedules, freeze controls, and player financial profiles.
          </p>
        </div>

        <Button
          onClick={reloadDirectory}
          disabled={isPending}
          className="bg-[#1818D4] hover:bg-[#1E1EE8] border border-white/20 text-white font-black text-xs uppercase rounded-xl h-10 px-4 cursor-pointer self-start sm:self-auto"
        >
          {isPending ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : <RefreshCw className="h-4 w-4 mr-2" />}
          Refresh Directory
        </Button>
      </div>

      {/* KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
        <Card className="bg-[#1818D4] border border-white/20 rounded-2xl text-white">
          <CardHeader className="pb-1 pt-4 px-4">
            <CardTitle className="text-[11px] font-black uppercase text-white/70 flex items-center gap-1.5">
              <Users className="h-3.5 w-3.5 text-[#FFFF00]" /> Total Accounts
            </CardTitle>
          </CardHeader>
          <CardContent className="px-4 pb-4">
            <div className="text-2xl font-black text-white font-display">{users.length}</div>
          </CardContent>
        </Card>
        <Card className="bg-[#1818D4] border border-white/20 rounded-2xl text-white">
          <CardHeader className="pb-1 pt-4 px-4">
            <CardTitle className="text-[11px] font-black uppercase text-white/70 flex items-center gap-1.5">
              <Ban className="h-3.5 w-3.5 text-[#FF2885]" /> Restricted Accounts
            </CardTitle>
          </CardHeader>
          <CardContent className="px-4 pb-4">
            <div className="text-2xl font-black text-[#FF2885] font-display">{restrictedCount}</div>
          </CardContent>
        </Card>
        <Card className="bg-[#1818D4] border border-white/20 rounded-2xl text-white">
          <CardHeader className="pb-1 pt-4 px-4">
            <CardTitle className="text-[11px] font-black uppercase text-white/70 flex items-center gap-1.5">
              <Lock className="h-3.5 w-3.5 text-amber-300" /> Frozen / Suspended Wallets
            </CardTitle>
          </CardHeader>
          <CardContent className="px-4 pb-4">
            <div className="text-2xl font-black text-amber-300 font-display">{frozenWalletsCount}</div>
          </CardContent>
        </Card>
        <Card className="bg-[#1818D4] border border-white/20 rounded-2xl text-white">
          <CardHeader className="pb-1 pt-4 px-4">
            <CardTitle className="text-[11px] font-black uppercase text-white/70 flex items-center gap-1.5">
              <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" /> Access Scope
            </CardTitle>
          </CardHeader>
          <CardContent className="px-4 pb-4">
            <div className="text-sm font-black text-[#FFFF00] uppercase">
              {canManageWallet ? 'Financial + Account' : 'Account Ops Only'}
            </div>
          </CardContent>
        </Card>
      </div>

      {errorMsg && (
        <div className="rounded-xl bg-pink-500/15 border border-pink-400/40 p-3 text-xs font-bold text-pink-200">
          {errorMsg}
        </div>
      )}

      {/* Search & Filter */}
      <Card className="bg-[#0A0A7A] border border-white/20 rounded-2xl text-white overflow-hidden">
        <CardHeader className="p-4 border-b border-white/10 space-y-3">
          <div className="flex flex-col sm:flex-row gap-3 justify-between">
            <div className="relative flex-1 max-w-md">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-white/45" />
              <Input
                placeholder="Search player name, email, eFootball ID, or UUID..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                className="pl-9 h-9 bg-black/30 border-white/15 text-white text-xs rounded-xl"
              />
            </div>
            <div className="flex flex-wrap gap-1.5">
              {[
                { id: 'all', label: 'All Players' },
                { id: 'active', label: 'Clean Active' },
                { id: 'restricted', label: 'Restricted' },
                ...(canManageWallet ? [{ id: 'frozen', label: 'Wallet Frozen' }] : []),
              ].map((f) => (
                <button
                  key={f.id}
                  type="button"
                  onClick={() => setStatusFilter(f.id as any)}
                  className={`px-3 py-1.5 rounded-xl text-xs font-black uppercase border cursor-pointer transition ${
                    statusFilter === f.id
                      ? 'bg-[#FFFF00] text-[#08088F] border-[#FFFF00]'
                      : 'bg-black/25 text-white/75 border-white/15 hover:text-white'
                  }`}
                >
                  {f.label}
                </button>
              ))}
            </div>
          </div>
        </CardHeader>

        <CardContent className="p-0">
          {/* Desktop Table */}
          <div className="hidden md:block overflow-x-auto">
            <table className="w-full text-xs text-left">
              <thead className="bg-black/30 text-[10px] font-black uppercase text-white/60 border-b border-white/10">
                <tr>
                  <th className="py-3 px-4">Player</th>
                  <th className="py-3 px-4">Status</th>
                  <th className="py-3 px-4">Feature Locks</th>
                  {canManageWallet && <th className="py-3 px-4 text-right">Available</th>}
                  {canManageWallet && <th className="py-3 px-4 text-right">Reserved</th>}
                  <th className="py-3 px-4 text-right">Controls</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/10">
                {filtered.map((u) => {
                  const locks = [
                    u.loginDisabled && 'Login',
                    u.tournamentAccessDisabled && 'Tournaments',
                    u.oneVsOneDisabled && '1v1',
                    u.depositsDisabled && 'Deposits',
                    u.withdrawalsDisabled && 'Withdrawals',
                    u.chatDisabled && 'Chat',
                  ].filter(Boolean) as string[];

                  return (
                    <tr key={u.userId} className="hover:bg-white/5 transition">
                      <td className="py-3 px-4">
                        <div className="font-bold text-white">{u.displayName}</div>
                        <div className="text-[11px] text-white/55">{u.email || u.efootballId || u.userId}</div>
                      </td>
                      <td className="py-3 px-4">
                        <div className="flex flex-col gap-1 items-start">
                          <Badge
                            className={`text-[10px] font-black uppercase ${
                              u.accountStatus === 'active'
                                ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/30'
                                : 'bg-pink-500/20 text-pink-300 border-pink-500/30'
                            }`}
                          >
                            {u.accountStatus}
                          </Badge>
                          {canManageWallet && u.walletStatus !== 'active' && (
                            <Badge className="bg-amber-500/20 text-amber-300 border-amber-500/30 text-[10px] font-black uppercase">
                              wallet: {u.walletStatus}
                            </Badge>
                          )}
                        </div>
                      </td>
                      <td className="py-3 px-4">
                        {locks.length === 0 ? (
                          <span className="text-white/45">Unrestricted</span>
                        ) : (
                          <div className="flex flex-wrap gap-1">
                            {locks.map((lk) => (
                              <Badge key={lk} className="bg-pink-500/15 text-pink-200 border-pink-500/30 text-[10px]">
                                {lk}
                              </Badge>
                            ))}
                          </div>
                        )}
                      </td>
                      {canManageWallet && (
                        <td className="py-3 px-4 text-right font-black text-[#FFFF00] font-display">
                          ₹{(u.availableBalancePaise / 100).toLocaleString('en-IN')}
                        </td>
                      )}
                      {canManageWallet && (
                        <td className="py-3 px-4 text-right font-bold text-amber-300">
                          ₹{(u.lockedBalancePaise / 100).toLocaleString('en-IN')}
                        </td>
                      )}
                      <td className="py-3 px-4 text-right">
                        <Button
                          size="sm"
                          onClick={() => openPlayerDrawer(u.userId)}
                          className="bg-[#1818D4] hover:bg-[#FFFF00] hover:text-[#08088F] text-white border border-white/20 font-black text-[11px] uppercase rounded-lg h-8 px-3 cursor-pointer"
                        >
                          <SlidersHorizontal className="h-3.5 w-3.5 mr-1.5" />
                          Manage
                        </Button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {/* Mobile Card List */}
          <div className="md:hidden divide-y divide-white/10">
            {filtered.map((u) => (
              <div key={u.userId} className="p-4 space-y-2.5">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-sm font-black text-white truncate">{u.displayName}</div>
                    <div className="text-[11px] text-white/60 truncate">{u.email || u.efootballId || u.userId}</div>
                  </div>
                  <Badge
                    className={`text-[10px] font-black uppercase shrink-0 ${
                      u.accountStatus === 'active'
                        ? 'bg-emerald-500/20 text-emerald-300'
                        : 'bg-pink-500/20 text-pink-300'
                    }`}
                  >
                    {u.accountStatus}
                  </Badge>
                </div>
                {canManageWallet && (
                  <div className="flex items-center justify-between text-xs bg-black/25 rounded-xl p-2.5">
                    <span>
                      Avail: <strong className="text-[#FFFF00]">₹{(u.availableBalancePaise / 100).toFixed(0)}</strong>
                    </span>
                    <span>
                      Locked: <strong className="text-amber-300">₹{(u.lockedBalancePaise / 100).toFixed(0)}</strong>
                    </span>
                    <span>Wallet: {u.walletStatus}</span>
                  </div>
                )}
                <Button
                  onClick={() => openPlayerDrawer(u.userId)}
                  className="w-full bg-[#1818D4] text-white border border-white/20 font-black text-xs uppercase rounded-xl h-9 cursor-pointer"
                >
                  Open Profile &amp; Controls
                </Button>
              </div>
            ))}
          </div>

          {filtered.length === 0 && (
            <div className="p-8 text-center text-xs text-white/55">No matching players found.</div>
          )}
        </CardContent>
      </Card>

      {selectedDetail && (
        <PlayerControlDrawer
          detail={selectedDetail}
          canManageWallet={canManageWallet}
          onClose={() => setSelectedDetail(null)}
          onRefresh={reloadDirectory}
        />
      )}
    </div>
  );
}
