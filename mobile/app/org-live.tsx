import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, ScrollView, Text, TouchableOpacity, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ArrowLeft } from 'lucide-react-native';
import { useFocusEffect } from 'expo-router';
import { goBackSafely } from '@/utils/navigation';
import { LoadingError } from '../components/LoadingError';
import { callFunction } from '../services/functions';
import { Mapbox, IS_MAPBOX_AVAILABLE } from '../services/mapbox';
import { AVAILABILITY_LABEL, JOB_STATUS_LABEL } from '../constants/organization';

type LiveMember = {
  memberId: string; name: string; availability: string | null;
  position: { lat: number; lng: number; updatedAt: string } | null;
  currentJob: { jobId: string; status: string; serviceType: string; scheduledAt: string | null } | null;
};
const HARARE_CENTER: [number, number] = [31.0492, -17.8292];

export default function OrgLiveScreen() {
  const [members, setMembers] = useState<LiveMember[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const cameraRef = useRef<React.ElementRef<typeof Mapbox.Camera>>(null);

  const load = useCallback(async () => {
    try {
      const result = await callFunction<Record<string, never>, { members: LiveMember[] }>('getOrganizationLive', {});
      setMembers(result.members);
      setError('');
    } catch (e) {
      setError((e as Error).message || 'Could not load the team map.');
    } finally { setLoading(false); }
  }, []);

  // Refresh every 30 seconds while this screen is open.
  useFocusEffect(useCallback(() => {
    void load();
    const timer = setInterval(() => { void load(); }, 30000);
    return () => clearInterval(timer);
  }, [load]));

  useEffect(() => {
    const points = members.filter(m => m.position).map(m => [m.position!.lng, m.position!.lat] as [number, number]);
    const camera = cameraRef.current;
    if (!camera || points.length === 0) return;
    if (points.length === 1) { camera.setCamera({ centerCoordinate: points[0], zoomLevel: 14, animationDuration: 600 }); return; }
    const lngs = points.map(p => p[0]), lats = points.map(p => p[1]);
    camera.fitBounds([Math.max(...lngs), Math.max(...lats)], [Math.min(...lngs), Math.min(...lats)], [60, 40, 200, 40], 600);
  }, [members]);

  const online = members.filter(m => m.position);
  const center = HARARE_CENTER;

  return <SafeAreaView className="flex-1 bg-canvas">
    <View className="flex-row items-center gap-3 px-5 pt-4 pb-4 bg-surface">
      <TouchableOpacity onPress={() => goBackSafely()} className="w-10 h-10 bg-ink/5 rounded-2xl items-center justify-center"><ArrowLeft size={18} color="#150256" /></TouchableOpacity>
      <Text className="text-xl font-display font-black text-ink">Live team</Text>
    </View>
    {loading && members.length === 0 ? <ActivityIndicator className="mt-10" color="#3906D2" /> : error && members.length === 0 ? <LoadingError message={error} onRetry={() => { setLoading(true); void load(); }} /> : <>
      <View style={{ height: 300 }}>
        {IS_MAPBOX_AVAILABLE ? <Mapbox.MapView style={{ flex: 1 }} styleURL={Mapbox.StyleURL.Street} compassEnabled={false} scaleBarEnabled={false}>
          <Mapbox.Camera ref={cameraRef} defaultSettings={{ centerCoordinate: center, zoomLevel: 10 }} />
          {online.map(m => <Mapbox.PointAnnotation key={m.memberId} id={`member-${m.memberId}`} coordinate={[m.position!.lng, m.position!.lat]} title={m.name}>
            <View style={{ width: 18, height: 18, borderRadius: 9, backgroundColor: '#3906D2', borderWidth: 2, borderColor: '#fff' }} />
          </Mapbox.PointAnnotation>)}
        </Mapbox.MapView> : <View className="flex-1 items-center justify-center bg-surface"><Text className="font-sans text-sm text-ink/50">The map is unavailable on this device.</Text></View>}
      </View>
      <ScrollView contentContainerClassName="p-5 pb-10 gap-3">
        {online.length === 0 ? <View className="bg-surface rounded-3xl p-5"><Text className="font-sans text-sm text-ink/50">No cleaners are online right now</Text></View> : null}
        {members.map(m => <View key={m.memberId} className="bg-surface rounded-2xl p-4 gap-1">
          <Text className="font-display font-black text-ink">{m.name}</Text>
          <Text className="font-sans text-xs text-ink/50">{AVAILABILITY_LABEL[m.availability ?? 'OFFLINE'] ?? 'Offline'}</Text>
          <Text className="font-sans text-sm text-ink/70">{m.currentJob ? `${JOB_STATUS_LABEL[m.currentJob.status] ?? m.currentJob.status} · ${m.currentJob.serviceType || 'Cleaning'}` : 'No active job'}</Text>
        </View>)}
      </ScrollView>
    </>}
  </SafeAreaView>;
}
