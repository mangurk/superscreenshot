import { DEVICES } from "./devices.js";
import { saveCapture } from "./store.js";

const MAX_CAPTURES = 80;
const CAPTURE_GAP_MS = 550;
const RESTRICTED = /^(chrome|chrome-extension|edge|about|devtools|view-source|brave|opera):/i;
const STORE_HOSTS = /^(https:\/\/chrome\.google\.com\/webstore|https:\/\/chromewebstore\.google\.com)/i;

let session = null;

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll().then(() => {
    chrome.contextMenus.create({
      id: "capture-full",
      title: "Capture full page",
      contexts: ["page", "frame", "action"],
    });
    chrome.contextMenus.create({
      id: "capture-visible",
      title: "Capture visible area",
      contexts: ["page", "frame", "action"],
    });
  });
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  const mode = info.menuItemId === "capture-visible" ? "visible" : "full";
  if (tab?.id != null) void startCapture({ mode, tabId: tab.id });
});

chrome.commands.onCommand.addListener(async (command) => {
  const mode = command === "capture-visible" ? "visible" : "full";
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (tab?.id != null) void startCapture({ mode, tabId: tab.id });
});

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "capture") return;
  port.onMessage.addListener((msg) => {
    if (msg?.type === "CAPTURE") {
      void startCapture({
        mode: msg.mode === "visible" ? "visible" : "full",
        tabId: msg.tabId,
        port,
        deviceId: msg.device,
      });
    } else if (msg?.type === "CANCEL") {
      if (session) session.aborted = true;
    }
  });
  port.onDisconnect.addListener(() => {
    if (session?.port === port) session.port = null;
  });
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === "STATUS") {
    sendResponse(
      session
        ? { capturing: true, progress: session.progress, mode: session.mode }
        : { capturing: false }
    );
    return;
  }
  if (msg?.type === "CANCEL") {
    if (session) session.aborted = true;
    sendResponse({ ok: true });
  }
});

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRestricted(url) {
  if (!url) return true;
  return RESTRICTED.test(url) || STORE_HOSTS.test(url);
}

function restrictedMessage(url) {
  if (!url) return "This tab can't be captured.";
  if (url.startsWith("file:")) {
    return "Local files need extra permission. Open chrome://extensions, find SuperScreenshot, and enable “Allow access to file URLs”.";
  }
  return "Chrome pages, the Web Store, and other protected tabs can't be captured. Open a regular website and try again.";
}

function slug(value) {
  return (
    String(value || "page")
      .replace(/^https?:\/\//, "")
      .replace(/[^\w.-]+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 72) || "page"
  );
}

function timestamp() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function dataUrlToBlob(dataUrl) {
  const match = /^data:([^;]+);base64,(.+)$/.exec(dataUrl);
  if (!match) throw new Error("Unexpected screenshot data.");
  const binary = atob(match[2]);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: match[1] });
}

async function withKeepAlive(fn) {
  const timer = setInterval(() => {
    chrome.runtime.getPlatformInfo().catch(() => {});
  }, 15000);
  try {
    return await fn();
  } finally {
    clearInterval(timer);
  }
}

function post(port, payload) {
  if (!port) return;
  try {
    port.postMessage(payload);
  } catch {
    /* popup closed */
  }
}

async function setBadge(text) {
  try {
    await chrome.action.setBadgeBackgroundColor({ color: "#6d5cff" });
    if (chrome.action.setBadgeTextColor) {
      await chrome.action.setBadgeTextColor({ color: "#ffffff" });
    }
    await chrome.action.setBadgeText({ text: text || "" });
  } catch {
    /* ignore */
  }
}

async function sendToTab(tabId, payload) {
  let response;
  try {
    response = await chrome.tabs.sendMessage(tabId, { ns: "ss", ...payload });
  } catch (err) {
    const message = String(err?.message || err);
    if (/Receiving end does not exist/i.test(message)) {
      throw new Error("Could not talk to the page. Reload it and try again.");
    }
    throw err;
  }
  if (!response?.ok) throw new Error(response?.error || "The page did not respond.");
  return response.result;
}

async function inject(tabId) {
  await chrome.scripting.executeScript({
    target: { tabId },
    files: ["content.js"],
  });
}

function pngSize(dataUrl) {
  const match = /^data:image\/png;base64,(.+)$/.exec(dataUrl);
  if (!match) return { width: 0, height: 0 };
  const binary = atob(match[1].slice(0, 64));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return {
    width: ((bytes[16] << 24) | (bytes[17] << 16) | (bytes[18] << 8) | bytes[19]) >>> 0,
    height: ((bytes[20] << 24) | (bytes[21] << 16) | (bytes[22] << 8) | bytes[23]) >>> 0,
  };
}

function resolveDevice(deviceId) {
  return (deviceId && DEVICES[deviceId]) || null;
}

async function sendDebugger(debuggee, method, params) {
  return chrome.debugger.sendCommand(debuggee, method, params);
}

async function attachDevice(tabId, device) {
  const debuggee = { tabId };
  try {
    await chrome.debugger.attach(debuggee, "1.3");
  } catch (err) {
    const message = String(err?.message || err);
    if (/Another debugger|already attached|DevTools/i.test(message)) {
      throw new Error("Close Chrome DevTools on this tab and try again.");
    }
    throw new Error("Couldn't emulate this device. Reload the page and try again.");
  }
  try {
    await sendDebugger(debuggee, "Page.enable");
    await sendDebugger(debuggee, "Emulation.setUserAgentOverride", {
      userAgent: device.userAgent,
      acceptLanguage: "en-US,en",
      platform: device.platform,
      userAgentMetadata: device.userAgentMetadata,
    });
    await sendDebugger(debuggee, "Emulation.setTouchEmulationEnabled", {
      enabled: true,
      maxTouchPoints: 5,
    });
    await sendDebugger(debuggee, "Emulation.setDeviceMetricsOverride", {
      width: device.width,
      height: device.height,
      deviceScaleFactor: device.dpr,
      mobile: true,
      screenWidth: device.width,
      screenHeight: device.height,
    });
    return debuggee;
  } catch (err) {
    await detachDevice(debuggee);
    throw new Error(`Couldn't set the ${device.label} viewport. ${err?.message || "Try again."}`);
  }
}

async function detachDevice(debuggee) {
  if (!debuggee) return;
  try {
    await sendDebugger(debuggee, "Emulation.setTouchEmulationEnabled", { enabled: false });
  } catch {
    /* ignore */
  }
  try {
    await sendDebugger(debuggee, "Emulation.clearDeviceMetricsOverride");
  } catch {
    /* ignore */
  }
  try {
    await chrome.debugger.detach(debuggee);
  } catch {
    /* already detached */
  }
}

async function captureEmulated(debuggee, { beyond = false, clip = null, fromSurface = false } = {}) {
  const params = {
    format: "png",
    fromSurface,
    captureBeyondViewport: Boolean(beyond),
  };
  if (clip) params.clip = clip;
  const result = await sendDebugger(debuggee, "Page.captureScreenshot", params);
  if (!result?.data) throw new Error("Couldn't photograph the emulated viewport.");
  return `data:image/png;base64,${result.data}`;
}

function widthMatches(dataUrl, device) {
  const size = pngSize(dataUrl);
  const expected = Math.round(device.width * device.dpr);
  return Math.abs(size.width - expected) <= 2;
}

async function captureDeviceFrame(debuggee, device, { beyond = false, scrollY = 0 } = {}) {
  const clip = {
    x: 0,
    y: beyond ? 0 : Math.max(0, scrollY),
    width: device.width,
    height: device.height,
    scale: 1,
  };
  const attempts = beyond
    ? [
        { beyond: true, fromSurface: false },
        { beyond: true, fromSurface: true },
      ]
    : [
        { fromSurface: false },
        { fromSurface: true, clip },
        { fromSurface: false, clip },
      ];
  let lastError = null;
  for (const attempt of attempts) {
    try {
      const dataUrl = await captureEmulated(debuggee, attempt);
      if (beyond) {
        const size = pngSize(dataUrl);
        const viewportPx = Math.round(device.height * device.dpr);
        if (widthMatches(dataUrl, device) && size.height > viewportPx + 8) return dataUrl;
        lastError = new Error("Full-page device capture stayed at viewport size.");
        continue;
      }
      if (widthMatches(dataUrl, device)) return dataUrl;
      lastError = new Error("Emulated screenshot did not match the device width.");
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new Error("Couldn't photograph the emulated viewport.");
}

async function waitForDeviceWidth(tabId, width, timeout = 2500) {
  const started = Date.now();
  let metrics = null;
  while (Date.now() - started < timeout) {
    metrics = await sendToTab(tabId, { op: "metrics" });
    if (Math.abs(Math.round(metrics.windowWidth) - width) <= 1) return metrics;
    await delay(50);
  }
  return metrics || sendToTab(tabId, { op: "metrics" });
}

async function captureWindow(windowId, lastAt, debuggee = null, device = null, scrollY = 0) {
  const wait = CAPTURE_GAP_MS - (Date.now() - lastAt);
  if (wait > 0) await delay(wait);
  try {
    if (debuggee && device) {
      return { dataUrl: await captureDeviceFrame(debuggee, device, { scrollY }), at: Date.now() };
    }
    const dataUrl = await chrome.tabs.captureVisibleTab(windowId, { format: "png" });
    return { dataUrl, at: Date.now() };
  } catch (err) {
    const message = String(err?.message || err);
    if (/file/i.test(message)) throw new Error(restrictedMessage("file://"));
    throw new Error("Couldn't photograph the tab. Keep this window in front until capture finishes.");
  }
}

function assertNotAborted() {
  if (session?.aborted) {
    const err = new Error("Capture cancelled.");
    err.cancelled = true;
    throw err;
  }
}

async function startCapture({ mode, tabId, port, deviceId = null }) {
  if (session) {
    post(port || session.port, {
      type: "error",
      error: session.aborted ? "Cancel is still finishing." : "A capture is already running.",
    });
    return;
  }

  session = {
    aborted: false,
    mode,
    port: port || null,
    progress: { current: 0, total: 1, phase: "starting" },
  };

  await withKeepAlive(async () => {
    try {
      await runCapture(mode, tabId, deviceId);
    } catch (err) {
      await restoreQuiet(tabId);
      await setBadge("");
      if (!err?.cancelled) {
        post(session?.port, {
          type: "error",
          error: err?.message || "Capture failed.",
        });
      } else {
        post(session?.port, { type: "cancelled" });
      }
    } finally {
      session = null;
      await setBadge("");
    }
  });
}

async function restoreQuiet(tabId) {
  try {
    await sendToTab(tabId, { op: "restore" });
  } catch {
    /* page may already be gone */
  }
}

async function runCapture(mode, tabId, deviceId) {
  const tab = await chrome.tabs.get(tabId);
  if (isRestricted(tab.url || "")) {
    throw new Error(restrictedMessage(tab.url));
  }

  await chrome.tabs.update(tabId, { active: true });
  await chrome.windows.update(tab.windowId, { focused: true });

  post(session.port, { type: "progress", phase: "preparing", current: 0, total: 1 });
  await setBadge("…");

  const device = resolveDevice(deviceId);
  let debuggee = null;
  try {
    if (device) debuggee = await attachDevice(tab.id, device);
    if (mode === "visible") {
      await captureVisible(tab, debuggee, device);
      return;
    }
    await captureFull(tab, debuggee, device);
  } finally {
    await detachDevice(debuggee);
  }
}

async function captureVisible(tab, debuggee, device) {
  assertNotAborted();
  if (debuggee && device) {
    try {
      await inject(tab.id);
      await waitForDeviceWidth(tab.id, device.width);
      await delay(350);
    } catch {
      await delay(400);
    }
  }
  const shot = debuggee && device
    ? await captureWindow(tab.windowId, 0, debuggee, device)
    : { dataUrl: await chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" }) };
  const blob = dataUrlToBlob(shot.dataUrl);
  await persistAndOpen({
    mode: "visible",
    tab,
    device,
    tiles: [{ blob, scrollY: 0 }],
    meta: {
      windowWidth: device?.width || tab.width || 0,
      windowHeight: device?.height || tab.height || 0,
      documentHeight: device?.height || tab.height || 0,
      dpr: device?.dpr || 1,
    },
  });
}

async function captureFull(tab, debuggee, device) {
  try {
    await inject(tab.id);
  } catch {
    throw new Error("This page doesn't allow capture scripts. Try a normal webpage.");
  }
  if (device) {
    await waitForDeviceWidth(tab.id, device.width);
    await delay(200);
  }
  await sendToTab(tab.id, { op: "prepare" });
  await sendToTab(tab.id, { op: "wait" });
  const prepared = await sendToTab(tab.id, { op: "metrics" });
  let lastCaptureAt = 0;

  try {
    const windowHeight = Math.max(1, Math.round(prepared.windowHeight));
    let documentHeight = Math.max(windowHeight, Math.round(prepared.documentHeight));
    const positions = [];
    let y = 0;
    while (positions.length < MAX_CAPTURES) {
      const maxScroll = Math.max(0, documentHeight - windowHeight);
      const target = Math.min(y, maxScroll);
      if (positions.length && target === positions[positions.length - 1]) break;
      positions.push(target);
      if (target >= maxScroll) break;
      y += windowHeight;
    }

    const tiles = [];
    post(session.port, {
      type: "progress",
      phase: "capturing",
      current: 0,
      total: positions.length,
    });

    if (debuggee && device) {
      for (let i = 0; i < positions.length; i++) {
        assertNotAborted();
        await sendToTab(tab.id, { op: "scroll", x: 0, y: positions[i] });
        await sendToTab(tab.id, { op: "wait" });
        post(session.port, {
          type: "progress",
          phase: "capturing",
          current: i + 1,
          total: positions.length,
        });
      }
      await sendToTab(tab.id, { op: "scroll", x: 0, y: 0 });
      await sendToTab(tab.id, { op: "wait" });
      try {
        const beyond = await captureDeviceFrame(debuggee, device, { beyond: true });
        tiles.push({ blob: dataUrlToBlob(beyond), scrollY: 0 });
        await sendToTab(tab.id, { op: "restore" });
        const size = pngSize(beyond);
        await persistAndOpen({
          mode: "full",
          tab,
          device,
          tiles,
          meta: {
            windowWidth: device.width,
            windowHeight: device.height,
            documentHeight: Math.round(size.height / device.dpr),
            dpr: device.dpr,
          },
        });
        return;
      } catch {
        /* fall back to scrolling tiles */
      }
    }

    for (let i = 0; i < positions.length; i++) {
      assertNotAborted();
      await sendToTab(tab.id, { op: "scroll", x: 0, y: positions[i] });
      await sendToTab(tab.id, { op: "wait" });
      if (i === 1) {
        await sendToTab(tab.id, { op: "hideFixed" });
        await sendToTab(tab.id, { op: "wait" });
      }

      const shot = await captureWindow(tab.windowId, lastCaptureAt, debuggee, device, positions[i]);
      lastCaptureAt = shot.at;
      const actual = await sendToTab(tab.id, { op: "metrics" });
      tiles.push({
        blob: dataUrlToBlob(shot.dataUrl),
        scrollY: Math.round(actual.scrollY),
      });

      documentHeight = Math.max(documentHeight, Math.round(actual.documentHeight));
      await setBadge(`${i + 1}`);
      post(session.port, {
        type: "progress",
        phase: "capturing",
        current: i + 1,
        total: positions.length,
      });

      if (i === positions.length - 1) {
        const grown = Math.round(actual.documentHeight);
        const bottom = tiles[tiles.length - 1].scrollY + windowHeight;
        if (grown > bottom + 8 && positions.length < MAX_CAPTURES) {
          const next = Math.min(positions[positions.length - 1] + windowHeight, Math.max(0, grown - windowHeight));
          if (next > positions[positions.length - 1] + 1) positions.push(next);
        }
      }
    }

    await sendToTab(tab.id, { op: "restore" });

    await persistAndOpen({
      mode: "full",
      tab,
      device,
      tiles,
      meta: {
        windowWidth: prepared.windowWidth,
        windowHeight: prepared.windowHeight,
        documentHeight,
        dpr: device?.dpr || prepared.dpr,
      },
    });
  } catch (err) {
    await restoreQuiet(tab.id);
    throw err;
  }
}

async function persistAndOpen({ mode, tab, tiles, meta, device = null }) {
  assertNotAborted();
  post(session.port, { type: "progress", phase: "saving", current: tiles.length, total: tiles.length });
  const id = `ss_${Date.now()}`;
  const host = (() => {
    try {
      return new URL(tab.url || "").hostname;
    } catch {
      return "page";
    }
  })();
  const devicePart = device?.filename ? `-${device.filename}` : "";
  const filename = `screenshot-${slug(host)}${devicePart}-${timestamp()}.png`;
  await saveCapture(id, {
    id,
    createdAt: Date.now(),
    title: tab.title || host,
    url: tab.url || "",
    filename,
    mode,
    deviceLabel: device?.label || "",
    windowWidth: meta.windowWidth,
    windowHeight: meta.windowHeight,
    documentHeight: meta.documentHeight,
    dpr: meta.dpr,
    tiles,
  });
  await chrome.tabs.create({
    url: chrome.runtime.getURL(`preview.html?id=${encodeURIComponent(id)}`),
    active: true,
  });
  post(session.port, { type: "done", id });
}
