import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  CONTENT_ENRICHMENT_VERSION,
  CREDENTIALS_KEY,
  STORAGE_KEY,
  addBookmark,
  addObjective,
  addSlackItem,
  addTodo,
  clearCompletedTodos,
  createDefaultState,
  estimateReadMinutes,
  exportCleanStateJson,
  extractDomain,
  getStateSnapshot,
  importFullStateJson,
  importSlackDigest,
  loadState,
  mergeStates,
  parseQuickInput,
  promoteBookmarkToTodo,
  promoteSlackToBookmark,
  promoteSlackToTodo,
  removeBookmark,
  removeObjective,
  removeSlackItem,
  removeTodo,
  resetMemoryStoreForTests,
  rolloverDay,
  sanitizeHttpUrl,
  saveState,
  saveSyncCredentials,
  subscribe,
  toggleBookmarkPin,
  toggleObjective,
  toggleTodo,
  updateBookmarkStatus,
  updateObjective,
  updateSyncMetadata,
  updateTodo
} from '../js/store.js';

describe('store.js — Core State, Sanitization, CRUD & Sync Contracts', () => {
  beforeEach(() => {
    resetMemoryStoreForTests();
  });

  describe('sanitizeHttpUrl', () => {
    it('allows http, https, and obsidian (when allowObsidian=true)', () => {
      assert.equal(
        sanitizeHttpUrl('  https://web.dev/articles/anchor-positioning?utm=1  '),
        'https://web.dev/articles/anchor-positioning?utm=1'
      );
      assert.equal(
        sanitizeHttpUrl('http://localhost:8080/health'),
        'http://localhost:8080/health'
      );
      assert.equal(
        sanitizeHttpUrl('obsidian://open?vault=Work&file=2026-12-03'),
        'obsidian://open?vault=Work&file=2026-12-03'
      );
    });

    it('rejects obsidian when allowObsidian=false and rejects dangerous or malformed URLs', () => {
      assert.equal(sanitizeHttpUrl('obsidian://open?vault=Work', false), null);
      assert.equal(sanitizeHttpUrl('javascript:alert(1)'), null);
      assert.equal(sanitizeHttpUrl('JAVASCRIPT:void(0)'), null);
      assert.equal(sanitizeHttpUrl('data:text/html,<script>alert(1)</script>'), null);
      assert.equal(sanitizeHttpUrl('vbscript:msgbox("xss")'), null);
      assert.equal(sanitizeHttpUrl('file:///etc/passwd'), null);
      assert.equal(sanitizeHttpUrl('not a valid url'), null);
      assert.equal(sanitizeHttpUrl('http://'), null);
      assert.equal(sanitizeHttpUrl(''), null);
      assert.equal(sanitizeHttpUrl('   '), null);
      assert.equal(sanitizeHttpUrl(null), null);
      assert.equal(sanitizeHttpUrl(42), null);
    });
  });

  describe('extractDomain, parseQuickInput, estimateReadMinutes, createDefaultState', () => {
    it('extractDomain strips www., handles obsidian:, and returns empty string on invalid input', () => {
      assert.equal(extractDomain('https://www.anthropic.com/engineering'), 'anthropic.com');
      assert.equal(extractDomain('https://WWW.Web.Dev/articles'), 'web.dev');
      assert.equal(extractDomain('obsidian://open?vault=Notes'), 'obsidian');
      assert.equal(extractDomain('not-a-url'), '');
      assert.equal(extractDomain(''), '');
      assert.equal(extractDomain(null), '');
    });

    it('parseQuickInput extracts first http/https URL, trims trailing punctuation, and normalizes #tags', () => {
      const parsed = parseQuickInput(
        'Review PR https://github.com/org/repo/pull/123). #Eng #perf #eng #42'
      );
      assert.equal(parsed.url, 'https://github.com/org/repo/pull/123');
      assert.equal(parsed.urlLabel, 'github.com');
      assert.deepEqual(parsed.tags, ['eng', 'perf']);
      assert.equal(parsed.cleanText, 'Review PR ). #42');

      const balancedParens = parseQuickInput(
        'Read https://en.wikipedia.org/wiki/Closure_(computer_programming)! #cs'
      );
      assert.equal(
        balancedParens.url,
        'https://en.wikipedia.org/wiki/Closure_(computer_programming)'
      );
      assert.equal(balancedParens.urlLabel, 'en.wikipedia.org');
      assert.deepEqual(balancedParens.tags, ['cs']);
      assert.equal(balancedParens.cleanText, 'Read !');

      assert.deepEqual(parseQuickInput(null), {
        cleanText: '',
        url: null,
        urlLabel: null,
        tags: []
      });
    });

    it('estimateReadMinutes computes minutes from word count and topic keywords', () => {
      const longText = Array.from({ length: 450 }, () => 'word').join(' ');
      assert.equal(estimateReadMinutes(longText), 3);
      assert.equal(estimateReadMinutes('Edge Gateway Architecture Deep-Dive'), 8);
      assert.equal(estimateReadMinutes('v4.18 Release Changelog'), 3);
      assert.equal(
        estimateReadMinutes('How modern browsers schedule rendering work across main threads cleanly'),
        6
      );
      assert.equal(estimateReadMinutes('Short note'), 5);
    });

    it('createDefaultState produces a valid GatewayState v1 with expected pre-seeded items', () => {
      const fixedDate = new Date(2026, 10, 19, 9, 30, 0);
      const state = createDefaultState(fixedDate);

      assert.equal(state.schemaVersion, 1);
      assert.equal(state.contentVersion, CONTENT_ENRICHMENT_VERSION);
      assert.equal(state.updatedAt, fixedDate.toISOString());
      assert.equal(state.activeDate, '2026-11-19');
      assert.equal(state.userName, '');
      assert.equal(state.onboardingCompleted, false);
      assert.equal(state.focusTheme, 'Clarity over volume.');
      assert.equal(state.objectives.length, 2);
      assert.equal(state.todos.length, 2);
      assert.equal(state.slackDigest.items.length, 2);
      assert.equal(state.bookmarks.length, 3);
      assert.equal(state.rssSources.length, 10);
      assert.deepEqual(state.archivedLog, []);
      assert.deepEqual(state.tombstones, {});
      assert.equal(state.sync.githubPat, '');
      assert.equal(state.sync.lastSyncStatus, 'local-only');
    });
  });

  describe('Lifecycle: loadState, saveState, getStateSnapshot, subscribe', () => {
    it('loadState initializes defaults and getStateSnapshot returns isolated clones', async () => {
      const loaded = await loadState();
      assert.equal(loaded.schemaVersion, 1);
      assert.equal(loaded.objectives.length, 2);

      loaded.objectives.push({ id: 'mutated', title: 'Should not leak' });
      const snap = getStateSnapshot();
      assert.equal(snap.objectives.length, 2);
    });

    it('saveState respects bumpUpdatedAt=false vs bumpUpdatedAt=true and notifies subscribers', async () => {
      const initial = await loadState();
      const events = [];
      const unsubscribe = subscribe((nextState) => {
        events.push(nextState);
      });

      const pinnedTimestamp = '2026-05-01T12:00:00.000Z';
      const draft = getStateSnapshot();
      draft.focusTheme = 'Steady focus';
      draft.updatedAt = pinnedTimestamp;

      const savedNoBump = await saveState(draft, { bumpUpdatedAt: false });
      assert.equal(savedNoBump.updatedAt, pinnedTimestamp);
      assert.equal(savedNoBump.focusTheme, 'Steady focus');
      assert.equal(events.length, 1);
      assert.equal(events[0].focusTheme, 'Steady focus');

      // Saving an identical snapshot should not re-notify subscribers when timestamp does not change
      await saveState(savedNoBump, { bumpUpdatedAt: false });
      assert.equal(events.length, 1);

      unsubscribe();
      draft.focusTheme = 'After unsubscribe';
      const savedBumped = await saveState(draft);
      assert.notEqual(savedBumped.updatedAt, pinnedTimestamp);
      assert.equal(savedBumped.focusTheme, 'After unsubscribe');
      assert.equal(events.length, 1);
      assert.notEqual(savedBumped.updatedAt, initial.updatedAt);

      assert.throws(() => subscribe('not-a-fn'), TypeError);
    });

    it('uses STORAGE_KEY and CREDENTIALS_KEY constants matching contract', () => {
      assert.equal(STORAGE_KEY, 'calm_gateway_state_v1');
      assert.equal(CREDENTIALS_KEY, 'calm_gateway_credentials_v1');
    });
  });

  describe('mergeStates', () => {
    it('merges items by ID using newer updatedAt and prevents tombstone resurrection', () => {
      const local = createDefaultState(new Date('2026-11-19T10:00:00.000Z'));
      local.updatedAt = '2026-11-19T10:00:00.000Z';
      local.focusTheme = 'Local theme';
      local.sync.githubPat = 'ghp_local_secret';
      local.sync.gistId = 'gist_local';
      local.objectives = [
        {
          id: 'obj_shared',
          title: 'Local older title',
          url: null,
          urlLabel: null,
          completed: false,
          createdAt: '2026-11-19T08:00:00.000Z',
          updatedAt: '2026-11-19T09:00:00.000Z'
        },
        {
          id: 'obj_deleted_remotely',
          title: 'Should be removed by remote tombstone',
          url: null,
          urlLabel: null,
          completed: false,
          createdAt: '2026-11-19T08:00:00.000Z',
          updatedAt: '2026-11-19T09:00:00.000Z'
        },
        {
          id: 'obj_resurrected_newer',
          title: 'Updated after deletion',
          url: null,
          urlLabel: null,
          completed: false,
          createdAt: '2026-11-19T08:00:00.000Z',
          updatedAt: '2026-11-19T12:00:00.000Z'
        }
      ];
      local.archivedLog = [
        { id: 'arch_1', kind: 'todo', text: 'Local archive', date: '2026-11-19', completedAt: '2026-11-19T09:00:00.000Z' }
      ];
      local.rssCache = {
        fetchedAt: '2026-11-19T09:00:00.000Z',
        items: [],
        dismissedUrls: ['https://example.com/dismissed-local']
      };

      const remote = createDefaultState(new Date('2026-11-19T11:00:00.000Z'));
      remote.updatedAt = '2026-11-19T11:00:00.000Z';
      remote.focusTheme = 'Remote newer theme';
      remote.onboardingCompleted = true;
      remote.sync.githubPat = 'ghp_should_never_import';
      remote.sync.gistId = 'gist_remote';
      remote.objectives = [
        {
          id: 'obj_shared',
          title: 'Remote newer title',
          url: null,
          urlLabel: null,
          completed: true,
          createdAt: '2026-11-19T08:00:00.000Z',
          updatedAt: '2026-11-19T10:30:00.000Z'
        },
        {
          id: 'obj_remote_only',
          title: 'Added on remote',
          url: null,
          urlLabel: null,
          completed: false,
          createdAt: '2026-11-19T10:45:00.000Z',
          updatedAt: '2026-11-19T10:45:00.000Z'
        }
      ];
      remote.tombstones = {
        obj_deleted_remotely: '2026-11-19T10:00:00.000Z',
        obj_resurrected_newer: '2026-11-19T10:00:00.000Z'
      };
      remote.archivedLog = [
        { id: 'arch_2', kind: 'objective', text: 'Remote archive', date: '2026-11-19', completedAt: '2026-11-19T10:00:00.000Z' }
      ];
      remote.rssCache = {
        fetchedAt: '2026-11-19T11:00:00.000Z',
        items: [
          {
            id: 'art_1',
            sourceId: 'rss_webdev',
            sourceName: 'web.dev',
            title: 'Dismissed Article',
            url: 'https://example.com/dismissed-local',
            publishedAt: '2026-11-19T10:00:00.000Z',
            estReadMins: 4
          },
          {
            id: 'art_2',
            sourceId: 'rss_webdev',
            sourceName: 'web.dev',
            title: 'Kept Article',
            url: 'https://example.com/kept',
            publishedAt: '2026-11-19T10:30:00.000Z',
            estReadMins: 5
          }
        ],
        dismissedUrls: ['https://example.com/dismissed-remote']
      };

      const merged = mergeStates(local, remote);

      assert.equal(merged.updatedAt, '2026-11-19T11:00:00.000Z');
      assert.equal(merged.focusTheme, 'Remote newer theme');
      assert.equal(merged.onboardingCompleted, true);

      const objIds = merged.objectives.map((o) => o.id);
      assert.ok(objIds.includes('obj_shared'));
      assert.ok(objIds.includes('obj_remote_only'));
      assert.ok(objIds.includes('obj_resurrected_newer'));
      assert.ok(!objIds.includes('obj_deleted_remotely'));

      const shared = merged.objectives.find((o) => o.id === 'obj_shared');
      assert.equal(shared.title, 'Remote newer title');
      assert.equal(shared.completed, true);

      assert.equal(merged.sync.githubPat, 'ghp_local_secret');
      assert.equal(merged.sync.gistId, 'gist_local');

      assert.equal(merged.archivedLog.length, 2);
      assert.deepEqual(
        merged.rssCache.dismissedUrls.sort(),
        ['https://example.com/dismissed-local', 'https://example.com/dismissed-remote']
      );
      assert.deepEqual(
        merged.rssCache.items.map((i) => i.url),
        ['https://example.com/kept']
      );
    });
  });

  describe('Objectives CRUD', () => {
    it('supports addObjective, toggleObjective, updateObjective, and removeObjective', async () => {
      const created = await addObjective('Ship MV3 contract suite https://web.dev/articles/inp');
      assert.ok(created.id.startsWith('obj_'));
      assert.equal(created.title, 'Ship MV3 contract suite');
      assert.equal(created.url, 'https://web.dev/articles/inp');
      assert.equal(created.urlLabel, 'web.dev');
      assert.equal(created.completed, false);

      await assert.rejects(() => addObjective('   '), /Objective title is required/);

      let state = await toggleObjective(created.id);
      let found = state.objectives.find((o) => o.id === created.id);
      assert.equal(found.completed, true);
      assert.equal(found.progress, 100);

      state = await toggleObjective(created.id);
      found = state.objectives.find((o) => o.id === created.id);
      assert.equal(found.completed, false);
      assert.equal(found.progress, 0);

      state = await updateObjective(created.id, {
        title: 'Updated Objective Title',
        url: 'javascript:alert(1)',
        urlLabel: 'Ignored'
      });
      found = state.objectives.find((o) => o.id === created.id);
      assert.equal(found.title, 'Updated Objective Title');
      assert.equal(found.url, null);
      assert.equal(found.urlLabel, null);

      state = await updateObjective(created.id, {
        url: 'https://antigravity.google/blog',
        urlLabel: 'Spec'
      });
      found = state.objectives.find((o) => o.id === created.id);
      assert.equal(found.url, 'https://antigravity.google/blog');
      assert.equal(found.urlLabel, 'Spec');

      state = await removeObjective(created.id);
      assert.equal(state.objectives.some((o) => o.id === created.id), false);
      assert.ok(typeof state.tombstones[created.id] === 'string');
    });
  });

  describe('TODOs CRUD & Day Rollover', () => {
    it('supports addTodo, toggleTodo, updateTodo, removeTodo, and clearCompletedTodos', async () => {
      const todo1 = await addTodo('Audit CSP headers https://developer.chrome.com/docs #Security #mv3');
      const todo2 = await addTodo({ text: 'Write release checklist', tags: ['Release'] });

      assert.ok(todo1.id.startsWith('todo_'));
      assert.equal(todo1.text, 'Audit CSP headers');
      assert.deepEqual(todo1.tags, ['security', 'mv3']);
      assert.equal(todo1.sourceUrl, 'https://developer.chrome.com/docs');
      assert.equal(todo1.sourceLabel, 'developer.chrome.com');
      assert.equal(todo1.completed, false);
      assert.equal(todo1.completedAt, null);

      await assert.rejects(() => addTodo(''), /TODO text is required/);

      let state = await toggleTodo(todo1.id);
      let t1 = state.todos.find((t) => t.id === todo1.id);
      assert.equal(t1.completed, true);
      assert.ok(typeof t1.completedAt === 'string');

      state = await updateTodo(todo2.id, {
        text: 'Write updated release checklist',
        tags: ['#OPS', 'release'],
        sourceUrl: 'https://example.com/runbook'
      });
      const t2 = state.todos.find((t) => t.id === todo2.id);
      assert.equal(t2.text, 'Write updated release checklist');
      assert.deepEqual(t2.tags, ['ops', 'release']);
      assert.equal(t2.sourceUrl, 'https://example.com/runbook');
      assert.equal(t2.sourceLabel, 'example.com');

      // Clear completed archives todo1 and records tombstone, keeps incomplete todo2
      state = await clearCompletedTodos();
      assert.equal(state.todos.some((t) => t.id === todo1.id), false);
      assert.equal(state.todos.some((t) => t.id === todo2.id), true);
      assert.ok(state.archivedLog.some((a) => a.id === todo1.id && a.kind === 'todo'));
      assert.ok(typeof state.tombstones[todo1.id] === 'string');

      state = await removeTodo(todo2.id);
      assert.equal(state.todos.some((t) => t.id === todo2.id), false);
      assert.ok(typeof state.tombstones[todo2.id] === 'string');
    });

    it('rolloverDay archives completed objectives and todos, carries over incomplete items, and resets daily wellness', async () => {
      const doneObj = await addObjective('Completed objective');
      const openObj = await addObjective('Carry-over objective');
      await toggleObjective(doneObj.id);

      const doneTodo = await addTodo('Completed task');
      const openTodo = await addTodo('Carry-over task');
      await toggleTodo(doneTodo.id);

      const stateBefore = getStateSnapshot();
      stateBefore.wellness.breaksToday = 4;
      await saveState(stateBefore);

      const result = await rolloverDay('2026-12-04');
      assert.equal(result.completedObjectives, 1);
      assert.equal(result.completedTodos, 1);
      // 2 seeded incomplete todos + 1 newly added openTodo = 3
      assert.equal(result.carriedOverTodos, 3);
      assert.equal(result.state.activeDate, '2026-12-04');
      assert.equal(result.state.wellness.breaksToday, 0);

      assert.equal(result.state.objectives.some((o) => o.id === doneObj.id), false);
      assert.equal(result.state.objectives.some((o) => o.id === openObj.id), true);
      assert.equal(result.state.todos.some((t) => t.id === doneTodo.id), false);
      assert.equal(result.state.todos.some((t) => t.id === openTodo.id), true);

      assert.ok(result.state.archivedLog.some((e) => e.id === doneObj.id && e.kind === 'objective'));
      assert.ok(result.state.archivedLog.some((e) => e.id === doneTodo.id && e.kind === 'todo'));
      assert.ok(typeof result.state.tombstones[doneObj.id] === 'string');
      assert.ok(typeof result.state.tombstones[doneTodo.id] === 'string');
    });
  });

  describe('Slack Digest & Cross-Panel Bridges', () => {
    it('supports addSlackItem, promoteSlackToTodo, promoteSlackToBookmark, removeSlackItem, and importSlackDigest with tombstones', async () => {
      await assert.rejects(() => addSlackItem({ channel: 'eng' }), /headline or summary is required/);

      const slackWithObsidian = await addSlackItem({
        channel: 'platform',
        badge: 'Decision',
        headline: 'Adopt native dialog',
        summary: 'Zero external modal dependencies.',
        url: 'obsidian://open?vault=Eng&file=DialogRFC'
      });
      assert.ok(slackWithObsidian.id.startsWith('slack_'));
      assert.equal(slackWithObsidian.channel, '#platform');
      assert.equal(slackWithObsidian.url, 'obsidian://open?vault=Eng&file=DialogRFC');

      const slackNoUrl = await addSlackItem({
        channel: '#alerts',
        headline: 'Latency note',
        summary: 'No URL attached'
      });

      const promotedTodo = await promoteSlackToTodo(slackWithObsidian.id);
      assert.ok(promotedTodo);
      assert.equal(promotedTodo.text, 'Follow up: Adopt native dialog');
      assert.deepEqual(promotedTodo.tags, ['platform']);
      assert.equal(promotedTodo.sourceUrl, 'obsidian://open?vault=Eng&file=DialogRFC');
      assert.equal(promotedTodo.sourceLabel, '#platform');

      assert.equal(await promoteSlackToTodo('nonexistent_id'), null);

      const promotedBookmark = await promoteSlackToBookmark(slackWithObsidian.id);
      assert.ok(promotedBookmark);
      assert.equal(promotedBookmark.title, 'Adopt native dialog');
      assert.equal(promotedBookmark.domain, 'obsidian');
      assert.deepEqual(promotedBookmark.tags, ['platform']);

      assert.equal(await promoteSlackToBookmark(slackNoUrl.id), null);
      assert.equal(await promoteSlackToBookmark('nonexistent_id'), null);

      let state = await removeSlackItem(slackNoUrl.id);
      assert.equal(state.slackDigest.items.some((i) => i.id === slackNoUrl.id), false);
      assert.ok(typeof state.tombstones[slackNoUrl.id] === 'string');

      // Importing a digest must honor tombstones and keep deleted item out
      state = await importSlackDigest({
        date: '2026-12-03',
        deliveredAt: '10:30 UTC',
        items: [
          {
            id: slackNoUrl.id,
            channel: '#alerts',
            headline: 'Should stay deleted',
            updatedAt: '2026-01-01T00:00:00.000Z'
          },
          {
            id: 'slack_ext_new',
            channel: 'release',
            badge: 'Release',
            headline: 'v4.19 shipped',
            summary: 'All checks green.',
            url: 'https://web.dev/blog'
          }
        ]
      });

      assert.equal(state.slackDigest.date, '2026-12-03');
      assert.equal(state.slackDigest.deliveredAt, '10:30 UTC');
      assert.equal(state.slackDigest.items.some((i) => i.id === slackNoUrl.id), false);
      assert.equal(state.slackDigest.items.some((i) => i.id === 'slack_ext_new'), true);
    });
  });

  describe('Bookmarks CRUD', () => {
    it('supports addBookmark, deduplication, updateBookmarkStatus, toggleBookmarkPin, promoteBookmarkToTodo, and removeBookmark', async () => {
      assert.equal(await addBookmark('javascript:alert(1)'), null);
      assert.equal(await addBookmark('not-a-url'), null);

      const bm = await addBookmark({
        url: 'https://developer.mozilla.org/en-US/docs/Web/CSS',
        title: 'MDN CSS Reference',
        tags: ['CSS', 'Web'],
        estReadMins: 9,
        pinned: false
      });
      assert.ok(bm);
      assert.ok(bm.id.startsWith('bm_'));
      assert.equal(bm.domain, 'developer.mozilla.org');
      assert.deepEqual(bm.tags, ['css', 'web']);
      assert.equal(bm.status, 'inbox');
      assert.equal(bm.pinned, false);
      assert.equal(bm.estReadMins, 9);

      // Archive then re-add same URL -> deduplicates, merges tags, restores inbox
      let state = await updateBookmarkStatus(bm.id, 'archived');
      assert.equal(state.bookmarks.find((b) => b.id === bm.id).status, 'archived');

      // Invalid status ignored
      state = await updateBookmarkStatus(bm.id, 'deleted');
      assert.equal(state.bookmarks.find((b) => b.id === bm.id).status, 'archived');

      const deduped = await addBookmark({
        url: 'https://developer.mozilla.org/en-US/docs/Web/CSS',
        title: 'MDN CSS Reference',
        tags: ['reference'],
        pinned: true
      });
      assert.equal(deduped.id, bm.id);
      assert.equal(deduped.status, 'inbox');
      assert.equal(deduped.pinned, true);
      assert.deepEqual(deduped.tags, ['css', 'web', 'reference']);

      state = await toggleBookmarkPin(bm.id);
      assert.equal(state.bookmarks.find((b) => b.id === bm.id).pinned, false);

      const todo = await promoteBookmarkToTodo(bm.id);
      assert.ok(todo);
      assert.equal(todo.text, 'Read: MDN CSS Reference');
      assert.equal(todo.sourceUrl, 'https://developer.mozilla.org/en-US/docs/Web/CSS');
      assert.equal(todo.sourceLabel, 'developer.mozilla.org');
      assert.deepEqual(todo.tags, ['css', 'web', 'reference']);

      assert.equal(await promoteBookmarkToTodo('missing_bm'), null);

      state = await removeBookmark(bm.id);
      assert.equal(state.bookmarks.some((b) => b.id === bm.id), false);
      assert.ok(typeof state.tombstones[bm.id] === 'string');
    });
  });

  describe('Credentials & Backup', () => {
    it('saveSyncCredentials and updateSyncMetadata preserve updatedAt and update sync state safely', async () => {
      const initial = await loadState();
      const savedCreds = await saveSyncCredentials({
        gistId: '  gist_abc123  ',
        githubPat: '  ghp_secret_token_value  '
      });

      assert.equal(savedCreds.updatedAt, initial.updatedAt);
      assert.equal(savedCreds.sync.gistId, 'gist_abc123');
      assert.equal(savedCreds.sync.githubPat, 'ghp_secret_token_value');

      const metaUpdated = await updateSyncMetadata({
        lastSyncedAt: '2026-12-03T12:00:00.000Z',
        lastSyncStatus: 'synced',
        lastSyncError: null,
        gistId: 'gist_xyz789'
      });
      assert.equal(metaUpdated.updatedAt, initial.updatedAt);
      assert.equal(metaUpdated.sync.lastSyncedAt, '2026-12-03T12:00:00.000Z');
      assert.equal(metaUpdated.sync.lastSyncStatus, 'synced');
      assert.equal(metaUpdated.sync.gistId, 'gist_xyz789');

      // Clearing PAT resets status to local-only
      const cleared = await saveSyncCredentials({ gistId: 'gist_xyz789', githubPat: '' });
      assert.equal(cleared.sync.githubPat, '');
      assert.equal(cleared.sync.lastSyncStatus, 'local-only');
    });

    it('exportCleanStateJson strips githubPat and importFullStateJson restores state while preserving local PAT', async () => {
      await saveSyncCredentials({
        gistId: 'gist_local_123',
        githubPat: 'ghp_must_never_export'
      });
      const current = getStateSnapshot();
      const exportedJson = exportCleanStateJson(current);
      const parsedExport = JSON.parse(exportedJson);

      assert.equal(parsedExport.sync.githubPat, '');
      assert.equal(parsedExport.sync.gistId, 'gist_local_123');
      assert.equal(exportedJson.includes('ghp_must_never_export'), false);

      parsedExport.focusTheme = 'Restored from clean backup';
      parsedExport.userName = 'Ada';

      const imported = await importFullStateJson(JSON.stringify(parsedExport));
      assert.equal(imported.focusTheme, 'Restored from clean backup');
      assert.equal(imported.userName, 'Ada');
      assert.equal(imported.sync.githubPat, 'ghp_must_never_export');
      assert.equal(imported.sync.gistId, 'gist_local_123');

      await assert.rejects(
        () => importFullStateJson(JSON.stringify({ schemaVersion: 99 })),
        /Unsupported or invalid GatewayState schemaVersion/
      );
      await assert.rejects(
        () => importFullStateJson('not json'),
        SyntaxError
      );
    });
  });
});
