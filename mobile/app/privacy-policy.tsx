import { appAlert } from '@/components/AppDialog';
import { goBackSafely } from '@/utils/navigation';
import React from 'react';
import { Linking, View, Text, ScrollView, TouchableOpacity } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { router } from 'expo-router';
import { ArrowLeft } from 'lucide-react-native';

const PRIVACY_POLICY_URL = 'https://detailapp.co.zw/privacy.html';

const SECTIONS = [
  {
    title: '1. Information used to operate Detail',
    body: 'Depending on the features you use, we process your name, email address, phone number, role, profile photo, service area, cleaner profile and portfolio, verification status, device and app information, push token, booking details, bids, reviews, support requests, payment records for cleaner registration and prepaid commission, and the service instructions, address, schedule, checklist, and photos you provide for a booking. A cleaner profile selfie is shown to customers browsing cleaner profiles and quotes.',
  },
  {
    title: '2. Location',
    body: 'Location helps find nearby cleaners, choose or confirm a booking location, and show progress on an active booking. With background location permission, Detail collects a cleaner’s location while the cleaner is online or on an active booking, even when the app is closed or not in use. We use this location to match online cleaners with nearby requests and to show customers their assigned cleaner’s arrival. We do not use location for advertising. A cleaner can go offline or change device permissions to stop availability sharing. Location permissions are optional for general app access, but location-based features need the relevant permission.',
  },
  {
    title: '3. Photos, chat, and voice calls',
    body: 'Photos are processed when you choose to add a profile photo, cleaner portfolio image, booking or completion photo, chat photo, or support evidence. Cleaner profile selfies are visible to customers browsing cleaner profiles and quotes. Vehicle and home photos supplied with a booking are shared with eligible cleaners reviewing that booking. Booking chat, including voice notes, is available to the booking participants for 24 hours. After that, retained chat records and media are accessible only to authorized Detail administrators for support and safety. Voice notes are stored as private booking media and can be played by the other booking participant during the 24-hour access period. Common abusive language is screened before text messages are stored, and users can report messages or block a booking partner. The 24-hour access period is not a database deletion period. Twilio processes call connection information and carries audio when you make an in-app voice call. Detail does not provide call recording.',
  },
  {
    title: '4. Identity checks',
    body: 'Cleaners may choose to complete identity verification through Didit. Didit collects the identity documents, selfie, and liveness information required by the verification flow under its own privacy terms. Detail receives the verification session and decision status; identity document images are submitted to Didit and are not stored by Detail.',
  },
  {
    title: '5. Payments and marketplace records',
    body: 'Paynow processes cleaner registration and prepaid commission top-ups. Customers pay cleaners directly for bookings; Detail does not receive or hold those booking payments. Detail records top-up status, amounts, provider references, commission records, and related financial entries needed to operate the service and resolve disputes. Payment information is shared with the relevant customer, cleaner, payment provider, and authorized support or finance staff as needed. Keep booking communication in Detail.',
  },
  {
    title: '6. Service providers and sharing',
    body: 'Information is shared with the customer and cleaner involved in a booking and with providers that deliver app services. Current providers include Supabase for authentication and the marketplace backend, Cloudflare R2 for private media, Mapbox for maps and routes, Didit for identity checks, Paynow for payments, Resend for email, SMSPOP for SMS, Meta for WhatsApp messages, Twilio for in-app voice calls, Expo Push Service, Apple Push Notification service and Firebase Cloud Messaging for push delivery as configured, and Apple or Google when you choose their sign-in option. We do not sell personal information.',
  },
  {
    body: 'If a cleaner joins a cleaning organization on Detail and agrees to share, the organization\'s owner can see that cleaner\'s name, profile photo, online status, live location while online, and the cleaner\'s jobs, ratings and earnings after joining. Organizations cannot see customers\' names, phone numbers, addresses, photos or chats. A cleaner can leave an organization at any time, which ends this sharing.'
  },
  {
    title: '7. Notifications and marketing',
    body: 'In-app and push notifications provide account, booking, safety, and support updates. You can change device notification permissions in iOS or Android settings. Email, SMS, and WhatsApp marketing preferences can be managed in your Detail profile or by using the unsubscribe option in a campaign message. Turning off push notifications does not prevent you from using the app.',
  },
  {
    title: '8. Retention and account deletion',
    body: 'We keep information while needed to operate Detail, support bookings, prevent abuse, resolve disputes, and meet financial or legal recordkeeping obligations. Chat messages remain in the database after they leave the chat view. When an account is deleted, Detail removes or anonymizes identifying profile information and private media where feasible. Some booking, support, payment, and accounting records may be retained in de-identified form to resolve obligations or maintain required records. Active bookings, prepaid commission, or unresolved top-up payments must be resolved before deletion can finish. Start deletion from Profile in the app.',
  },
  {
    title: '9. Website and beta waitlist',
    body: 'If you join the waitlist, Detail collects your role, name, phone number, email, country, city, area, preferred language, service interests, marketing-email choice, campaign source, and privacy acceptance record. PostHog website analytics are enabled only if you accept the website analytics prompt. Waitlist marketing is sent according to the choice you recorded; operational messages about your request are separate.',
  },
  {
    title: '10. Your choices and contact',
    body: 'You can update eligible profile information, manage device permissions and communication preferences, report or block another participant in a booking chat, or request access or deletion. Contact support@detailapp.co.zw with privacy questions. Detail uses access controls and service-provider safeguards appropriate to the information processed, but no online service can guarantee absolute security.',
  },
];

export default function PrivacyPolicyScreen() {
  return (
    <SafeAreaView className="flex-1 bg-surface">
      <View className="flex-row items-center gap-3 px-5 pt-4 pb-4 border-b border-ink/10">
        <TouchableOpacity
          onPress={() => goBackSafely()}
          className="w-10 h-10 bg-slate-50 rounded-2xl items-center justify-center"
        >
          <ArrowLeft size={18} color="#0f172a" />
        </TouchableOpacity>
        <Text className="text-xl font-display font-black text-ink">Privacy Policy</Text>
      </View>

      <ScrollView contentContainerClassName="px-5 pt-6 pb-16" showsVerticalScrollIndicator={false}>
        <Text className="font-sans text-xs text-ink/65 font-medium mb-6">
          Last updated: 12 December 2026
        </Text>
        <Text className="font-sans text-[15px] leading-6 text-ink/65 mb-6">
          Catalyst Labs (PRIVATE) Limited operates Detail: Cleaning Services. This policy explains how we handle your information.
        </Text>
        {SECTIONS.map(({ title, body }) => (
          <View key={title} className="mb-6">
            <Text className="text-base font-display font-black text-ink mb-2">{title}</Text>
            <Text className="font-sans text-sm text-ink/65 font-medium leading-relaxed">{body}</Text>
          </View>
        ))}
        <TouchableOpacity
          accessibilityRole="link"
          onPress={() => void Linking.openURL(PRIVACY_POLICY_URL).catch(() =>
            appAlert('Could not open the browser', PRIVACY_POLICY_URL)
          )}
        >
          <Text className="font-sans font-semibold text-accent">View the privacy policy on the web</Text>
        </TouchableOpacity>
      </ScrollView>
    </SafeAreaView>
  );
}
