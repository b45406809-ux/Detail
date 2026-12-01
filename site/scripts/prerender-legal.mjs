// Writes a fully rendered /privacy page into dist so crawlers (Google Play's policy
// check, search engines) see the policy text without running JavaScript.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const siteRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dist = resolve(siteRoot, 'dist');
const server = await createServer({ root: siteRoot, configFile: false, logLevel: 'error', server: { middlewareMode: true }, appType: 'custom', optimizeDeps: { noDiscovery: true, entries: [] } });
try {
  const { PrivacyPolicy } = await server.ssrLoadModule('/src/PrivacyPolicy.tsx');
  const body = renderToStaticMarkup(React.createElement(PrivacyPolicy));
  if (!body.includes('Privacy Policy') || body.length < 5000) throw new Error('Privacy policy render looks incomplete');

  const title = 'Privacy Policy — Detail';
  const description = 'How Detail (a Catalyst Labs product) collects, uses, shares and deletes information in the Detail app and website.';
  const url = 'https://detailapp.co.zw/privacy';
  let html = readFileSync(resolve(dist, 'index.html'), 'utf8');
  const swap = (pattern, value) => { if (!pattern.test(html)) throw new Error(`Missing ${pattern}`); html = html.replace(pattern, value); };
  swap(/<title>[^<]*<\/title>/, `<title>${title}</title>`);
  swap(/<meta name="description" content="[^"]*" \/>/, `<meta name="description" content="${description}" />`);
  swap(/<link rel="canonical" href="[^"]*" \/>/, `<link rel="canonical" href="${url}" />`);
  swap(/<meta property="og:url" content="[^"]*" \/>/, `<meta property="og:url" content="${url}" />`);
  swap(/<meta property="og:title" content="[^"]*" \/>/, `<meta property="og:title" content="${title}" />`);
  swap(/<meta name="twitter:title" content="[^"]*" \/>/, `<meta name="twitter:title" content="${title}" />`);
  swap(/<div id="root"><\/div>/, `<div id="root">${body}</div>`);
  mkdirSync(dist, { recursive: true });
  writeFileSync(resolve(dist, 'privacy.html'), html);
  console.log(`Prerendered dist/privacy.html (${body.length} chars of policy markup)`);
} finally {
  await server.close();
}
