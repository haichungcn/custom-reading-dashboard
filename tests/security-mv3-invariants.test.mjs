import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createDefaultState,
  exportCleanStateJson,
  sanitizeHttpUrl,
} from '../js/store.js';
import { serializeStateForGist } from '../js/gist-sync.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

async function readRepoFile(relPath) {
  return await fs.readFile(path.join(ROOT, relPath), 'utf8');
}

async function listJsFiles() {
  const entries = await fs.readdir(path.join(ROOT, 'js'), { withFileTypes: true });
  const moduleFiles = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.js'))
    .map((entry) => `js/${entry.name}`)
    .sort();
  return [...moduleFiles, 'service-worker.js', 'sw-pwa.js'];
}

function stripCommentsForCssCheck(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

describe('Security, MV3, CSP & Architecture Invariants', () => {
  describe('HTML CSP, Root Hooks & Dialog Invariants (contracts.md §1, §4)', () => {
    it('enforces zero inline <script> blocks and external module scripts in index.html and sidepanel.html', async () => {
      const expectedScripts = {
        'index.html': 'js/app.js',
        'sidepanel.html': 'js/sidepanel.js',
      };

      for (const [htmlFile, expectedSrc] of Object.entries(expectedScripts)) {
        const html = await readRepoFile(htmlFile);
        const scriptTags = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\b[^>]*>/gi)];
        assert.ok(scriptTags.length >= 1, `${htmlFile} must declare at least one <script> tag`);

        const srcs = [];
        for (const [fullTag, attrs, body] of scriptTags) {
          assert.match(attrs, /\btype\s*=\s*["']module["']/i, `${htmlFile} script must use type="module": ${fullTag}`);
          const srcMatch = attrs.match(/\bsrc\s*=\s*["']([^"']+)["']/i);
          assert.ok(srcMatch, `${htmlFile} script must have an external src attribute: ${fullTag}`);
          assert.equal(body.trim(), '', `${htmlFile} must have zero inline script body: ${fullTag}`);
          srcs.push(srcMatch[1]);
        }

        assert.ok(srcs.includes(expectedSrc), `${htmlFile} must load ${expectedSrc}`);
      }
    });

    it('forbids inline on* event attributes in index.html and sidepanel.html', async () => {
      for (const htmlFile of ['index.html', 'sidepanel.html']) {
        const html = await readRepoFile(htmlFile);
        const inlineHandlers = [...html.matchAll(/\s(on[a-z]+\s*=)/gi)];
        assert.equal(
          inlineHandlers.length,
          0,
          `${htmlFile} must have zero inline on* event attributes (found: ${inlineHandlers.map((m) => m[1]).join(', ')})`
        );
      }
    });

    it('declares required root document attributes and target="_blank" rel="noopener noreferrer" on external links', async () => {
      const views = [
        { file: 'index.html', view: 'newtab' },
        { file: 'sidepanel.html', view: 'sidepanel' },
      ];

      for (const { file, view } of views) {
        const html = await readRepoFile(file);
        const htmlTagMatch = html.match(/<html\b([^>]*)>/i);
        assert.ok(htmlTagMatch, `${file} must have an <html> element`);
        const htmlAttrs = htmlTagMatch[1];
        assert.match(htmlAttrs, new RegExp(`\\bdata-view\\s*=\\s*["']${view}["']`, 'i'));
        assert.match(htmlAttrs, /\bdata-mood\s*=\s*["'](?:morning|deep-work|evening)["']/i);
        assert.match(htmlAttrs, /\bdata-theme\s*=\s*["'](?:auto|light|dark)["']/i);
        assert.match(htmlAttrs, /\bdata-focus\s*=\s*["'](?:true|false)["']/i);

        const extLinks = [...html.matchAll(/<a\b([^>]*href\s*=\s*["']https?:\/\/[^"']+["'][^>]*)>/gi)];
        for (const [fullTag, attrs] of extLinks) {
          assert.match(attrs, /\btarget\s*=\s*["']_blank["']/i, `${file} external link missing target="_blank": ${fullTag}`);
          assert.match(attrs, /\brel\s*=\s*["'][^"']*\bnoopener\b[^"']*["']/i, `${file} external link missing noopener: ${fullTag}`);
          assert.match(attrs, /\brel\s*=\s*["'][^"']*\bnoreferrer\b[^"']*["']/i, `${file} external link missing noreferrer: ${fullTag}`);
        }
      }
    });

    it('includes all required <dialog class="gateway-modal"> modals with closedby="any"', async () => {
      const indexHtml = await readRepoFile('index.html');
      const requiredIndexModalIds = [
        'cmd-palette-modal',
        'rss-manager-modal',
        'sync-settings-modal',
        'breathing-modal',
      ];

      const indexDialogs = [...indexHtml.matchAll(/<dialog\b([^>]*)>/gi)];
      assert.ok(indexDialogs.length >= requiredIndexModalIds.length);

      const indexDialogById = new Map();
      for (const [fullTag, attrs] of indexDialogs) {
        assert.match(attrs, /\bclass\s*=\s*["'][^"']*\bgateway-modal\b[^"']*["']/i, `index.html dialog missing gateway-modal class: ${fullTag}`);
        assert.match(attrs, /\bclosedby\s*=\s*["']any["']/i, `index.html dialog missing closedby="any": ${fullTag}`);
        const idMatch = attrs.match(/\bid\s*=\s*["']([^"']+)["']/i);
        if (idMatch) {
          indexDialogById.set(idMatch[1], attrs);
        }
      }

      for (const id of requiredIndexModalIds) {
        assert.ok(indexDialogById.has(id), `index.html missing <dialog class="gateway-modal" id="${id}">`);
      }

      const sidepanelHtml = await readRepoFile('sidepanel.html');
      const spDialogs = [...sidepanelHtml.matchAll(/<dialog\b([^>]*)>/gi)];
      assert.ok(spDialogs.length >= 1, 'sidepanel.html must define context modal <dialog>');
      for (const [fullTag, attrs] of spDialogs) {
        assert.match(attrs, /\bclass\s*=\s*["'][^"']*\bgateway-modal\b[^"']*["']/i, `sidepanel.html dialog missing gateway-modal class: ${fullTag}`);
        assert.match(attrs, /\bclosedby\s*=\s*["']any["']/i, `sidepanel.html dialog missing closedby="any": ${fullTag}`);
      }
    });
  });

  describe('JS Security, XSS & Async/Await Invariants (contracts.md §1)', () => {
    it('forbids eval(), new Function(), DOM HTML injection sinks, and .then()/.catch() across js/*.js and workers', async () => {
      const jsFiles = await listJsFiles();
      assert.ok(jsFiles.includes('js/app.js'));
      assert.ok(jsFiles.includes('js/store.js'));
      assert.ok(jsFiles.includes('service-worker.js'));
      assert.ok(jsFiles.includes('sw-pwa.js'));

      for (const relPath of jsFiles) {
        const src = await readRepoFile(relPath);
        assert.doesNotMatch(src, /\beval\s*\(/, `${relPath} must not call eval()`);
        assert.doesNotMatch(src, /\bnew\s+Function\s*\(/, `${relPath} must not call new Function()`);
        assert.doesNotMatch(
          src,
          /\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/,
          `${relPath} must not use innerHTML, outerHTML, or insertAdjacentHTML`
        );
        assert.doesNotMatch(
          src,
          /\.(?:then|catch)\s*\(/,
          `${relPath} must use async/await with try/catch instead of .then()/.catch()`
        );
        assert.doesNotMatch(src, /chrome\.windows\.query\b/, `${relPath} must not call non-existent chrome.windows.query`);
        assert.doesNotMatch(src, /openPanelOnActionIconClick/, `${relPath} must use openPanelOnActionClick`);
      }
    });

    it('sanitizes external URLs and strips GitHub PAT from exported/Gist payloads', () => {
      assert.equal(sanitizeHttpUrl('https://web.dev/articles/anchor-positioning'), 'https://web.dev/articles/anchor-positioning');
      assert.equal(sanitizeHttpUrl('http://example.com/path?q=1'), 'http://example.com/path?q=1');
      assert.equal(sanitizeHttpUrl('obsidian://open?vault=Notes'), 'obsidian://open?vault=Notes');
      assert.equal(sanitizeHttpUrl('obsidian://open?vault=Notes', false), null);

      for (const dangerous of [
        'javascript:alert(1)',
        'JAVASCRIPT:alert(1)',
        'data:text/html,<script>alert(1)</script>',
        'vbscript:msgbox(1)',
        'file:///etc/passwd',
        'not a valid url',
        '',
      ]) {
        assert.equal(sanitizeHttpUrl(dangerous), null, `Expected null for dangerous/invalid URL: ${dangerous}`);
      }

      const state = createDefaultState(new Date('2026-11-20T09:00:00Z'));
      state.sync.gistId = 'gist_12345';
      state.sync.githubPat = 'github_pat_SENSITIVE_SECRET_VALUE';

      const gistJson = serializeStateForGist(state);
      const cleanJson = exportCleanStateJson(state);
      assert.ok(!gistJson.includes('github_pat_SENSITIVE_SECRET_VALUE'), 'serializeStateForGist must strip githubPat');
      assert.ok(!cleanJson.includes('github_pat_SENSITIVE_SECRET_VALUE'), 'exportCleanStateJson must strip githubPat');
      assert.equal(JSON.parse(gistJson).sync.githubPat, '');
      assert.equal(JSON.parse(cleanJson).sync.githubPat, '');
    });
  });

  describe('Manifest V3, Service Worker & PWA Contracts (contracts.md §1.3, §4.4)', () => {
    it('validates manifest.json MV3 fields, semver, description length, action, side_panel, and icons', async () => {
      const manifest = JSON.parse(await readRepoFile('manifest.json'));

      assert.equal(manifest.manifest_version, 3);
      assert.match(manifest.version, /^\d+\.\d+\.\d+$/, 'version must be valid semver (X.Y.Z)');
      assert.equal(typeof manifest.description, 'string');
      assert.ok(manifest.description.length > 0 && manifest.description.length <= 132, 'description must be 1..132 chars');

      assert.ok(manifest.action && typeof manifest.action === 'object', 'manifest.action must exist');
      assert.equal('default_popup' in manifest.action, false, 'action must not define default_popup when using Side Panel');

      assert.equal(manifest.chrome_url_overrides?.newtab, 'index.html');
      assert.equal(manifest.side_panel?.default_path, 'sidepanel.html');
      assert.equal(manifest.background?.service_worker, 'service-worker.js');
      assert.equal(manifest.background?.type, 'module');

      for (const perm of ['storage', 'sidePanel', 'tabs', 'contextMenus', 'alarms']) {
        assert.ok(manifest.permissions?.includes(perm), `manifest.permissions missing ${perm}`);
      }
      assert.ok(!manifest.host_permissions?.includes('<all_urls>'), 'host_permissions must not use <all_urls>');
      assert.ok(manifest.optional_host_permissions?.includes('https://*/*'), 'optional_host_permissions should allow user-granted HTTPS origins');
      assert.equal(manifest.commands?.['bookmark-active-tab']?.suggested_key?.default, 'Alt+Shift+S');

      for (const size of ['16', '48', '128']) {
        const iconPath = manifest.icons?.[size];
        assert.ok(iconPath, `manifest.icons missing ${size}`);
        const stat = await fs.stat(path.join(ROOT, iconPath));
        assert.ok(stat.isFile() && stat.size > 0, `Icon file missing or empty: ${iconPath}`);
      }
    });

    it('verifies service-worker.js ephemeral MV3 patterns, openPanelOnActionClick, and onMessage return true', async () => {
      const sw = await readRepoFile('service-worker.js');

      assert.match(sw, /setPanelBehavior\(\s*\{\s*openPanelOnActionClick\s*:\s*true\s*\}\s*\)/);
      assert.match(sw, /chrome\.alarms\.create\b/);
      assert.match(sw, /chrome\.contextMenus\.create\b/);
      assert.doesNotMatch(sw, /\b(?:setTimeout|setInterval)\s*\(/, 'service-worker.js must use chrome.alarms, not setTimeout/setInterval');

      const onMessageMatch = sw.match(/chrome\.runtime\.onMessage\.addListener\s*\(([\s\S]*?)\n\}\);/);
      assert.ok(onMessageMatch, 'service-worker.js must register chrome.runtime.onMessage.addListener');
      const onMessageBody = onMessageMatch[1];
      assert.match(onMessageBody, /\(\s*async\s*\(\)\s*=>\s*\{/, 'onMessage listener should wrap async work in an async IIFE');
      assert.match(onMessageBody, /\breturn\s+true\s*;/, 'onMessage listener must synchronously return true');

      for (const msgType of ['SYNC_NOW', 'REFRESH_RSS', 'OPEN_SIDE_PANEL']) {
        assert.ok(onMessageBody.includes(`'${msgType}'`), `onMessage listener must handle ${msgType}`);
      }
    });

    it('verifies pwa-manifest.json and sw-pwa.js precache coverage', async () => {
      const pwaManifest = JSON.parse(await readRepoFile('pwa-manifest.json'));
      assert.equal(pwaManifest.display, 'standalone');
      assert.match(pwaManifest.start_url, /index\.html/);

      const swPwa = await readRepoFile('sw-pwa.js');
      const requiredPrecacheAssets = [
        './index.html',
        './pwa-manifest.json',
        './css/tokens.css',
        './css/layout.css',
        './css/components.css',
        './js/app.js',
        './js/store.js',
        './js/backgrounds.js',
        './js/widgets.js',
        './js/gist-sync.js',
        './js/rss-engine.js',
        './js/wellness.js',
      ];
      for (const asset of requiredPrecacheAssets) {
        assert.ok(swPwa.includes(`'${asset}'`), `sw-pwa.js PRECACHE_URLS missing ${asset}`);
      }
    });
  });

  describe('CSS Design Tokens, Layout & Component Contract (contracts.md §4.2, §4.3)', () => {
    it('defines all required CSS custom properties and circadian selectors in css/tokens.css', async () => {
      const tokensCss = stripCommentsForCssCheck(await readRepoFile('css/tokens.css'));

      const requiredCustomProperties = [
        '--bg-canvas',
        '--bg-surface',
        '--bg-subtle',
        '--bg-wellness',
        '--bg-elevated',
        '--text-primary',
        '--text-secondary',
        '--text-muted',
        '--accent-primary',
        '--accent-primary-hover',
        '--accent-calm',
        '--accent-danger',
        '--accent-warning',
        '--border-subtle',
        '--border-strong',
        '--shadow-card',
        '--shadow-modal',
        '--radius-sm',
        '--radius-md',
        '--radius-lg',
        '--radius-pill',
        '--font-serif',
        '--font-sans',
        '--font-mono',
      ];

      for (const prop of requiredCustomProperties) {
        assert.match(tokensCss, new RegExp(`${prop}\\s*:`), `css/tokens.css missing custom property ${prop}`);
      }

      assert.match(tokensCss, /--transition-theme\s*:/);
      assert.match(tokensCss, /\[data-mood="morning"\]/);
      assert.match(tokensCss, /\[data-mood="deep-work"\]/);
      assert.match(tokensCss, /\[data-mood="evening"\]/);
      assert.match(tokensCss, /\[data-theme="dark"\]/);
      assert.match(tokensCss, /@media\s*\(\s*prefers-color-scheme\s*:\s*dark\s*\)/);
    });

    it('defines all required layout and component classes in css/layout.css and css/components.css', async () => {
      const layoutCss = stripCommentsForCssCheck(await readRepoFile('css/layout.css'));
      const componentsCss = stripCommentsForCssCheck(await readRepoFile('css/components.css'));
      const combinedCss = `${layoutCss}\n${componentsCss}`;

      const requiredLayoutClasses = [
        '.gateway-shell',
        '.gateway-header',
        '.gateway-grid',
        '.sidepanel-shell',
        '.evening-guardian-banner',
        '.discovery-drawer',
        '.discovery-drawer.is-collapsed',
        '.mobile-tab-bar',
      ];

      for (const cls of requiredLayoutClasses) {
        const escaped = cls.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        assert.match(layoutCss, new RegExp(escaped), `css/layout.css missing layout class ${cls}`);
      }

      const requiredComponentClasses = [
        '.card-panel',
        '.wellness-pill',
        '.breathing-orb',
        '.toast-region',
        '.toast-message',
        'dialog.gateway-modal',
        '.card-header',
        '.card-title',
        '.card-badge',
        '.card-body',
        '.card-footer',
        '.btn',
        '.btn-primary',
        '.btn-calm',
        '.btn-ghost',
        '.btn-icon',
        '.btn-remove',
        '.objective-list',
        '.todo-list',
        '.digest-list',
        '.bookmark-list',
      ];

      for (const cls of requiredComponentClasses) {
        const escaped = cls.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        assert.match(combinedCss, new RegExp(escaped), `CSS missing component selector ${cls}`);
      }
    });
  });

  describe('Keyboard Shortcuts & Verification Targets (docs/FEATURES.md §11, §12)', () => {
    it('wires documented keyboard shortcuts in js/app.js', async () => {
      const appJs = await readRepoFile('js/app.js');

      for (const key of ['k', 'o', 't', 'b', 'f', 'm', 'r', 'w', 'u', 'l', 'g']) {
        assert.match(
          appJs,
          new RegExp(`keyLower\\s*===\\s*['"]${key}['"]`),
          `js/app.js missing keyboard shortcut handler for '${key}'`
        );
      }
      assert.match(appJs, /event\.key\s*===\s*['"]Escape['"]/);
      assert.match(appJs, /['"]Space['"]|['"] ['"]/);
      assert.match(appJs, /['"]Enter['"]/);
    });

    it('verifies all verification and build scripts referenced in docs/FEATURES.md §12 exist', async () => {
      for (const relPath of [
        'tests/verify_gateway.mjs',
        'tests/gateway.test.mjs',
        'bridge/sync_gateway_obsidian.py',
        'scripts/build-release.mjs',
      ]) {
        const stat = await fs.stat(path.join(ROOT, relPath));
        assert.ok(stat.isFile() && stat.size > 0, `Expected verification/build file missing: ${relPath}`);
      }
    });
  });
});
