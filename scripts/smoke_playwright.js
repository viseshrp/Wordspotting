/**
 * Playwright-based smoke test:
 * - Loads the extension in headless Chromium
 * - Opens a tab on example.com with the extension enabled
 * - Waits for the content script to trigger a badge update
 * - Confirms badge text and that notifications.create is called
 */
const path = require("node:path");
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const { chromium } = require("playwright-chromium");

async function main() {
    const useXvfb = process.platform === "linux" && !process.env.DISPLAY;
    const displaySession = useXvfb ? await startXvfb() : null;
    const headless = false; // Extensions require headful; Xvfb handles CI.
    const extensionPath = path.resolve(__dirname, "../dist");
    if (!fs.existsSync(path.join(extensionPath, "manifest.json"))) {
        throw new Error("manifest.json not found in dist; run 'npm run build' first");
    }

    const context = await chromium.launchPersistentContext("", {
        headless,
        env: {
            ...process.env,
            ...(displaySession ? { DISPLAY: displaySession.display } : {})
        },
        args: [
            `--disable-extensions-except=${extensionPath}`,
            `--load-extension=${extensionPath}`,
            ...(headless ? ["--headless=new"] : [])
        ]
    });

    const serviceWorker = await waitForServiceWorker(context);

    // Trigger badge and notification via a real tab + injected message
    const { badgeText, notificationCount, debug } = await serviceWorker.evaluate(async () => {
        let count = 0;
        const original = chrome.notifications.create;
        chrome.notifications.create = (...args) => {
            count += 1;
            return original.apply(chrome.notifications, args);
        };

        const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const setStorage = (items) =>
            new Promise((resolve, reject) => {
                chrome.storage.sync.set(items, () => {
                    if (chrome.runtime.lastError) {
                        reject(chrome.runtime.lastError);
                    } else {
                        resolve();
                    }
                });
            });
        const getStorage = (keys) =>
            new Promise((resolve) => chrome.storage.sync.get(keys, resolve));
        const createTab = (url) =>
            new Promise((resolve) => chrome.tabs.create({ url, active: true }, resolve));
        const waitForComplete = (tabId, timeoutMs = 15000) =>
            new Promise((resolve) => {
                const timeout = setTimeout(() => {
                    chrome.tabs.onUpdated.removeListener(onUpdated);
                    resolve();
                }, timeoutMs);
                const onUpdated = (updatedTabId, changeInfo) => {
                    if (updatedTabId === tabId && changeInfo.status === "complete") {
                        clearTimeout(timeout);
                        chrome.tabs.onUpdated.removeListener(onUpdated);
                        resolve();
                    }
                };
                chrome.tabs.onUpdated.addListener(onUpdated);
            });
        const getBadgeText = (tabId) =>
            new Promise((resolve) => chrome.action.getBadgeText({ tabId }, resolve));
        const removeTab = (tabId) =>
            new Promise((resolve) => chrome.tabs.remove(tabId, () => resolve()));
        const sendWordFound = (tabId, payload) =>
            new Promise((resolve, reject) => {
                chrome.scripting.executeScript(
                    {
                        target: { tabId },
                        func: (message) =>
                            new Promise((innerResolve) =>
                                chrome.runtime.sendMessage(message, innerResolve)
                            ),
                        args: [payload]
                    },
                    (results) => {
                        if (chrome.runtime.lastError) {
                            reject(chrome.runtime.lastError);
                        } else {
                            resolve(results?.[0]?.result);
                        }
                    }
                );
            });

        await setStorage({
            wordspotting_website_list: ["*example.com*"],
            wordspotting_extension_on: true,
            wordspotting_notifications_on: true,
            wordspotting_word_list: ["example", "domain"]
        });
        await sleep(250);

        const tab = await createTab("https://example.com");
        await waitForComplete(tab.id);
        const tabInfo = await new Promise((resolve) => chrome.tabs.get(tab.id, resolve));
        const stored = await getStorage([
            "wordspotting_extension_on",
            "wordspotting_website_list"
        ]);

        let ack = null;
        for (let attempt = 0; attempt < 10; attempt += 1) {
            ack = await sendWordFound(tab.id, { wordfound: true, keyword_count: 2 });
            if (ack?.ack === "gotcha") break;
            await sleep(250);
        }

        const expectedBadge = "2";
        let text = "";
        for (let i = 0; i < 20; i += 1) {
            text = await getBadgeText(tab.id);
            if (text === expectedBadge) break;
            await sleep(250);
        }

        await removeTab(tab.id);
        return {
            badgeText: text,
            notificationCount: count,
            debug: {
                ack,
                stored,
                tabUrl: tabInfo?.url,
                badgeText: text
            }
        };
    });

    await context.close();
    if (displaySession) {
        displaySession.stop();
    }

    if (badgeText !== "2") {
        console.error("Badge debug info:", debug);
        throw new Error(`Badge text mismatch: expected "2" got "${badgeText}"`);
    }
    if (notificationCount < 1) {
        console.error("Notification debug info:", debug);
        throw new Error("Notification was not fired");
    }

    console.log("Playwright smoke passed: badge and notification paths exercised.");
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});

async function waitForServiceWorker(context, timeout = 15000) {
    const end = Date.now() + timeout;

    // Poll existing workers in case registration is slow.
    while (Date.now() < end) {
        const [existing] = context.serviceWorkers();
        if (existing) return existing;
        try {
            const sw = await context.waitForEvent("serviceworker", { timeout: 500 });
            if (sw) return sw;
        } catch {
            // continue polling
        }
    }

    throw new Error(`Service worker not registered within ${timeout}ms`);
}

function startXvfb() {
    return new Promise((resolve, reject) => {
        const display = ":99";
        const xvfb = spawn("Xvfb", [display, "-screen", "0", "1280x720x24", "-nolisten", "tcp"], {
            stdio: "ignore",
            detached: true
        });
        xvfb.unref();

        const readyTimer = setTimeout(() => {
            resolve({
                display,
                stop: () => {
                    try {
                        process.kill(-xvfb.pid);
                    } catch {
                        // ignore
                    }
                }
            });
        }, 300);

        xvfb.once("error", (err) => {
            clearTimeout(readyTimer);
            reject(err);
        });
    });
}
