import React, { useMemo } from 'react';
import { ScrollView, Text, TouchableOpacity, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { router, useLocalSearchParams } from 'expo-router';
import houseGuide from '../assets/cleaner-sops/house-v1.0.json';
import carGuide from '../assets/cleaner-sops/car-v1.0.json';
import { useAuth } from '../context/AuthContext';

export default function CleanerResourcesScreen() {
  const { profile } = useAuth();
  const params = useLocalSearchParams<{ service?: string }>();
  const guides = useMemo(() => params.service === 'HOUSE' ? [houseGuide] : params.service === 'CAR' ? [carGuide] : [houseGuide, carGuide], [params.service]);
  if (!profile?.uid || (profile.role !== 'CLEANER' && !profile.serviceCategories?.length && !['HOUSE', 'CAR'].includes(String(params.service ?? '')))) return <SafeAreaView className="flex-1 bg-surface p-6"><Text className="font-display text-xl font-black text-ink">Cleaner resources</Text><Text className="mt-3 font-sans text-ink/70">Sign in and choose a cleaner service to access these operating guides.</Text><TouchableOpacity onPress={() => router.back()} className="mt-5 rounded-xl bg-accent p-4"><Text className="text-center font-sans-bold text-white">Back</Text></TouchableOpacity></SafeAreaView>;
  return <SafeAreaView className="flex-1 bg-surface"><ScrollView contentContainerStyle={{ padding: 20, paddingBottom: 48 }}>
    <TouchableOpacity accessibilityRole="button" onPress={() => router.back()}><Text className="font-sans-bold text-accent">← Back</Text></TouchableOpacity>
    <Text className="mt-4 font-display text-2xl font-black text-ink">Cleaner Resources</Text>
    <Text className="mt-1 font-sans text-sm text-ink/60">Full original operating guides · v1.0</Text>
    {guides.map(guide => <View key={guide.title} className="mt-5 rounded-2xl border border-ink/10 bg-white p-4">
      <Text className="font-display text-xl font-black text-ink">{guide.title}</Text>
      {guide.sections.map((section, index) => <Text key={`${index}-${section}`} className="mt-3 font-sans text-sm leading-6 text-ink/80">{section}</Text>)}
    </View>)}
  </ScrollView></SafeAreaView>;
}
