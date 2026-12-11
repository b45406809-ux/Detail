import { useEffect, useState } from 'react';
import { ScrollView, Text, TouchableOpacity, View } from 'react-native';
import { router } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import { callFunction } from '../../services/functions';
import { TRANSPORT_LABELS } from '../../constants/services';
import { useAuth } from '../../context/AuthContext';
import type { TransportMode } from '../../types';

type Options = Partial<Record<'LAUNDRY' | 'CARPET', TransportMode[]>>;
const categories = { LAUNDRY: 'Laundry', CARPET: 'Carpet Cleaning' } as const;

export default function CleanerServices() {
  const [options, setOptions] = useState<Options>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const { refreshProfile } = useAuth();
  const load = () => callFunction<{}, { options: Options }>('getSpecialtyServices', {}).then(result => setOptions(result.options));
  useEffect(() => { void load().catch(cause => setError(cause.message)); }, []);
  async function save() {
    setSaving(true);
    setError('');
    try {
      await callFunction('saveSpecialtyServices', { options });
      await refreshProfile();
      router.back();
    } catch (cause) { setError((cause as Error).message); }
    finally { setSaving(false); }
  }
  return <SafeAreaView className="flex-1 bg-canvas">
    <ScrollView contentContainerClassName="gap-4 px-5 py-4">
      <TouchableOpacity onPress={() => router.back()}><Text className="text-ink">Back</Text></TouchableOpacity>
      <Text className="text-2xl font-display text-ink">Cleaning services</Text>
      {error ? <Text accessibilityRole="alert" className="text-danger">{error}</Text> : null}
      {options && (Object.keys(categories) as (keyof Options)[]).map(category => <View key={category} className="gap-2 rounded-2xl bg-surface p-4">
        <Text className="font-display text-ink">{categories[category]}</Text>
        {(Object.keys(TRANSPORT_LABELS) as TransportMode[]).map(mode => {
          const selected = options[category]?.includes(mode) ?? false;
          return <TouchableOpacity key={mode} accessibilityRole="checkbox" accessibilityState={{ checked: selected }}
            className={`p-3 rounded-xl ${selected ? 'bg-accent' : 'bg-surface-muted'}`}
            onPress={() => setOptions(current => {
              const values = current?.[category] ?? [];
              return { ...current, [category]: selected ? values.filter(value => value !== mode) : [...values, mode] };
            })}>
            <Text className={selected ? 'text-white' : 'text-ink'}>{TRANSPORT_LABELS[mode]}</Text>
          </TouchableOpacity>;
        })}
      </View>)}
      {options && <TouchableOpacity disabled={saving} onPress={save} className="rounded-xl bg-accent p-4">
        <Text className="text-white">{saving ? 'Saving…' : 'Save services'}</Text>
      </TouchableOpacity>}
      {!options && !error && <Text className="text-ink">Loading services…</Text>}
    </ScrollView>
  </SafeAreaView>;
}
