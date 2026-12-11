import React, { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, FlatList, Text, TouchableOpacity, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ArrowLeft } from 'lucide-react-native';
import { useLocalSearchParams } from 'expo-router';
import { goBackSafely } from '@/utils/navigation';
import { LoadingError } from '../../components/LoadingError';
import { callFunction } from '../../services/functions';
import { formatHarare } from '../../utils/harareRange';
import { AVAILABILITY_LABEL, JOB_STATUS_LABEL, money } from '../../constants/organization';

type Group = 'ACTIVE' | 'COMPLETED' | 'CANCELLED';
const GROUPS: { key: Group; label: string }[] = [
  { key: 'ACTIVE', label: 'Active' },
  { key: 'COMPLETED', label: 'Completed' },
  { key: 'CANCELLED', label: 'Cancelled' },
];
type Job = {
  jobId: string; status: string; serviceType: string; scheduledAt: string | null; completedAt: string | null;
  price: number | null; commission: number | null; net: number | null; moneyFinal: boolean; rating: number | null;
};
type MemberJobs = {
  member: { memberId: string; name: string; joinedAt: string; availability: string | null; ratingAverage: number | null; ratingCount: number; jobsCompletedAllTime: number };
  jobs: Job[]; nextBefore: string | null;
};

export default function OrgMemberScreen() {
  const { memberId } = useLocalSearchParams<{ memberId: string }>();
  const [group, setGroup] = useState<Group>('COMPLETED');
  const [member, setMember] = useState<MemberJobs['member'] | null>(null);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [nextBefore, setNextBefore] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const load = useCallback(async (nextGroup: Group, before: string | null) => {
    setError('');
    try {
      const result = await callFunction<{ memberId: string; group: Group; before?: string }, MemberJobs>(
        'getOrganizationMemberJobs', { memberId: String(memberId), group: nextGroup, ...(before ? { before } : {}) });
      setMember(result.member);
      setJobs(prev => before ? [...prev, ...result.jobs] : result.jobs);
      setNextBefore(result.nextBefore);
    } catch (e) {
      setError((e as Error).message || 'Could not load this cleaner.');
    } finally { setLoading(false); }
  }, [memberId]);

  useEffect(() => { setLoading(true); setJobs([]); void load(group, null); }, [group, load]);

  const header = <View className="gap-4 mb-3">
    {member ? <View className="bg-surface rounded-3xl p-5 gap-1">
      <Text className="text-xl font-display font-black text-ink">{member.name}</Text>
      <Text className="font-sans text-sm text-ink/60">{AVAILABILITY_LABEL[member.availability ?? 'OFFLINE'] ?? 'Offline'} · ★ {member.ratingAverage ?? '—'} ({member.ratingCount})</Text>
      <Text className="font-sans text-xs text-ink/50">{member.jobsCompletedAllTime} jobs since {formatHarare(member.joinedAt).split(',')[0]}</Text>
    </View> : null}
    <View className="flex-row gap-2">
      {GROUPS.map(g => <TouchableOpacity key={g.key} onPress={() => setGroup(g.key)} className={`flex-1 rounded-2xl py-2 items-center ${group === g.key ? 'bg-accent' : 'bg-surface'}`}>
        <Text className={`text-xs font-display font-black ${group === g.key ? 'text-white' : 'text-ink/60'}`}>{g.label}</Text>
      </TouchableOpacity>)}
    </View>
  </View>;

  return <SafeAreaView className="flex-1 bg-canvas">
    <View className="flex-row items-center gap-3 px-5 pt-4 pb-4 bg-surface">
      <TouchableOpacity onPress={() => goBackSafely()} className="w-10 h-10 bg-ink/5 rounded-2xl items-center justify-center"><ArrowLeft size={18} color="#150256" /></TouchableOpacity>
      <Text className="text-xl font-display font-black text-ink">Cleaner</Text>
    </View>
    {loading && !member ? <ActivityIndicator className="mt-10" color="#3906D2" /> : error && !member ? <LoadingError message={error} onRetry={() => { setLoading(true); void load(group, null); }} /> : <FlatList
      data={jobs}
      keyExtractor={(item) => item.jobId}
      contentContainerClassName="p-5 pb-10 gap-3"
      ListHeaderComponent={header}
      ListEmptyComponent={<View className="bg-surface rounded-3xl p-5"><Text className="font-sans text-sm text-ink/50">{loading ? 'Loading…' : 'No jobs in this group.'}</Text></View>}
      ListFooterComponent={nextBefore ? <TouchableOpacity disabled={loading} onPress={() => { setLoading(true); void load(group, nextBefore); }} className="bg-surface rounded-2xl p-4 items-center mt-2"><Text className="font-display font-black text-ink">Load more</Text></TouchableOpacity> : null}
      renderItem={({ item }) => <View className="bg-surface rounded-2xl p-4 gap-1">
        <View className="flex-row justify-between"><Text className="font-display font-black text-ink flex-1">{item.serviceType || 'Cleaning'}</Text><Text className="font-sans text-xs text-ink/50">{JOB_STATUS_LABEL[item.status] ?? item.status}</Text></View>
        <Text className="font-sans text-xs text-ink/50">{formatHarare(item.completedAt ?? item.scheduledAt)}</Text>
        <View className="flex-row justify-between mt-1">
          <Text className="font-sans text-sm text-ink/70">Price {money(item.price)}</Text>
          {item.status === 'COMPLETED' ? (item.moneyFinal
            ? <Text className="font-sans text-sm text-ink/70">Commission {money(item.commission)} · After {money(item.net)}</Text>
            : <Text className="font-sans text-xs text-ink/50">Waiting for customer to confirm</Text>) : null}
        </View>
        {item.rating ? <Text className="font-sans text-xs text-ink/60">★ {item.rating}</Text> : null}
      </View>}
    />}
  </SafeAreaView>;
}
