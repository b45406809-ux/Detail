import { appAlert } from '@/components/AppDialog';
import '../global.css';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Stack, router, useLocalSearchParams, useSegments } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { ActivityIndicator, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import * as SplashScreen from 'expo-splash-screen';
import * as Font from 'expo-font';
import * as Notifications from 'expo-notifications';
import * as Linking from 'expo-linking';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { configureNotificationChannels, resolveNotificationTarget } from '../services/notifications';
import { DynamicNotification, DynamicNotificationBanner } from '../components/DynamicNotificationBanner';
import { DMSans_400Regular, DMSans_500Medium, DMSans_600SemiBold, DMSans_700Bold } from '@expo-google-fonts/dm-sans';
import { Manrope_700Bold, Manrope_800ExtraBold } from '@expo-google-fonts/manrope';
import { AppearanceProvider, useAppearance } from '../context/AppearanceContext';
import { AuthProvider, useAuth } from '../context/AuthContext';
import { ErrorBoundary } from '../components/ErrorBoundary';
import { AppDialogHost } from '../components/AppDialog';
import { Wordmark } from '../components/Wordmark';
import { handleAuthCallback, supabase } from '../services/supabase';
import { APP_ENVIRONMENT } from '../utils/env';
import { VideoView, useVideoPlayer } from 'expo-video';

SplashScreen.preventAutoHideAsync();

function AuthGuard() {
  const { user, profile, isLoading, profileError, refreshProfile } = useAuth();
  const segments = useSegments();
  const { next, edit } = useLocalSearchParams<{next?:string; edit?:string}>();

  useEffect(() => {
    if (isLoading || profileError || (user && edit === 'name' && segments[0] === '(auth)' && (segments as string[])[1] === 'create-profile')) return;

    const inAuthGroup = segments[0] === '(auth)';
    const currentScreen = String((segments as string[])[0] === '(auth)' ? (segments as string[])[1] || '' : (segments as string[])[0] || '');
    const isPasswordRecovery = inAuthGroup && currentScreen === 'reset-password';
    const isPublicLegal = ['customer-agreement', 'privacy-policy'].includes(currentScreen);

    if (!user && !inAuthGroup && !isPublicLegal) {
      router.replace('/(auth)/splash');
    } else if (user && !isPasswordRecovery && !isPublicLegal) {
      // Keep each onboarding gate active until it is complete. Checking the
      // next gate when the user is already on the current screen causes a
      // create-profile <-> permissions redirect loop for grouped web routes.
      if (!profile?.hasAgreedToTerms) {
        if (currentScreen !== 'customer-agreement') router.replace('/customer-agreement');
      } else if (!profile?.hasCompletedProfile) {
        if (currentScreen !== 'create-profile') router.replace('/(auth)/create-profile');
      } else if (!profile?.hasSetupPermissions) {
        if (currentScreen !== 'permissions') router.replace('/(auth)/permissions');
        // The Cleaner Agreement is shown only from the cleaner registration
        // flow (register-cleaner -> cleaner-agreement), never on app launch.
      } else if ((inAuthGroup && currentScreen !== 'customer-agreement') || currentScreen === '' || currentScreen === 'index') {
        router.replace(currentScreen==='permissions'&&next==='cleaner'?'/register-cleaner':'/home');
      }
    }
  }, [user, profile, edit, isLoading, profileError, segments, next]);

  const overlayStyle = { position: 'absolute' as const, top: 0, bottom: 0, left: 0, right: 0, zIndex: 1000, elevation: 1000 };
  if (profileError && user) return <View style={overlayStyle} className="items-center justify-center bg-surface px-8"><Text accessibilityRole="alert" className="text-center text-base font-sans text-ink mb-5">{profileError}</Text><Pressable accessibilityRole="button" onPress={() => void refreshProfile().catch(() => undefined)} className="rounded-2xl bg-accent px-6 py-4"><Text className="font-display font-bold text-white">Try again</Text></Pressable></View>;
  if (isLoading) return <AuthLoadingOverlay style={overlayStyle} />;

  return null;
}

/** Reuse the brand intro during session restoration, then leave a simple
 * branded loading state visible if account data takes longer to arrive. */
function AuthLoadingOverlay({ style }: { style: object }) {
  const [introFinished, setIntroFinished] = useState(false);
  const player = useVideoPlayer(require('../assets/intro.mp4'), (videoPlayer) => {
    videoPlayer.loop = false;
    videoPlayer.muted = false;
    videoPlayer.play();
  });

  useEffect(() => {
    const finishIntro = () => setIntroFinished(true);
    const subscription = player.addListener('playToEnd', finishIntro);
    // Fall back to the branded loader if video startup or playback stalls.
    const timer = setTimeout(finishIntro, 8000);
    return () => {
      subscription.remove();
      clearTimeout(timer);
    };
  }, [player]);

  return (
    <View style={[style, styles.authLoadingRoot]} accessibilityLabel="Loading Detail">
      {!introFinished ? (
        <VideoView
          style={StyleSheet.absoluteFill}
          player={player}
          nativeControls={false}
          contentFit="cover"
          allowsFullscreen={false}
          allowsPictureInPicture={false}
        />
      ) : (
        <View className="flex-1 items-center justify-center">
          <Wordmark size={48} />
          <ActivityIndicator
            accessibilityLabel="Loading"
            color="#FFFFFF"
            size="large"
            style={{ marginTop: 28 }}
          />
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  authLoadingRoot: { backgroundColor: '#3906D2' },
});

function NotificationRouter({ response, onConsumed }: { response: Notifications.NotificationResponse | null; onConsumed: () => void }) {
  const { user, profile, isLoading, profileError } = useAuth();

  useEffect(() => {
    if (!response || !user || !profile || isLoading || profileError) return;
    // Keep a cold-start destination pending while the normal auth guard walks
    // the user through required account setup.
    if (!profile.hasAgreedToTerms || !profile.hasCompletedProfile || !profile.hasSetupPermissions) return;

    const data = response.notification.request.content.data as { jobId?: string; supportCaseId?: string; type?: string; title?: string; body?: string };
    const target = resolveNotificationTarget(data);
    if (target) router.push(target);
    onConsumed();
  }, [response, user, profile, isLoading, profileError, onConsumed]);

  return null;
}

function EnvironmentIndicator() {
  if (APP_ENVIRONMENT === 'PRODUCTION') return null;
  const isDemo = APP_ENVIRONMENT === 'DEMO' || APP_ENVIRONMENT === 'LOCAL MOCK';
  return <View pointerEvents="none" style={{position:'absolute',top:54,right:12,zIndex:1000,backgroundColor:isDemo?'#991b1b':'#92400e',borderRadius:12,paddingHorizontal:10,paddingVertical:5}}><Text style={{color:'#fff',fontSize:10,fontWeight:'800',letterSpacing:1}}>{APP_ENVIRONMENT}</Text></View>;
}

export default function RootLayout() {
  return <AppearanceProvider><AppLayout /></AppearanceProvider>;
}

function AppLayout() {
  const { dark } = useAppearance();
  const [startupReady, setStartupReady] = React.useState(false);
  const [, setFontsLoaded] = React.useState(false);
  const [pendingNotification, setPendingNotification] = useState<Notifications.NotificationResponse | null>(null);
  const [notificationQueue, setNotificationQueue] = useState<DynamicNotification[]>([]);
  const activeNotification = notificationQueue[0] ?? null;
  const dismissForegroundNotification = useCallback(() => {
    setNotificationQueue(queue => queue.slice(1));
  }, []);
  const notificationKey = useRef('');
  const consumeNotification = useCallback(() => {
    notificationKey.current = '';
    setPendingNotification(null);
    void Notifications.clearLastNotificationResponseAsync();
  }, []);

  useEffect(() => {
    let active = true;
    const consumeAuthUrl = (url: string | null) => {
      if (!url || (!url.startsWith('detail://auth/callback') && !url.startsWith('detail://reset-password'))) return;
      void handleAuthCallback(url).then(() => {
        if (active && url.startsWith('detail://reset-password')) router.replace('/(auth)/reset-password');
      }).catch(error => {
        console.warn('Could not complete the authentication link:', error instanceof Error ? error.message : 'unknown error');
        appAlert('Link could not be completed', 'This sign-in or recovery link may have expired or already been used. Return to Detail and request a new code or recovery link.');
      });
    };
    Linking.getInitialURL().then(consumeAuthUrl).catch(() => undefined);
    const linkSubscription = Linking.addEventListener('url', event => consumeAuthUrl(event.url));
    const { data: authSubscription } = supabase.auth.onAuthStateChange(event => {
      if (event === 'PASSWORD_RECOVERY' && active) router.replace('/(auth)/reset-password');
    });
    const queueNotification = (response: Notifications.NotificationResponse) => {
      const key = `${response.notification.request.identifier}:${response.actionIdentifier}`;
      if (notificationKey.current === key) return;
      notificationKey.current = key;
      setPendingNotification(response);
    };
    let notificationSubscription: Notifications.Subscription | undefined;
    let foregroundNotificationSubscription: Notifications.Subscription | undefined;
    if (Platform.OS !== 'web') {
      configureNotificationChannels().catch(() => undefined);
      notificationSubscription = Notifications.addNotificationResponseReceivedListener(queueNotification);
      foregroundNotificationSubscription = Notifications.addNotificationReceivedListener(notification => {
        const content = notification.request.content;
        setNotificationQueue(queue => [...queue, {
          title: content.title?.trim() || 'New Detail update',
          body: content.body?.trim() || 'Open Detail to see the latest update.',
          data: content.data as DynamicNotification['data'],
        }]);
      });
      Notifications.getLastNotificationResponseAsync().then(response => response && queueNotification(response));
    }
    return () => {
      active = false;
      notificationSubscription?.remove();
      foregroundNotificationSubscription?.remove();
      linkSubscription.remove();
      authSubscription.subscription.unsubscribe();
    };
  }, []);

  useEffect(() => {
    // Keep the native splash visible long enough for its loading animation to
    // finish. Font loading continues in parallel so it cannot extend startup.
    const startupFallback = setTimeout(() => setStartupReady(true), 2000);
    Font.loadAsync({
      DMSans_400Regular,
      DMSans_500Medium,
      DMSans_600SemiBold,
      DMSans_700Bold,
      Manrope_700Bold,
      Manrope_800ExtraBold,
    })
      .then(() => setFontsLoaded(true))
      .catch(() => undefined);
    return () => clearTimeout(startupFallback);
  }, []);

  useEffect(() => {
    if (startupReady) void SplashScreen.hideAsync().catch(() => undefined);
  }, [startupReady]);

  if (!startupReady) return null;

  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <SafeAreaProvider>
        <ErrorBoundary>
          <AuthProvider>
            <AppDialogHost />
            <AuthGuard />
            <NotificationRouter response={pendingNotification} onConsumed={consumeNotification} />
            <EnvironmentIndicator />
            <DynamicNotificationBanner
              notification={activeNotification}
              onDismiss={dismissForegroundNotification}
              onPress={() => {
                const target = resolveNotificationTarget(activeNotification?.data ?? {});
                dismissForegroundNotification();
                if (target) router.push(target);
                else router.push('/notifications');
              }}
            />
            <StatusBar style={dark ? "light" : "dark"} />
            <Stack screenOptions={{ headerShown: false, animation: 'slide_from_right', contentStyle: { backgroundColor: dark ? '#100D20' : '#F5F5F7' } }}>
            <Stack.Screen name="(auth)" options={{ animation: 'none' }} />
            <Stack.Screen name="(tabs)" options={{ animation: 'none' }} />
            {/* Stack screens without tab bar */}
            <Stack.Screen name="booking/create" />
            <Stack.Screen name="booking/offers" />
            <Stack.Screen name="booking/confirmation" />
            <Stack.Screen name="tracking/[jobId]" options={{ animation: 'slide_from_bottom', gestureEnabled: false }} />
            <Stack.Screen name="job/[jobId]" />
            <Stack.Screen name="history" />
            <Stack.Screen name="favorites" />
            <Stack.Screen name="cleaners" />
            <Stack.Screen name="organization" />
            <Stack.Screen name="org-consent" />
            <Stack.Screen name="org-dashboard" />
            <Stack.Screen name="org-member/[memberId]" />
            <Stack.Screen name="org-live" />
            <Stack.Screen name="org-statement" />
            <Stack.Screen name="notifications" />
            <Stack.Screen name="reviews" />
            <Stack.Screen name="help" />
            <Stack.Screen name="privacy-policy" />
            <Stack.Screen name="cleaner-agreement" />
            <Stack.Screen name="customer-agreement" />
            <Stack.Screen name="register-cleaner" />
            <Stack.Screen name="account/email" />
            <Stack.Screen name="+not-found" />
            </Stack>
          </AuthProvider>
        </ErrorBoundary>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}
