import React, { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, FlatList, RefreshControl, Text, TouchableOpacity, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ArrowLeft } from 'lucide-react-native';
import { router, useFocusEffect } from 'expo-router';
import { goBackSafely } from '@/utils/navigation';
import { LoadingList } from '../components/LoadingList';
import { LoadingError } from '../components/LoadingError';
import { callFunction } from '../services/functions';
import { harareRange, RangeKey } from '../utils/harareRange';
import { AVAILABILITY_LABEL, ORG_EMPTY_TEAM, ORG_FOOTER_NOTE, money } from '../constants/organization';

const RANGES: { key: RangeKey; label: string }[] = [
  { key: 'today', label: 'Today' },
  { key: 'week', label: 'This week' },
  { key: 'month', label: 'This month' },
  { key: 'lastMonth', label: 'Last month' },
];
const AVAILABILITY_COLOR: Record<string, string> = { AVAILABLE: '#10b981', BUSY: '#f59e0b', OFFLINE: '#9ca3af' };

type Member = {
  memberId: string; name: string; photoPath: string | null; sharing: boolean; availability: string | null;
  jobsCompleted: number | null; net: number | null; ratingAverage: number | null; ratingCount: number | null;
};
type Dashboard = {
  organization: { id: string; name: string };
  totals: { jobsCompleted: number; gross: number; commission: number; net: number; jobsActive: number; jobsCancelled: number; ratingAverage: number | null; ratingCount: number; members: number; membersSharing: number };
  members: Member[];
};

export default function OrgDashboardScreen() {
  const [rangeKey, setRangeKey] = useState<RangeKey>('month');
  const [data, setData] = useState<Dashboard | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async (key: RangeKey) => {
    const range = harareRange(key);
    setError('');
    try {
      const result = await callFunction<{ from: string; to: string }, Dashboard>('getOrganizationDashboard', { from: range.from, to: range.to });
      setData(result);
    } catch (e) {
      setError((e as Error).message || 'Could not load the dashboard.');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => { setLoading(true); void load(rangeKey); }, [rangeKey, load]);
  useFocusEffect(useCallback(() => { void load(rangeKey); }, [load, rangeKey]));

  const totals = data?.totals;
  const tiles = [
    { label: 'Jobs completed', value: String(totals?.jobsCompleted ?? 0) },
    { label: 'Customers paid', value: money(totals?.gross ?? 0) },
    { label: 'Detail commission', value: money(totals?.commission ?? 0) },
    { label: 'After commission', value: money(totals?.net ?? 0) },
  ];

  return <SafeAreaView className="flex-1 bg-canvas">
    <View className="flex-row items-center gap-3 px-5 pt-4 pb-4 bg-surface">
      <TouchableOpacity onPress={() => goBackSafely()} className="w-10 h-10 bg-ink/5 rounded-2xl items-center justify-center"><ArrowLeft size={18} color="#150256" /></TouchableOpacity>
      <View className="flex-1"><Text className="text-xl font-display font-black text-ink">Team dashboard</Text><Text className="font-sans text-xs text-ink/40">{data?.organization.name ?? ''}</Text></View>
    </View>
    {loading && !data ? <LoadingList /> : error && !data ? <LoadingError message={error} onRetry={() => { setLoading(true); void load(rangeKey); }} /> : <FlatList
      data={data?.members ?? []}
      keyExtractor={(item) => item.memberId}
      contentContainerClassName="p-5 pb-10 gap-3"
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => { setRefreshing(true); void load(rangeKey); }} />}
      ListHeaderComponent={<View className="gap-4 mb-3">
        <View className="flex-row gap-2">
          {RANGES.map(r => <TouchableOpacity key={r.key} onPress={() => setRangeKey(r.key)} className={`flex-1 rounded-2xl py-2 items-center ${rangeKey === r.key ? 'bg-accent' : 'bg-surface'}`}>
            <Text className={`text-xs font-display font-black ${rangeKey === r.key ? 'text-white' : 'text-ink/60'}`}>{r.label}</Text>
          </TouchableOpacity>)}
        </View>
        {loading ? <ActivityIndicator color="#3906D2" /> : null}
        <View className="flex-row flex-wrap gap-3">
          {tiles.map(t => <View key={t.label} className="bg-surface rounded-3xl p-4" style={{ width: '48%' }}>
            <Text className="font-sans text-xs text-ink/50">{t.label}</Text>
            <Text className="text-xl font-display font-black text-ink mt-1">{t.value}</Text>
          </View>)}
        </View>
        {totals ? <Text className="font-sans text-xs text-ink/60">{totals.jobsActive} active now · {totals.jobsCancelled} cancelled · ★ {totals.ratingAverage ?? '—'} ({totals.ratingCount})</Text> : null}
        <TouchableOpacity onPress={() => router.push('/org-live')} className="bg-surface rounded-2xl p-4"><Text className="font-display font-black text-ink">Live team map</Text></TouchableOpacity>
        <TouchableOpacity onPress={() => router.push('/org-statement')} className="bg-surface rounded-2xl p-4"><Text className="font-display font-black text-ink">Monthly statement</Text></TouchableOpacity>
        <Text className="text-xs font-display font-black text-ink/40 uppercase tracking-widest">Cleaners · {totals?.members ?? 0}</Text>
      </View>}
      ListEmptyComponent={<View className="bg-surface rounded-3xl p-5"><Text className="font-sans text-sm text-ink/50">{ORG_EMPTY_TEAM}</Text></View>}
      ListFooterComponent={<Text className="font-sans text-xs text-ink/40 mt-4">{ORG_FOOTER_NOTE}</Text>}
      renderItem={({ item }) => {
        const row = <View className="bg-surface rounded-2xl p-4 flex-row items-center gap-3">
          <View className="flex-1">
            <Text className="font-display font-black text-ink">{item.name}</Text>
            <Text className="font-sans text-xs text-ink/50">{item.sharing ? (AVAILABILITY_LABEL[item.availability ?? 'OFFLINE'] ?? 'Offline') : 'Waiting to agree to share'}</Text>
          </View>
          {item.sharing ? <View className="items-end">
            <Text className="font-display font-black text-ink">{money(item.net)}</Text>
            <Text className="font-sans text-xs text-ink/50">{item.jobsCompleted ?? 0} jobs</Text>
          </View> : null}
          {item.sharing ? <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: AVAILABILITY_COLOR[item.availability ?? 'OFFLINE'] }} /> : null}
        </View>;
        return item.sharing
          ? <TouchableOpacity onPress={() => router.push({ pathname: '/org-member/[memberId]', params: { memberId: item.memberId } })}>{row}</TouchableOpacity>
          : row;
      }}
    />}
  </SafeAreaView>;
}
