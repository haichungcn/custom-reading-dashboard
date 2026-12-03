import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  addObjective,
  createDefaultState,
  dismissRssArticle,
  loadState,
  resetMemoryStoreForTests,
  saveSyncCredentials,
  updateRssCache
} from '../js/store.js';

import {
  GIST_FILENAME,
  createPrivateGist,
  pullFromGist,
  pushToGist,
  serializeStateForGist,
  syncWithGist
} from '../js/gist-sync.js';

import {
  RSS_CACHE_TTL_MS,
  getCuratedFallbackArticles,
  parseFeedXml,
  refreshRssFeeds
} from '../js/rss-engine.js';

import {
  CALM_QUOTES,
  WELLNESS_PROMPTS,
  computeCircadianMood,
  getActiveWellnessPrompt,
  getBreathingPhaseAtElapsedMs,
  getGreetingData,
  recordBreakTaken
} from '../js/wellness.js';

function createMockResponse({ ok = true, status = 200, jsonBody = null, textBody = '', headers = {} }) {
  const headerMap = new Map(
    Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value])
  );
  return {
    ok,
    status,
    headers: {
      get(name) {
        return headerMap.get(String(name).toLowerCase()) ?? null;
      }
    },
    async json() {
      return jsonBody;
    },
    async text() {
      if (textBody) return textBody;
      return jsonBody !== null ? JSON.stringify(jsonBody) : '';
    }
  };
}

describe('js/gist-sync.js — Conflict-safe Private GitHub Gist Sync', () => {
  beforeEach(() => {
    resetMemoryStoreForTests();
  });

  it('exports GIST_FILENAME as gateway-state.json', () => {
    assert.equal(GIST_FILENAME, 'gateway-state.json');
  });

  it('serializeStateForGist strips sync.githubPat without mutating input state', () => {
    const state = createDefaultState(new Date('2026-11-19T08:00:00.000Z'));
    state.sync.gistId = 'abcdef1234567890';
    state.sync.githubPat = 'ghp_secret_pat_value_12345';

    const serialized = serializeStateForGist(state);
    assert.equal(serialized.includes('ghp_secret_pat_value_12345'), false);

    const parsed = JSON.parse(serialized);
    assert.equal(parsed.sync.githubPat, '');
    assert.equal(parsed.sync.gistId, 'abcdef1234567890');
    assert.equal(parsed.schemaVersion, 1);
    assert.equal(state.sync.githubPat, 'ghp_secret_pat_value_12345');
  });

  it('createPrivateGist sends required GitHub API headers, private payload, and strips PAT', async () => {
    const calls = [];
    const mockFetch = async (url, init) => {
      calls.push({ url, init });
      return createMockResponse({
        ok: true,
        status: 201,
        jsonBody: {
          id: '0123456789abcdef',
          html_url: 'https://gist.github.com/user/0123456789abcdef',
          updated_at: '2026-11-19T09:15:00.000Z'
        }
      });
    };

    const state = createDefaultState();
    state.sync.githubPat = 'ghp_create_secret_token';

    const result = await createPrivateGist('ghp_create_secret_token', state, mockFetch);

    assert.equal(result.gistId, '0123456789abcdef');
    assert.equal(result.htmlUrl, 'https://gist.github.com/user/0123456789abcdef');
    assert.equal(result.updatedAt, '2026-11-19T09:15:00.000Z');

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://api.github.com/gists');
    assert.equal(calls[0].init.method, 'POST');
    assert.equal(calls[0].init.headers.Accept, 'application/vnd.github+json');
    assert.equal(calls[0].init.headers.Authorization, 'Bearer ghp_create_secret_token');
    assert.equal(calls[0].init.headers['X-GitHub-Api-Version'], '2022-11-28');
    assert.equal(calls[0].init.headers['Content-Type'], 'application/json');

    const body = JSON.parse(calls[0].init.body);
    assert.equal(body.public, false);
    assert.ok(body.files[GIST_FILENAME]);
    assert.equal(body.files[GIST_FILENAME].content.includes('ghp_create_secret_token'), false);
    assert.equal(JSON.parse(body.files[GIST_FILENAME].content).sync.githubPat, '');
  });

  it('createPrivateGist handles error responses and redacts PAT', async () => {
    const mockFetch = async () => createMockResponse({
      ok: false,
      status: 401,
      jsonBody: { message: 'Bad credentials for ghp_secret_leak' }
    });

    await assert.rejects(
      async () => await createPrivateGist('ghp_secret_leak', createDefaultState(), mockFetch),
      (err) => {
        assert.match(err.message, /401/);
        assert.equal(err.message.includes('ghp_secret_leak'), false);
        return true;
      }
    );
  });

  it('pullFromGist sends expected headers, returns parsed remoteState with stripped PAT, and handles 404', async () => {
    const remotePayload = createDefaultState(new Date('2026-11-19T10:00:00.000Z'));
    remotePayload.userName = 'Ada';
    remotePayload.sync.githubPat = 'unexpected_pat_in_gist';

    const calls = [];
    const mockFetch = async (url, init) => {
      calls.push({ url, init });
      return createMockResponse({
        ok: true,
        status: 200,
        headers: { etag: '"abc123etag"' },
        jsonBody: {
          files: {
            [GIST_FILENAME]: {
              content: JSON.stringify(remotePayload),
              truncated: false
            }
          }
        }
      });
    };

    const pulled = await pullFromGist('abcdef1234567890', 'ghp_pull_token', mockFetch);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://api.github.com/gists/abcdef1234567890');
    assert.equal(calls[0].init.method, 'GET');
    assert.equal(calls[0].init.headers.Accept, 'application/vnd.github+json');
    assert.equal(calls[0].init.headers.Authorization, 'Bearer ghp_pull_token');
    assert.equal(calls[0].init.headers['X-GitHub-Api-Version'], '2022-11-28');

    assert.equal(pulled.etag, '"abc123etag"');
    assert.equal(pulled.remoteState.userName, 'Ada');
    assert.equal(pulled.remoteState.sync.githubPat, '');

    const notFoundFetch = async () => createMockResponse({
      ok: false,
      status: 404,
      jsonBody: { message: 'Not Found' }
    });
    await assert.rejects(
      async () => await pullFromGist('abcdef1234567890', 'ghp_pull_token', notFoundFetch),
      /not found \(404\)/i
    );
  });

  it('pushToGist sends PATCH with GitHub headers and handles server error responses', async () => {
    const calls = [];
    const mockFetch = async (url, init) => {
      calls.push({ url, init });
      return createMockResponse({
        ok: true,
        status: 200,
        jsonBody: { updated_at: '2026-11-19T11:22:33.000Z' }
      });
    };

    const state = createDefaultState();
    state.sync.githubPat = 'ghp_push_token';
    const res = await pushToGist('abcdef1234567890', 'ghp_push_token', state, mockFetch);

    assert.equal(res.syncedAt, '2026-11-19T11:22:33.000Z');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://api.github.com/gists/abcdef1234567890');
    assert.equal(calls[0].init.method, 'PATCH');
    assert.equal(calls[0].init.headers.Accept, 'application/vnd.github+json');
    assert.equal(calls[0].init.headers.Authorization, 'Bearer ghp_push_token');
    assert.equal(calls[0].init.headers['X-GitHub-Api-Version'], '2022-11-28');
    assert.equal(calls[0].init.headers['Content-Type'], 'application/json');

    const body = JSON.parse(calls[0].init.body);
    assert.equal(JSON.parse(body.files[GIST_FILENAME].content).sync.githubPat, '');

    const errorFetch = async () => createMockResponse({
      ok: false,
      status: 500,
      jsonBody: { message: 'Internal Server Error' }
    });
    await assert.rejects(
      async () => await pushToGist('abcdef1234567890', 'ghp_push_token', state, errorFetch),
      /GitHub push failed \(500\)/
    );
  });

  it('syncWithGist returns local-only without calling fetch when PAT is absent', async () => {
    let fetchCalled = false;
    const mockFetch = async () => {
      fetchCalled = true;
      return createMockResponse({});
    };

    await loadState();
    const res = await syncWithGist({ fetchImpl: mockFetch });
    assert.equal(res.status, 'local-only');
    assert.equal(res.state.sync.lastSyncStatus, 'local-only');
    assert.equal(fetchCalled, false);
  });

  it('syncWithGist creates a private gist when PAT exists and gistId is empty', async () => {
    await saveSyncCredentials({ gistId: '', githubPat: 'ghp_init_sync_pat' });

    const calls = [];
    const mockFetch = async (url, init) => {
      calls.push({ url, init });
      return createMockResponse({
        ok: true,
        status: 201,
        jsonBody: {
          id: '1122334455667788',
          html_url: 'https://gist.github.com/user/1122334455667788',
          updated_at: '2026-11-19T12:00:00.000Z'
        }
      });
    };

    const res = await syncWithGist({ fetchImpl: mockFetch });
    assert.equal(res.status, 'synced');
    assert.equal(res.state.sync.gistId, '1122334455667788');
    assert.equal(res.state.sync.lastSyncStatus, 'synced');
    assert.equal(res.state.sync.lastSyncedAt, '2026-11-19T12:00:00.000Z');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].init.method, 'POST');
  });

  it('syncWithGist pulls, merges, and pushes when both PAT and gistId exist', async () => {
    await saveSyncCredentials({ gistId: 'aabbccdd11223344', githubPat: 'ghp_twoway_pat' });
    await addObjective('Local Objective Added');

    const remoteState = createDefaultState(new Date('2026-11-19T12:30:00.000Z'));
    remoteState.objectives.push({
      id: 'obj_remote_only',
      title: 'Remote Objective Added',
      url: 'https://web.dev',
      urlLabel: 'web.dev',
      completed: false,
      createdAt: '2026-11-19T12:25:00.000Z',
      updatedAt: '2026-11-19T12:25:00.000Z'
    });

    const calls = [];
    const mockFetch = async (url, init) => {
      calls.push({ url, init });
      if (init.method === 'GET') {
        return createMockResponse({
          ok: true,
          status: 200,
          jsonBody: {
            files: {
              [GIST_FILENAME]: {
                content: JSON.stringify(remoteState),
                truncated: false
              }
            }
          }
        });
      }
      if (init.method === 'PATCH') {
        return createMockResponse({
          ok: true,
          status: 200,
          jsonBody: { updated_at: '2026-11-19T12:35:00.000Z' }
        });
      }
      throw new Error(`Unexpected method ${init.method}`);
    };

    const res = await syncWithGist({ fetchImpl: mockFetch });
    assert.equal(res.status, 'synced');
    assert.equal(res.state.sync.lastSyncStatus, 'synced');
    assert.equal(res.state.sync.lastSyncedAt, '2026-11-19T12:35:00.000Z');
    assert.equal(calls.length, 2);
    assert.equal(calls[0].init.method, 'GET');
    assert.equal(calls[1].init.method, 'PATCH');

    const titles = res.state.objectives.map((o) => o.title);
    assert.ok(titles.includes('Local Objective Added'));
    assert.ok(titles.includes('Remote Objective Added'));

    const pushedBody = JSON.parse(calls[1].init.body);
    const pushedState = JSON.parse(pushedBody.files[GIST_FILENAME].content);
    assert.equal(pushedState.sync.githubPat, '');
    assert.ok(pushedState.objectives.some((o) => o.title === 'Local Objective Added'));
    assert.ok(pushedState.objectives.some((o) => o.title === 'Remote Objective Added'));
  });

  it('syncWithGist returns error status and redacts PAT when fetch fails', async () => {
    await saveSyncCredentials({ gistId: 'aabbccdd11223344', githubPat: 'ghp_fail_secret_999' });

    const failingFetch = async () => {
      throw new Error('ECONNRESET using ghp_fail_secret_999');
    };

    const res = await syncWithGist({ fetchImpl: failingFetch });
    assert.equal(res.status, 'error');
    assert.equal(res.state.sync.lastSyncStatus, 'error');
    assert.ok(res.error);
    assert.equal(res.error.includes('ghp_fail_secret_999'), false);
    assert.equal(res.state.sync.lastSyncError.includes('ghp_fail_secret_999'), false);
  });
});

describe('js/rss-engine.js — RSS 2.0 / Atom 1.0 Parser & Cache Manager', () => {
  beforeEach(() => {
    resetMemoryStoreForTests();
  });

  it('exports RSS_CACHE_TTL_MS as 30 minutes', () => {
    assert.equal(RSS_CACHE_TTL_MS, 30 * 60 * 1000);
  });

  it('parseFeedXml parses RSS 2.0 <item> with CDATA, HTML entities, and rejects unsafe javascript: URLs', () => {
    const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/">
        <channel>
          <title>Engineering Feed</title>
          <item>
            <title><![CDATA[Calm Architecture &amp; Systems &mdash; Part &#x2161;]]></title>
            <link>https://example.com/posts/calm-systems</link>
            <pubDate>Thu, 19 Nov 2026 10:00:00 GMT</pubDate>
            <dc:creator>Ada Lovelace</dc:creator>
            <category>Architecture</category>
            <description><![CDATA[<p>Read &lt;strong&gt;more&lt;/strong&gt; about &ldquo;deep work&rdquo;.</p><script>alert(1)</script>]]></description>
          </item>
          <item>
            <title>Unsafe Script Link</title>
            <link>javascript:alert('xss')</link>
            <guid isPermaLink="false">unsafe-guid-1</guid>
            <pubDate>Thu, 19 Nov 2026 11:00:00 GMT</pubDate>
          </item>
          <item>
            <title>Valid Fallback Guid</title>
            <link>javascript:void(0)</link>
            <guid>https://example.com/posts/valid-guid</guid>
            <pubDate>Thu, 19 Nov 2026 08:00:00 GMT</pubDate>
          </item>
        </channel>
      </rss>`;

    const items = parseFeedXml(rssXml, {
      id: 'rss_eng',
      name: 'Eng Blog',
      siteUrl: 'https://example.com'
    });

    assert.equal(items.length, 2);
    assert.equal(items[0].title, 'Calm Architecture & Systems — Part Ⅱ');
    assert.equal(items[0].url, 'https://example.com/posts/calm-systems');
    assert.equal(items[0].publishedAt, '2026-11-19T10:00:00.000Z');
    assert.equal(items[0].author, 'Ada Lovelace');
    assert.deepEqual(items[0].categories, ['architecture']);
    assert.equal(items[0].summary.includes('alert(1)'), false);
    assert.equal(items[0].summary.includes('<script>'), false);
    assert.ok(items[0].summary.includes('“deep work”'));

    assert.equal(items[1].title, 'Valid Fallback Guid');
    assert.equal(items[1].url, 'https://example.com/posts/valid-guid');
    assert.equal(items.some((item) => item.title === 'Unsafe Script Link'), false);
  });

  it('parseFeedXml parses Atom 1.0 <entry> with <link href>, <published>/<updated>, and <author><name>', () => {
    const atomXml = `<?xml version="1.0" encoding="utf-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>Web Platform Notes</title>
        <entry>
          <title>View Transitions in Practice</title>
          <link rel="self" href="https://web.dev/feed.xml" />
          <link rel="alternate" type="text/html" href="https://web.dev/articles/view-transitions" />
          <published>2026-11-18T14:30:00Z</published>
          <author><name>Web Team</name></author>
          <category term="CSS" />
          <summary>Declarative transitions without JS overhead.</summary>
        </entry>
        <entry>
          <title>Updated Only Entry</title>
          <link href="https://web.dev/articles/popover-api" />
          <updated>2026-11-19T09:00:00Z</updated>
          <content type="html">&lt;p&gt;Top layer popovers.&lt;/p&gt;</content>
        </entry>
      </feed>`;

    const items = parseFeedXml(atomXml, { id: 'rss_webdev', name: 'Web.dev' });

    assert.equal(items.length, 2);
    // Sorted newest first
    assert.equal(items[0].title, 'Updated Only Entry');
    assert.equal(items[0].url, 'https://web.dev/articles/popover-api');
    assert.equal(items[0].publishedAt, '2026-11-19T09:00:00.000Z');
    assert.equal(items[0].summary, 'Top layer popovers.');

    assert.equal(items[1].title, 'View Transitions in Practice');
    assert.equal(items[1].url, 'https://web.dev/articles/view-transitions');
    assert.equal(items[1].publishedAt, '2026-11-18T14:30:00.000Z');
    assert.equal(items[1].author, 'Web Team');
    assert.deepEqual(items[1].categories, ['css']);
  });

  it('getCuratedFallbackArticles respects enabled sources and validates URLs', () => {
    const emptyRes = getCuratedFallbackArticles([]);
    assert.deepEqual(emptyRes, []);

    const disabledRes = getCuratedFallbackArticles([
      { id: 'rss_webdev', name: 'Web.dev', enabled: false }
    ]);
    assert.deepEqual(disabledRes, []);

    const specificRes = getCuratedFallbackArticles([
      { id: 'rss_webdev', name: 'Web.dev', enabled: true }
    ]);
    assert.ok(specificRes.length >= 1);
    assert.ok(specificRes.every((item) => item.sourceId === 'rss_webdev'));
    assert.ok(specificRes.every((item) => item.url.startsWith('https://')));

    const customRes = getCuratedFallbackArticles([
      { id: 'rss_custom_1', name: 'My Custom Feed', enabled: true }
    ]);
    assert.equal(customRes.length, 6);
  });

  it('refreshRssFeeds serves cache within TTL, bypasses on force: true, and filters dismissed URLs', async () => {
    await loadState();
    const freshTimestamp = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    await updateRssCache([
      {
        id: 'rssitem_cached_1',
        sourceId: 'rss_webdev',
        sourceName: 'Web.dev',
        title: 'Cached Article One',
        url: 'https://web.dev/articles/cached-one',
        publishedAt: '2026-11-19T08:00:00.000Z',
        estReadMins: 4
      },
      {
        id: 'rssitem_cached_2',
        sourceId: 'rss_webdev',
        sourceName: 'Web.dev',
        title: 'Cached Article Dismissed',
        url: 'https://web.dev/articles/cached-dismissed',
        publishedAt: '2026-11-19T07:00:00.000Z',
        estReadMins: 5
      }
    ], freshTimestamp);
    await dismissRssArticle('https://web.dev/articles/cached-dismissed');

    let fetchCount = 0;
    const mockFetch = async () => {
      fetchCount += 1;
      const xml = `<rss version="2.0"><channel>
        <item>
          <title>Live Article</title>
          <link>https://web.dev/articles/live-one</link>
          <pubDate>Thu, 19 Nov 2026 12:00:00 GMT</pubDate>
        </item>
        <item>
          <title>Dismissed Live Article</title>
          <link>https://web.dev/articles/cached-dismissed</link>
          <pubDate>Thu, 19 Nov 2026 12:30:00 GMT</pubDate>
        </item>
      </channel></rss>`;
      return createMockResponse({ ok: true, status: 200, textBody: xml });
    };

    const cachedResult = await refreshRssFeeds({ force: false, fetchImpl: mockFetch });
    assert.equal(cachedResult.fromCache, true);
    assert.equal(cachedResult.usedFallback, false);
    assert.equal(fetchCount, 0);
    assert.equal(cachedResult.items.length, 1);
    assert.equal(cachedResult.items[0].url, 'https://web.dev/articles/cached-one');

    const forcedResult = await refreshRssFeeds({ force: true, fetchImpl: mockFetch });
    assert.equal(forcedResult.fromCache, false);
    assert.equal(forcedResult.usedFallback, false);
    assert.ok(fetchCount > 0);
    assert.ok(forcedResult.items.some((item) => item.url === 'https://web.dev/articles/live-one'));
    assert.equal(
      forcedResult.items.some((item) => item.url === 'https://web.dev/articles/cached-dismissed'),
      false
    );
  });

  it('refreshRssFeeds falls back to curated articles when fetch fails', async () => {
    await loadState();
    const failingFetch = async () => {
      throw new Error('Network offline');
    };

    const result = await refreshRssFeeds({ force: true, fetchImpl: failingFetch });
    assert.equal(result.fromCache, false);
    assert.equal(result.usedFallback, true);
    assert.ok(result.items.length >= 1);
    assert.ok(result.items.every((item) => item.url.startsWith('https://')));
  });
});

describe('js/wellness.js — Circadian Mood, Prompts & 4-4-6 Breathing Engine', () => {
  beforeEach(() => {
    resetMemoryStoreForTests();
  });

  it('defines >= 6 WELLNESS_PROMPTS and >= 6 CALM_QUOTES', () => {
    assert.ok(Array.isArray(WELLNESS_PROMPTS));
    assert.ok(WELLNESS_PROMPTS.length >= 6);
    for (const prompt of WELLNESS_PROMPTS) {
      assert.ok(prompt.id && prompt.icon && prompt.title && prompt.instruction);
    }

    assert.ok(Array.isArray(CALM_QUOTES));
    assert.ok(CALM_QUOTES.length >= 6);
    for (const quote of CALM_QUOTES) {
      assert.equal(typeof quote, 'string');
      assert.ok(quote.trim().length > 0);
    }
  });

  it('computeCircadianMood enforces 06:00-09:59, 10:00-17:29, 17:30-05:59 boundaries and overrides', () => {
    const localTime = (hour, minute) => new Date(2026, 10, 19, hour, minute, 0, 0);

    assert.equal(computeCircadianMood(localTime(5, 59)), 'evening');
    assert.equal(computeCircadianMood(localTime(6, 0)), 'morning');
    assert.equal(computeCircadianMood(localTime(9, 59)), 'morning');
    assert.equal(computeCircadianMood(localTime(10, 0)), 'deep-work');
    assert.equal(computeCircadianMood(localTime(17, 29)), 'deep-work');
    assert.equal(computeCircadianMood(localTime(17, 30)), 'evening');
    assert.equal(computeCircadianMood(localTime(23, 59)), 'evening');
    assert.equal(computeCircadianMood(localTime(0, 0)), 'evening');

    assert.equal(computeCircadianMood(localTime(8, 0), 'deep-work'), 'deep-work');
    assert.equal(computeCircadianMood(localTime(14, 0), 'morning'), 'morning');
    assert.equal(computeCircadianMood(localTime(14, 0), 'evening'), 'evening');
    assert.equal(computeCircadianMood(localTime(14, 0), 'auto'), 'deep-work');
  });

  it('getGreetingData formats neutral vs named greetings and sets isEveningWindDown accurately', () => {
    const morningDate = new Date(2026, 10, 19, 8, 30, 0, 0);
    const neutralMorning = getGreetingData(morningDate, '   ');
    assert.equal(neutralMorning.greeting, 'Good morning');
    assert.equal(neutralMorning.mood, 'morning');
    assert.equal(neutralMorning.moodLabel, '🌅 Morning Warmth');
    assert.equal(neutralMorning.isEveningWindDown, false);
    assert.match(neutralMorning.dateLabel, /^Thu, Nov 19 · Week \d+$/);

    const afternoonDate = new Date(2026, 10, 19, 14, 15, 0, 0);
    const namedAfternoon = getGreetingData(afternoonDate, 'Grace');
    assert.equal(namedAfternoon.greeting, 'Good afternoon, Grace');
    assert.equal(namedAfternoon.mood, 'deep-work');
    assert.equal(namedAfternoon.moodLabel, '🧘 Deep Work Flow');
    assert.equal(namedAfternoon.isEveningWindDown, false);

    const eveningDate = new Date(2026, 10, 19, 17, 30, 0, 0);
    const namedEvening = getGreetingData(eveningDate, 'Grace');
    assert.equal(namedEvening.greeting, 'Good evening, Grace');
    assert.equal(namedEvening.mood, 'evening');
    assert.equal(namedEvening.moodLabel, '🍵 Evening Wind-Down');
    assert.equal(namedEvening.isEveningWindDown, true);
  });

  it('getActiveWellnessPrompt rotates prompts and triggers overwork warning after 60+ active minutes', () => {
    const daytimeNow = new Date(2026, 10, 19, 11, 0, 0, 0);
    const start25mAgo = new Date(daytimeNow.getTime() - 25 * 60 * 1000).toISOString();

    const prompt0 = getActiveWellnessPrompt(
      { promptIndex: 0, activeMinutesStart: start25mAgo, moodOverride: 'auto' },
      daytimeNow
    );
    assert.equal(prompt0.id, WELLNESS_PROMPTS[0].id);
    assert.equal(prompt0.activeMinutes, 25);
    assert.equal(prompt0.isOverworkWarning, false);

    const promptWrapped = getActiveWellnessPrompt(
      { promptIndex: WELLNESS_PROMPTS.length + 2, activeMinutesStart: start25mAgo, moodOverride: 'auto' },
      daytimeNow
    );
    assert.equal(promptWrapped.id, WELLNESS_PROMPTS[2].id);

    const start65mAgo = new Date(daytimeNow.getTime() - 65 * 60 * 1000).toISOString();
    const overworkPrompt = getActiveWellnessPrompt(
      { promptIndex: 1, activeMinutesStart: start65mAgo, moodOverride: 'auto' },
      daytimeNow
    );
    assert.equal(overworkPrompt.id, WELLNESS_PROMPTS[1].id);
    assert.equal(overworkPrompt.activeMinutes, 65);
    assert.equal(overworkPrompt.isOverworkWarning, true);
    assert.match(overworkPrompt.title, /\(65m active\)/);
    assert.match(overworkPrompt.instruction, /take a 60s break/);

    const eveningNow = new Date(2026, 10, 19, 18, 0, 0, 0);
    const eveningPrompt = getActiveWellnessPrompt(
      { promptIndex: 0, activeMinutesStart: start25mAgo, moodOverride: 'auto' },
      eveningNow
    );
    assert.equal(eveningPrompt.id, 'evening_wind_down');
    assert.equal(eveningPrompt.isOverworkWarning, true);
  });

  it('recordBreakTaken increments breaksToday, sets lastBreakAt, rotates promptIndex, and resets activeMinutesStart', async () => {
    const initial = await loadState();
    assert.equal(initial.wellness.breaksToday, 0);
    assert.equal(initial.wellness.lastBreakAt, null);
    assert.equal(initial.wellness.promptIndex, 0);

    const breakTime1 = new Date('2026-11-19T10:30:00.000Z');
    const afterFirst = await recordBreakTaken(breakTime1);
    assert.equal(afterFirst.wellness.breaksToday, 1);
    assert.equal(afterFirst.wellness.lastBreakAt, breakTime1.toISOString());
    assert.equal(afterFirst.wellness.activeMinutesStart, breakTime1.toISOString());
    assert.equal(afterFirst.wellness.promptIndex, 1 % WELLNESS_PROMPTS.length);

    const breakTime2 = new Date('2026-11-19T11:45:00.000Z');
    const afterSecond = await recordBreakTaken(breakTime2);
    assert.equal(afterSecond.wellness.breaksToday, 2);
    assert.equal(afterSecond.wellness.lastBreakAt, breakTime2.toISOString());
    assert.equal(afterSecond.wellness.activeMinutesStart, breakTime2.toISOString());
    assert.equal(afterSecond.wellness.promptIndex, 2 % WELLNESS_PROMPTS.length);
  });

  it('getBreathingPhaseAtElapsedMs models the 4-4-6 cycle and completes at >= 60s', () => {
    const inhaleStart = getBreathingPhaseAtElapsedMs(0);
    assert.equal(inhaleStart.done, false);
    assert.equal(inhaleStart.phase, 'inhale');
    assert.equal(inhaleStart.secondsRemainingInPhase, 4);
    assert.equal(inhaleStart.progressRatio, 0);

    const inhaleMid = getBreathingPhaseAtElapsedMs(2500);
    assert.equal(inhaleMid.done, false);
    assert.equal(inhaleMid.phase, 'inhale');
    assert.equal(inhaleMid.secondsRemainingInPhase, 2);

    const holdStart = getBreathingPhaseAtElapsedMs(4000);
    assert.equal(holdStart.done, false);
    assert.equal(holdStart.phase, 'hold');
    assert.equal(holdStart.secondsRemainingInPhase, 4);

    const holdEnd = getBreathingPhaseAtElapsedMs(7999);
    assert.equal(holdEnd.done, false);
    assert.equal(holdEnd.phase, 'hold');
    assert.equal(holdEnd.secondsRemainingInPhase, 1);

    const exhaleStart = getBreathingPhaseAtElapsedMs(8000);
    assert.equal(exhaleStart.done, false);
    assert.equal(exhaleStart.phase, 'exhale');
    assert.equal(exhaleStart.secondsRemainingInPhase, 6);

    const exhaleMid = getBreathingPhaseAtElapsedMs(11500);
    assert.equal(exhaleMid.done, false);
    assert.equal(exhaleMid.phase, 'exhale');
    assert.equal(exhaleMid.secondsRemainingInPhase, 3);

    // Second 14s cycle starts at 14000ms
    const secondCycleInhale = getBreathingPhaseAtElapsedMs(14000);
    assert.equal(secondCycleInhale.done, false);
    assert.equal(secondCycleInhale.phase, 'inhale');
    assert.equal(secondCycleInhale.secondsRemainingInPhase, 4);

    const completeAt60s = getBreathingPhaseAtElapsedMs(60000);
    assert.equal(completeAt60s.done, true);
    assert.equal(completeAt60s.phase, 'complete');
    assert.equal(completeAt60s.secondsRemainingInPhase, 0);
    assert.equal(completeAt60s.progressRatio, 1);

    const completePast60s = getBreathingPhaseAtElapsedMs(75000);
    assert.equal(completePast60s.done, true);
    assert.equal(completePast60s.phase, 'complete');
    assert.equal(completePast60s.progressRatio, 1);
  });
});
