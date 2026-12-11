import { appAlert } from '@/components/AppDialog';
import { goBackSafely } from '@/utils/navigation';
import { ProfileAvatar } from '../components/ProfileAvatar';
import React, { useEffect, useState } from 'react';
import { View, Text, FlatList, TouchableOpacity, Image } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { LoadingList } from '../components/LoadingList';
import { LoadingError } from '../components/LoadingError';
import { router } from 'expo-router';
import { ArrowLeft, Heart, MessageCircle, Star, Brush } from 'lucide-react-native';
import { useAuth } from '../context/AuthContext';
import { db, collection, query, where, onSnapshot, doc, deleteDoc, orderBy } from '../services/supabase';
import { Favorite } from '../types';

export default function FavoritesScreen() {
  const { user } = useAuth();
  const [favorites, setFavorites] = useState<Favorite[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [retry, setRetry] = useState(0);
  const userId = user?.uid;

  useEffect(() => {
    if (!userId) { setFavorites([]); setIsLoading(false); return; }
    setIsLoading(true);
    setLoadError(false);
    const q = query(collection(db, 'favorites'), where('customerId', '==', userId), orderBy('createdAt', 'desc'));
    return onSnapshot(
      q,
      (snap) => {
        setFavorites(snap.docs.map((d) => ({ id: d.id, ...d.data() } as Favorite)));
        setLoadError(false);
        setIsLoading(false);
      },
      () => { setLoadError(true); setIsLoading(false); }
    );
  }, [userId, retry]);

  const removeFavorite = (fav: Favorite) => {
    appAlert('Remove favorite?', `Remove ${fav.cleanerName ?? 'this cleaner'} from your favorites.`, [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Remove', style: 'destructive', onPress: () => deleteDoc(doc(db, 'favorites', fav.id)).catch(() => {}) },
    ]);
  };

  return (
    <SafeAreaView className="flex-1 bg-canvas">
      <View className="flex-row items-center gap-3 px-5 pt-4 pb-4">
        <TouchableOpacity onPress={() => goBackSafely()} className="w-10 h-10 bg-surface rounded-2xl items-center justify-center border border-ink/5">
          <ArrowLeft size={18} color="#150256" />
        </TouchableOpacity>
        <Text className="text-xl font-display font-black text-ink">Favorites</Text>
      </View>

      {isLoading ? (
        <LoadingList />
      ) : loadError ? (
        <LoadingError message="Could not load favorites. Check your connection and try again." onRetry={() => setRetry(value => value + 1)} />
      ) : favorites.length === 0 ? (
        <View className="flex-1 items-center justify-center px-6">
          <View className="w-20 h-20 bg-accent/10 rounded-3xl items-center justify-center mb-4">
            <Heart size={32} color="#3906D2" />
          </View>
          <Text className="text-lg font-display font-black text-ink text-center">No favorites yet</Text>
          <Text className="font-sans text-sm text-ink/40 font-medium text-center mt-2">
            Tap the heart on a cleaner after a job to save them for quick rebooking
          </Text>
        </View>
      ) : (
        <FlatList
          data={favorites}
          keyExtractor={(f) => f.id}
          contentContainerClassName="px-5 pb-10 gap-3"
          showsVerticalScrollIndicator={false}
          renderItem={({ item }) => (
            <TouchableOpacity activeOpacity={0.85} accessibilityRole="button" accessibilityLabel={`Book ${item.cleanerName ?? 'this cleaner'}`} onPress={() => router.push({ pathname: '/booking/create', params: { cleanerId: item.cleanerId, cleanerName: item.cleanerName ?? 'this cleaner' } })} className="bg-surface rounded-3xl p-4 flex-row items-center gap-4 border border-ink/5">
              <ProfileAvatar userId={item.cleanerId} photo={item.cleanerPhoto} name={item.cleanerName} size={56} radius={16} />
              <View className="flex-1">
                <Text className="text-sm font-display font-black text-ink">{item.cleanerName ?? 'Cleaner'}</Text>
                <View className="flex-row items-center gap-1 mt-1">
                  <Star size={11} color="#f59e0b" fill="#f59e0b" />
                  <Text className="font-sans text-xs font-bold text-ink/50">Saved cleaner · tap to book</Text>
                </View>
              </View>
              <TouchableOpacity
                accessibilityLabel={`Open existing conversations with ${item.cleanerName ?? 'this cleaner'}`}
                accessibilityHint="Choose a previous booking conversation if you have one. New chats require a booking."
                onPress={() => router.push('/messages')}
                className="w-10 h-10 bg-accent/10 rounded-2xl items-center justify-center"
              >
                <MessageCircle size={16} color="#3906D2" />
              </TouchableOpacity>
              <TouchableOpacity onPress={() => removeFavorite(item)} className="w-10 h-10 bg-red-50 rounded-2xl items-center justify-center">
                <Heart size={16} color="#E5484D" fill="#E5484D" />
              </TouchableOpacity>
            </TouchableOpacity>
          )}
        />
      )}
    </SafeAreaView>
  );
}
