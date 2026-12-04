// Serve complete legal pages without requiring JavaScript.
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const siteRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dist = resolve(siteRoot, 'dist');
const template = readFileSync(resolve(dist, 'index.html'), 'utf8');
const css = template.match(/<link rel="stylesheet"[^>]*>/)?.[0];
if (!css) throw new Error('Missing stylesheet in the marketing build.');

const pages = [
  {
    component: 'PrivacyPolicy',
    file: 'privacy.html',
    heading: 'Privacy Policy',
    description: 'How Catalyst Labs (PRIVATE) Limited collects, uses, shares and deletes information in Detail: Cleaning Services.',
  },
  {
    component: 'AccountDeletion',
    file: 'account-deletion.html',
    heading: 'Delete your Detail account',
    description: 'How to request deletion of your Detail: Cleaning Services account and associated data.',
  },
];

const server = await createServer({ root: siteRoot, configFile: false, logLevel: 'error', server: { middlewareMode: true }, appType: 'custom', optimizeDeps: { noDiscovery: true, entries: [] } });
try {
  for (const page of pages) {
    const module = await server.ssrLoadModule('/src/' + page.component + '.tsx');
    const body = renderToStaticMarkup(React.createElement(module[page.component]));
    if (!body.includes('<h1>' + page.heading + '</h1>')) throw new Error('Missing heading in ' + page.file);
    const html = [
      '<!doctype html>',
      '<html lang="en">',
      '<head>',
      '  <meta charset="UTF-8" />',
      '  <meta name="viewport" content="width=device-width, initial-scale=1.0" />',
      '  <title>' + page.heading + ' | Detail</title>',
      '  <meta name="description" content="' + page.description + '" />',
      '  <link rel="canonical" href="https://detailapp.co.zw/' + page.file + '" />',
      '  <link rel="icon" href="/favicon.png" type="image/png" />',
      '  ' + css,
      '</head>',
      '<body><div id="root">' + body + '</div></body>',
      '</html>',
    ].join('\n');
    writeFileSync(resolve(dist, page.file), html);
    console.log('Prerendered ' + page.file);
  }
} finally {
  await server.close();
}
