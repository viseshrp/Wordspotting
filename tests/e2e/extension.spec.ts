import { test, expect } from './fixtures';
import type { Worker } from '@playwright/test';

async function waitForSettingsInit(serviceWorker: Worker) {
  await serviceWorker.evaluate(async () => {
    await new Promise<void>((resolve) => {
      const poll = () => chrome.storage.sync.get('wordspotting_settings_version', (items) => {
        if (typeof items.wordspotting_settings_version === 'number') {
          resolve();
          return;
        }
        setTimeout(poll, 100);
      });
      poll();
    });
  });
}

test('smoke: public runtime APIs are operational', async ({ serviceWorker }) => {
  await waitForSettingsInit(serviceWorker);

  const result = await serviceWorker.evaluate(async () => {
    const testSettings = {
      wordspotting_website_list: ['*example.com*'],
      wordspotting_word_list: ['example'],
      wordspotting_extension_on: true,
      wordspotting_notifications_on: true
    };

    await new Promise<void>((resolve) => {
      chrome.storage.sync.set(testSettings, () => resolve());
    });

    const stored = await new Promise<Record<string, unknown>>((resolve) => {
      chrome.storage.sync.get(Object.keys(testSettings), (items) => {
        resolve(items as Record<string, unknown>);
      });
    });

    const tab = await chrome.tabs.create({ url: 'https://example.com', active: true });
    const tabId = tab.id;
    if (typeof tabId !== 'number') {
      throw new Error('Tab ID is missing');
    }

    await new Promise((resolve) => {
      const waitForComplete = () => chrome.tabs.get(tabId, (info) => {
        if (info?.status === 'complete') {
          resolve(undefined);
        } else {
          setTimeout(waitForComplete, 100);
        }
      });
      waitForComplete();
    });

    const [{ result: title }] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => document.title,
    });

    await chrome.tabs.remove(tabId);

    return {
      storedKeyCount: Object.keys(stored).length,
      hasSettings: Boolean(stored.wordspotting_extension_on) && Boolean(stored.wordspotting_notifications_on),
      pageTitle: typeof title === 'string' ? title : ''
    };
  });

  expect(result.storedKeyCount).toBeGreaterThan(0);
  expect(result.hasSettings).toBe(true);
  expect(result.pageTitle.length).toBeGreaterThan(0);
});

test('keyword detection activates for pre-existing tab after settings update', async ({ serviceWorker }) => {
  await waitForSettingsInit(serviceWorker);

  const result = await serviceWorker.evaluate(async () => {
    // Start from a disabled/unlisted state so the tab loads without injected content.
    await chrome.storage.sync.set({
      wordspotting_website_list: [],
      wordspotting_word_list: [],
      wordspotting_extension_on: true,
      wordspotting_notifications_on: false,
      wordspotting_highlight_on: false
    });

    const tab = await chrome.tabs.create({ url: 'https://example.com', active: true });
    const tabId = tab.id;
    if (typeof tabId !== 'number') {
      throw new Error('Tab ID is missing');
    }

    await new Promise<void>((resolve) => {
      const waitForComplete = () => chrome.tabs.get(tabId, (info) => {
        if (info?.status === 'complete') {
          resolve();
        } else {
          setTimeout(waitForComplete, 100);
        }
      });
      waitForComplete();
    });

    const getWordState = async (id: number) => {
      const messageState = await new Promise<{ err: string | null; hasWords: boolean }>((resolve) => {
        chrome.tabs.sendMessage(id, { from: 'popup', subject: 'word_list_request' }, (resp) => {
          resolve({
            err: chrome.runtime.lastError?.message || null,
            hasWords: Array.isArray(resp?.word_list) && resp.word_list.length > 0
          });
        });
      });

      const badgeText = await chrome.action.getBadgeText({ tabId: id });
      return { ...messageState, badgeText };
    };

    const waitForWordsAndBadge = async (id: number, timeoutMs = 8000) => {
      const started = Date.now();
      while (Date.now() - started < timeoutMs) {
        const state = await getWordState(id);
        // The popup can read matching words before the background scan updates the badge.
        if (!state.err && state.hasWords && Number(state.badgeText) >= 1) {
          return state;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return getWordState(id);
    };

    const before = await getWordState(tabId);

    // Update settings while tab is already open; background should inject and trigger re-scan.
    await chrome.storage.sync.set({
      wordspotting_website_list: ['*example.com*'],
      wordspotting_word_list: ['example'],
      wordspotting_extension_on: true
    });

    const after = await waitForWordsAndBadge(tabId);

    await chrome.tabs.remove(tabId);
    return { before, after };
  });

  expect(result.before.err).toContain('Receiving end does not exist');
  expect(result.before.hasWords).toBe(false);
  expect(result.after.err).toBeNull();
  expect(result.after.hasWords).toBe(true);
  expect(Number(result.after.badgeText)).toBeGreaterThanOrEqual(1);
});

test('highlight mode keeps keyword detection active after settings update', async ({ serviceWorker }) => {
  await waitForSettingsInit(serviceWorker);

  const result = await serviceWorker.evaluate(async () => {
    await chrome.storage.sync.set({
      wordspotting_website_list: [],
      wordspotting_word_list: [],
      wordspotting_extension_on: true,
      wordspotting_notifications_on: false,
      wordspotting_highlight_on: false,
      wordspotting_highlight_color: '#FFFF00'
    });

    const tab = await chrome.tabs.create({ url: 'https://example.com', active: true });
    const tabId = tab.id;
    if (typeof tabId !== 'number') {
      throw new Error('Tab ID is missing');
    }

    await new Promise<void>((resolve) => {
      const waitForComplete = () => chrome.tabs.get(tabId, (info) => {
        if (info?.status === 'complete') {
          resolve();
        } else {
          setTimeout(waitForComplete, 100);
        }
      });
      waitForComplete();
    });

    const getWordState = async (id: number) => {
      const messageState = await new Promise<{ err: string | null; hasWords: boolean }>((resolve) => {
        chrome.tabs.sendMessage(id, { from: 'popup', subject: 'word_list_request' }, (resp) => {
          resolve({
            err: chrome.runtime.lastError?.message || null,
            hasWords: Array.isArray(resp?.word_list) && resp.word_list.length > 0
          });
        });
      });
      return messageState;
    };

    const waitForWordDetection = async (id: number, timeoutMs = 8000) => {
      const started = Date.now();
      while (Date.now() - started < timeoutMs) {
        const state = await getWordState(id);
        if (!state.err && state.hasWords) {
          return state;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return getWordState(id);
    };

    const getHighlightState = async (id: number) => {
      const [inPage] = await chrome.scripting.executeScript({
        target: { tabId: id },
        func: () => {
          // Validate user-visible highlight behavior (painted ranges), not just
          // keyword detection or badge updates. This catches regressions where
          // scanning still works but highlight application silently fails.
          const supportsHighlights = typeof CSS !== 'undefined' && 'highlights' in CSS;
          if (!supportsHighlights) {
            return {
              supportsHighlights: false,
              hasHighlightStyle: false,
              rangeCount: 0
            };
          }

          const hasHighlightStyle = Array.from(document.querySelectorAll('style')).some(
            (style) => (style.textContent || '').includes('::highlight(wordspotting-match)')
          );
          const entry = CSS.highlights.get('wordspotting-match');
          const rangeCount = entry && typeof (entry as { size?: unknown }).size === 'number'
            ? ((entry as { size: number }).size)
            : 0;

          return {
            supportsHighlights: true,
            hasHighlightStyle,
            rangeCount
          };
        }
      });

      return inPage?.result as {
        supportsHighlights: boolean;
        hasHighlightStyle: boolean;
        rangeCount: number;
      };
    };

    const waitForHighlightApplied = async (id: number, timeoutMs = 8000) => {
      const started = Date.now();
      while (Date.now() - started < timeoutMs) {
        const state = await getHighlightState(id);
        // Require both style injection and at least one range to avoid false
        // positives from partial setup.
        if (state.supportsHighlights && state.hasHighlightStyle && state.rangeCount > 0) {
          return state;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return getHighlightState(id);
    };

    await chrome.storage.sync.set({
      wordspotting_website_list: ['*example.com*'],
      wordspotting_word_list: ['example'],
      wordspotting_extension_on: true,
      wordspotting_highlight_on: true,
      wordspotting_highlight_color: '#00FF00'
    });

    const afterWord = await waitForWordDetection(tabId);
    const afterHighlight = await waitForHighlightApplied(tabId);
    await chrome.tabs.remove(tabId);
    return { afterWord, afterHighlight };
  });

  expect(result.afterWord.err).toBeNull();
  expect(result.afterWord.hasWords).toBe(true);
  expect(result.afterHighlight.supportsHighlights).toBe(true);
  expect(result.afterHighlight.hasHighlightStyle).toBe(true);
  expect(result.afterHighlight.rangeCount).toBeGreaterThan(0);
});
