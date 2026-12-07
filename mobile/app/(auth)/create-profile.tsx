import { appAlert } from '@/components/AppDialog';
import React, { useEffect, useState } from 'react';
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  ActivityIndicator,

} from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import { User, Briefcase, ChevronRight } from 'lucide-react-native';
import { useAuth } from '../../context/AuthContext';
import { db, setDoc, doc, serverTimestamp } from '../../services/supabase';
import { GlassCard } from '../../components/glass';

import { isProfileNameValid, normalizeProfileName } from '../../utils/profileName';

type Role = 'CUSTOMER' | 'CLEANER';

export default function CreateProfileScreen() {
  const { user, profile, refreshProfile, updateProfile } = useAuth();
  const { edit } = useLocalSearchParams<{ edit?: string }>();
  const accountName = edit ? profile?.displayName : user?.displayName;
  const [name, setName] = useState('');
  useEffect(() => { if (accountName) setName(current => current || accountName); }, [accountName]);
  const [role, setRole] = useState<Role>('CUSTOMER');
  const [isLoading, setIsLoading] = useState(false);

  const handleContinue = async () => {
    if (!isProfileNameValid(name)) {
      appAlert('Name required', 'Enter the name you use in real life, without handles or placeholders.');
      return;
    }
    if (!user) return;

    setIsLoading(true);
    try {
      if (edit) {
        await updateProfile({ displayName: normalizeProfileName(name) });
        router.replace('/profile');
        return;
      }
      await setDoc(
        doc(db, 'users', user.uid),
        {
          uid: user.uid,
          email: user.email ?? '',
          displayName: normalizeProfileName(name),
          photoURL: '',
          // Cleaner role is granted only after provider verified identity and
          // the Cleaner Agreement is accepted.
          role: role === 'CLEANER' ? 'CUSTOMER' : role,
          balance: 0,
          status: 'AVAILABLE',
          hasCompletedProfile: true,
          hasSetupPermissions: false,
          createdAt: serverTimestamp(),
        },
        { merge: true }
      );
      await refreshProfile();
      router.replace(role === 'CLEANER' ? '/(auth)/permissions?next=cleaner' : '/(auth)/permissions');
    } catch (err: any) {
      appAlert('Error', 'Failed to save profile. Please try again.');
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <SafeAreaView className="flex-1 bg-surface">
      <KeyboardAvoidingView className="flex-1" behavior={Platform.OS === 'ios' ? 'padding' : 'height'}>
        <ScrollView contentContainerClassName="flex-grow px-6 pt-8 pb-10" keyboardShouldPersistTaps="handled">
          <View className="flex-row gap-2 mb-8">
            {[1, 2, 3].map((step) => (
              <View
                key={step}
                className="h-1.5 flex-1 rounded-full"
                style={{ backgroundColor: step === 1 ? '#3906D2' : 'rgba(15,11,46,0.1)' }}
              />
            ))}
          </View>

          <Text className="text-3xl font-display font-black text-ink tracking-tight mb-2">Set up your profile</Text>
          <Text className="font-sans text-base text-ink/50 font-medium mb-6">
            Tell us a bit about yourself to get started
          </Text>

          <View className="rounded-2xl bg-accent/5 border border-accent/10 p-4 mb-6"><Text className="font-sans text-sm text-ink/70">You can add a profile photo from your profile after setup.</Text></View>

          <GlassCard style={{ padding: 20 }}>
            <View className="mb-6">
              <Text className="text-xs font-display font-black text-ink/50 uppercase tracking-widest mb-2">Full Name</Text>
              <TextInput
                className="font-sans border border-ink/10 rounded-2xl px-4 py-4 text-base font-medium text-ink bg-ink/[0.02]"
                placeholder="Your full name"
                placeholderTextColor="rgba(21,2,86,0.35)"
                value={name}
                onChangeText={setName}
                autoCapitalize="words"
                autoFocus
              />
            </View>

                <View>
                  <Text className="text-xs font-display font-black text-ink/50 uppercase tracking-widest mb-3">I want to</Text>
                  <View className="gap-3">
                    {(
                      [
                        {
                          value: 'CUSTOMER',
                          label: 'Book a Cleaner',
                          sub: 'Find pros for my home or car',
                          icon: User,
                        },
                        {
                          value: 'CLEANER',
                          label: 'Offer Cleaning Services',
                          sub: 'Earn money by accepting cleaning jobs',
                          icon: Briefcase,
                        },
                      ] as const
                    ).map(({ value, label, sub, icon: Icon }) => (
                      <TouchableOpacity
                        key={value}
                        onPress={() => setRole(value)}
                        activeOpacity={0.8}
                        className="flex-row items-center gap-4 p-4 rounded-3xl border"
                        style={{
                          borderColor: role === value ? '#3906D2' : 'rgba(15,11,46,0.1)',
                          backgroundColor: role === value ? 'rgba(57,6,210,0.1)' : 'rgba(15,11,46,0.02)',
                        }}
                      >
                        <View
                          className="w-12 h-12 rounded-2xl items-center justify-center"
                          style={{ backgroundColor: role === value ? '#3906D2' : 'rgba(15,11,46,0.05)' }}
                        >
                          <Icon size={22} color={role === value ? '#fff' : '#150256'} />
                        </View>
                        <View className="flex-1">
                          <Text
                            className="text-sm font-display font-black"
                            style={{ color: role === value ? '#3906D2' : '#150256' }}
                          >
                            {label}
                          </Text>
                          <Text className="font-sans text-xs text-ink/50 font-medium mt-0.5">{sub}</Text>
                        </View>
                        {role === value && <ChevronRight size={18} color="#3906D2" />}
                      </TouchableOpacity>
                    ))}
                  </View>
                </View>
              </GlassCard>

          <TouchableOpacity
            onPress={handleContinue}
            disabled={isLoading}
            activeOpacity={0.85}
            className="w-full bg-accent py-5 rounded-[28px] items-center mt-8 shadow-lg shadow-accent/30"
          >
            {isLoading ? (
              <ActivityIndicator color="#fff" />
            ) : (
              <Text className="font-display font-black text-sm uppercase tracking-widest text-white">Continue</Text>
            )}
          </TouchableOpacity>
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}
