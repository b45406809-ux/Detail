import React from 'react';
import { BrandMark } from './BrandMark';

export function PrivacyPolicy() {
  return <>
    <header><a className="logo" href="/"><BrandMark />Detail: Cleaning Services</a><a className="nav-cta" href="/">Back home</a></header>
    <main className="legal">
      <p className="eyebrow">CATALYST LABS</p>
      <h1>Privacy Policy</h1>
      <p>Last updated: 12 December 2026</p>
      <p>Catalyst Labs (PRIVATE) Limited operates Detail: Cleaning Services. This policy explains how we handle information when you use the Detail mobile app, website, beta waitlist, and related support services. For privacy questions or requests, contact <a href="mailto:support@detailapp.co.zw">support@detailapp.co.zw</a>.</p>

      <h2>1. Information used to operate Detail</h2>
      <p>Depending on the features you use, Detail processes your name, email address, phone number, account role, profile photo, service area, cleaner profile and portfolio, identity-verification status, device and app information, push-notification token, booking details, bids, reviews, support requests, and payment records for cleaner registration and prepaid commission. Customers may provide an address, service instructions, schedule, checklist, and photos needed for a booking. A cleaner profile selfie is shown to customers browsing cleaner profiles and quotes.</p>

      <h2>2. Location</h2>
      <p>Location is used to find nearby cleaners, choose or confirm a booking location, and show progress on an active booking. With background location permission, Detail collects a cleaner’s location while the cleaner is online or on an active booking, even when the app is closed or not in use. We use this location to match online cleaners with nearby requests and to show customers their assigned cleaner’s arrival. We do not use location for advertising. A cleaner can go offline or change device permissions to stop availability sharing. Location permissions are optional for general access to the app, but location-based features need the relevant permission.</p>

      <h2>3. Photos, chat, and voice calls</h2>
      <p>Photos are processed when you choose to add a profile photo, cleaner portfolio image, booking or completion photo, chat photo, or support evidence. Cleaner profile selfies are visible to customers browsing cleaner profiles and quotes. Vehicle and home photos supplied with a booking are shared with eligible cleaners reviewing that booking. Booking chat, including voice notes, is available to booking participants for 24 hours. After that, retained chat records and media are accessible only to authorized Detail administrators for support and safety. Voice notes are private booking media and can be played by the other participant during the 24-hour access period. Common abusive language is screened before text messages are stored, and users can report messages or block a booking partner. The 24-hour access period is not a database deletion period. In-app voice calls are provided through Twilio. Twilio processes call connection information and carries call audio. The app does not provide call recording.</p>

      <h2>4. Identity checks</h2>
      <p>Cleaners may choose to complete identity verification through Didit. Didit collects the identity documents, selfie, and liveness information required by the verification flow under its own privacy terms. Detail receives the verification session and decision status; identity document images are submitted to Didit and are not stored by Detail.</p>

      <h2>5. Payments and marketplace records</h2>
      <p>Paynow processes cleaner registration and prepaid commission top-ups. Customers pay cleaners directly for bookings; Detail does not receive or hold those booking payments. Detail records top-up status, amounts, provider references, commission records, and related financial entries needed to operate the service and resolve disputes. Payment information is shared with the relevant customer, cleaner, payment provider, and authorized support or finance staff as needed. Keep booking communication in Detail.</p>

      <h2>6. How information is shared</h2>
      <p>Detail shares information with the customer and cleaner involved in a booking so they can arrange and complete the service. Its current providers include Supabase for authentication and the marketplace backend; Cloudflare R2 for private media storage; Mapbox for maps and routes; Didit for identity verification; Paynow for payments; Resend for email; SMSPOP for SMS; Meta for WhatsApp messages; Expo Push Service, Apple Push Notification service, and Firebase Cloud Messaging for push delivery as configured; Twilio for voice calls; and Apple or Google when you choose their sign-in option. PostHog is used for optional website analytics only after consent. Cloudflare Turnstile may process waitlist form anti-abuse checks. Providers process information to deliver their services under their own terms and privacy policies. We do not sell personal information.</p>

      <p>If a cleaner joins a cleaning organization on Detail and agrees to share, the organization's owner can see that cleaner's name, profile photo, online status, live location while online, and the cleaner's jobs, ratings and earnings after joining. Organizations cannot see customers' names, phone numbers, addresses, photos or chats. A cleaner can leave an organization at any time, which ends this sharing.</p>

      <h2>7. Website and beta waitlist</h2>
      <p>If you join the waitlist, Detail collects your customer-or-cleaner role, name, phone number, email address, country, city, area, preferred language, service interests, marketing-email choice, campaign source, and privacy acceptance record. Optional website analytics are enabled only if you accept the website analytics prompt. Waitlist marketing is sent only according to the choice you recorded; operational messages about your request are separate.</p>

      <h2>8. Notifications and marketing choices</h2>
      <p>Detail uses in-app and push notifications for account, booking, safety, and support updates. You can change device notification permissions in iOS or Android settings. Email, SMS, and WhatsApp marketing preferences can be managed in your Detail profile or through the unsubscribe option in a campaign message. Turning off push notifications does not prevent you from using the app.</p>

      <h2>9. Retention and account deletion</h2>
      <p>We keep account and service information while needed to operate Detail, support bookings, prevent abuse, resolve disputes, and meet financial or legal recordkeeping obligations. Chat messages remain in the database after they leave the chat view. When an account is deleted, Detail removes or anonymizes identifying profile information and private media where feasible. Some booking, support, payment, and accounting records may be retained in de-identified form where needed to resolve obligations or maintain required records. Active bookings, prepaid commission, or unresolved top-up payments must be resolved before account deletion can finish. You can start deletion in the app’s Profile screen or <a href="/account-deletion.html">request account deletion on the web</a>.</p>

      <h2>10. Security and your choices</h2>
      <p>Detail uses access controls and service-provider safeguards appropriate to the information processed. No online service can guarantee absolute security. You can update eligible profile information in the app, manage device permissions, change communication preferences, report or block another participant in a booking chat, and request access or deletion by contacting support.</p>

      <h2>11. Children</h2>
      <p>Detail is a marketplace for arranging cleaning services and is not designed for children to create accounts or arrange bookings.</p>

      <h2>12. Policy updates</h2>
      <p>We may update this policy as Detail’s features and providers change. The current version and its update date are published here. We will provide additional notice in the app when a material change requires it.</p>

      <h2>13. Contact</h2>
      <p>Privacy requests and questions: <a href="mailto:support@detailapp.co.zw">support@detailapp.co.zw</a>. You can also contact support by WhatsApp at <a href="https://wa.me/263714885936">+263 71 488 5936</a>.</p>
    </main>
  </>;
}
