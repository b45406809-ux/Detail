import React, { useEffect, useState } from 'react';
import { ActivityIndicator, ScrollView, Share, Text, TouchableOpacity, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ArrowLeft, ChevronLeft, ChevronRight } from 'lucide-react-native';
import { appAlert } from '@/components/AppDialog';
import { goBackSafely } from '@/utils/navigation';
import { LoadingError } from '../components/LoadingError';
import { callFunction } from '../services/functions';
import { harareMonth, formatHarare } from '../utils/harareRange';
import { money } from '../constants/organization';

type Row = { completedAt: string; cleanerName: string; serviceType: string; price: number; commission: number; net: number };
type Statement = {
  organization: { name: string };
  rows: Row[];
  totals: { jobs: number; gross: number; commission: number; net: number };
};
type MemberOption = { memberId: string; name: string };

const now = new Date();
const CURRENT = { year: now.getUTCFullYear(), month: now.getUTCMonth() };

export default function OrgStatementScreen() {
  const [year, setYear] = useState(CURRENT.year);
  const [month, setMonth] = useState(CURRENT.month);
  const [memberId, setMemberId] = useState<string | null>(null);
  const [members, setMembers] = useState<MemberOption[]>([]);
  const [statement, setStatement] = useState<Statement | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const range = harareMonth(year, month);
  const isCurrentMonth = year === CURRENT.year && month === CURRENT.month;

  useEffect(() => {
    // Cleaner filter list comes from the dashboard, for the same month.
    callFunction<{ from: string; to: string }, { members: { memberId: string; name: string; sharing: boolean }[] }>(
      'getOrganizationDashboard', { from: range.from, to: range.to })
      .then(result => setMembers(result.members.filter(m => m.sharing).map(m => ({ memberId: m.memberId, name: m.name }))))
      .catch(() => setMembers([]));
  }, [range.from, range.to]);

  useEffect(() => {
    setLoading(true); setError('');
    callFunction<{ memberId: string | null; from: string; to: string }, Statement>('getOrganizationStatement', { memberId, from: range.from, to: range.to })
      .then(setStatement)
      .catch((e: Error) => setError(e.message || 'Could not load the statement.'))
      .finally(() => setLoading(false));
  }, [memberId, range.from, range.to]);

  const goMonth = (delta: number) => {
    const next = new Date(Date.UTC(year, month + delta, 1));
    if (next.getTime() > Date.UTC(CURRENT.year, CURRENT.month, 1)) return;
    setYear(next.getUTCFullYear()); setMonth(next.getUTCMonth());
  };

  const shareStatement = () => {
    if (!statement) return;
    const lines = statement.rows.map(r => `${formatHarare(r.completedAt).split(',')[0]} · ${r.cleanerName} · ${r.serviceType} · ${money(r.price)} · commission ${money(r.commission)} · net ${money(r.net)}`);
    const header = `${statement.organization.name}: statement for ${range.label}`;
    const totals = `Total: ${statement.totals.jobs} jobs · ${money(statement.totals.gross)} · commission ${money(statement.totals.commission)} · net ${money(statement.totals.net)}`;
    Share.share({ message: [header, ...lines, totals].join('\n') }).catch(() => appAlert('Could not share', 'Please try again.'));
  };

  return <SafeAreaView className="flex-1 bg-canvas">
    <View className="flex-row items-center gap-3 px-5 pt-4 pb-4 bg-surface">
      <TouchableOpacity onPress={() => goBackSafely()} className="w-10 h-10 bg-ink/5 rounded-2xl items-center justify-center"><ArrowLeft size={18} color="#150256" /></TouchableOpacity>
      <Text className="text-xl font-display font-black text-ink">Monthly statement</Text>
    </View>
    <ScrollView contentContainerClassName="p-5 pb-10 gap-4">
      <View className="flex-row items-center justify-between bg-surface rounded-2xl p-3">
        <TouchableOpacity onPress={() => goMonth(-1)} className="p-2"><ChevronLeft size={20} color="#150256" /></TouchableOpacity>
        <Text className="font-display font-black text-ink">{range.label}</Text>
        <TouchableOpacity disabled={isCurrentMonth} onPress={() => goMonth(1)} className="p-2" style={{ opacity: isCurrentMonth ? 0.3 : 1 }}><ChevronRight size={20} color="#150256" /></TouchableOpacity>
      </View>
      <View className="flex-row flex-wrap gap-2">
        {[{ id: null, name: 'Whole team' }, ...members.map(m => ({ id: m.memberId, name: m.name }))].map(option => <TouchableOpacity key={option.id ?? 'all'} onPress={() => setMemberId(option.id)} className={`rounded-2xl px-3 py-2 ${memberId === option.id ? 'bg-accent' : 'bg-surface'}`}>
          <Text className={`text-xs font-display font-black ${memberId === option.id ? 'text-white' : 'text-ink/60'}`}>{option.name}</Text>
        </TouchableOpacity>)}
      </View>
      {loading ? <ActivityIndicator color="#3906D2" /> : error ? <LoadingError message={error} onRetry={() => setMemberId(memberId)} /> : statement ? <>
        <View className="bg-surface rounded-3xl p-4 gap-1">
          <Text className="font-display font-black text-ink">{statement.totals.jobs} jobs</Text>
          <Text className="font-sans text-sm text-ink/70">Customers paid {money(statement.totals.gross)} · Commission {money(statement.totals.commission)} · After commission {money(statement.totals.net)}</Text>
        </View>
        {statement.rows.length === 0 ? <View className="bg-surface rounded-3xl p-5"><Text className="font-sans text-sm text-ink/50">No completed jobs in this month.</Text></View> : null}
        {statement.rows.map((r, i) => <View key={`${r.completedAt}-${i}`} className="bg-surface rounded-2xl p-4 gap-1">
          <Text className="font-display font-black text-ink">{r.cleanerName} · {r.serviceType || 'Cleaning'}</Text>
          <Text className="font-sans text-xs text-ink/50">{formatHarare(r.completedAt)}</Text>
          <Text className="font-sans text-sm text-ink/70">{money(r.price)} · commission {money(r.commission)} · net {money(r.net)}</Text>
        </View>)}
        <TouchableOpacity disabled={statement.rows.length === 0} onPress={shareStatement} className="bg-accent rounded-2xl p-4 items-center" style={{ opacity: statement.rows.length === 0 ? 0.4 : 1 }}>
          <Text className="text-white font-display font-black">Share statement</Text>
        </TouchableOpacity>
      </> : null}
    </ScrollView>
  </SafeAreaView>;
}
