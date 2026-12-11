import React, { useState } from 'react';
import { ActivityIndicator, ScrollView, Text, TouchableOpacity, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ArrowLeft } from 'lucide-react-native';
import { useLocalSearchParams } from 'expo-router';
import { appAlert } from '@/components/AppDialog';
import { goBackSafely } from '@/utils/navigation';
import { callFunction } from '../services/functions';
import { ORG_SHARING_CONSENT_VERSION } from '../constants/organization';

export default function OrganizationConsentScreen() {
  const params = useLocalSearchParams<{ code?: string }>();
  const code = typeof params.code === 'string' ? params.code.trim() : '';
  const [saving, setSaving] = useState(false);

  const agree = async () => {
    setSaving(true);
    try {
      if (code) {
        await callFunction('joinOrganizationWithConsent', { code, consentVersion: ORG_SHARING_CONSENT_VERSION });
      } else {
        await callFunction('acceptOrganizationSharing', { consentVersion: ORG_SHARING_CONSENT_VERSION });
      }
      appAlert('Done', 'Your organization can now see your work in Detail.', [{ text: 'OK', onPress: () => goBackSafely() }]);
    } catch (error) {
      appAlert('Could not continue', (error as Error).message || 'Please try again.');
    } finally {
      setSaving(false);
    }
  };

  return <SafeAreaView className="flex-1 bg-canvas">
    <View className="flex-row items-center gap-3 px-5 pt-4 pb-4 bg-surface">
      <TouchableOpacity onPress={() => goBackSafely()} className="w-10 h-10 bg-ink/5 rounded-2xl items-center justify-center"><ArrowLeft size={18} color="#150256" /></TouchableOpacity>
      <Text className="text-xl font-display font-black text-ink">Your organization</Text>
    </View>
    <ScrollView contentContainerClassName="p-5 pb-10 gap-4">
      <View className="bg-surface rounded-3xl p-5 gap-3">
        <Text className="text-xl font-display font-black text-ink">What your organization can see</Text>
        <Text className="font-sans text-sm text-ink/70">When you join an organization on Detail, its owner can see:</Text>
        <Text className="font-sans text-sm text-ink/70">• your name, profile photo and whether you are online</Text>
        <Text className="font-sans text-sm text-ink/70">• your jobs after you joined: service, date, status, price, Detail's commission and your amount after commission</Text>
        <Text className="font-sans text-sm text-ink/70">• your ratings from customers after you joined</Text>
        <Text className="font-sans text-sm text-ink/70">• your live location while you are online, to see where the team is</Text>
        <Text className="font-sans text-sm text-ink/70 mt-2">Your organization cannot see customers' names, phone numbers, addresses, photos or your chats.</Text>
        <Text className="font-sans text-sm text-ink/70">You can leave the organization at any time in Profile → Organization. When you leave, the owner can no longer see any of your work.</Text>
      </View>
      <TouchableOpacity disabled={saving} onPress={agree} className="bg-accent rounded-2xl p-4 items-center">
        {saving ? <ActivityIndicator color="#fff" /> : <Text className="text-white font-display font-black">I agree</Text>}
      </TouchableOpacity>
      <TouchableOpacity disabled={saving} onPress={() => goBackSafely()} className="rounded-2xl p-4 items-center">
        <Text className="font-display font-black text-ink/60">Not now</Text>
      </TouchableOpacity>
    </ScrollView>
  </SafeAreaView>;
}
