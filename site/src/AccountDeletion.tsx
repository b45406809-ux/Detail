import React from 'react';
import { BrandMark } from './BrandMark';

export function AccountDeletion() {
  return (
    <>
      <header>
        <a className="logo" href="/"><BrandMark />Detail: Cleaning Services</a>
        <a className="nav-cta" href="/">Back home</a>
      </header>
      <main className="legal">
        <h1>Delete your Detail account</h1>
        <p>Request deletion of your Detail: Cleaning Services account and associated data from Catalyst Labs (PRIVATE) Limited.</p>

        <h2>1. Send your request</h2>
        <p>Email <a href="mailto:support@detailapp.co.zw?subject=Detail%20account%20deletion%20request">support@detailapp.co.zw</a> with the subject “Detail account deletion request.” Include the email address or phone number on your account so support can verify that it belongs to you. Never send your password or a verification code.</p>
        <p>You can also request deletion from Profile in the Detail app.</p>

        <h2>2. Resolve any outstanding activity</h2>
        <p>Active bookings, prepaid commission credit, or unresolved top-up payments must be resolved before deletion can finish. Support can help you with any outstanding items.</p>

        <h2>3. What happens to your data</h2>
        <p>Detail removes or anonymizes identifying account and profile information and private media. Some booking, support, payment, and accounting records may be kept where needed to resolve obligations or meet recordkeeping requirements.</p>
        <p>See the <a href="/privacy.html">Detail Privacy Policy</a> for more about retention and deletion.</p>
      </main>
    </>
  );
}
