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
        jsHeavy: Boolean(msg.jsHeavy),
      });
    } else if (msg?.type === "CANCEL") {
      cancelSession();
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
    cancelSession();
    sendResponse({ ok: true });
  }
});

function cancelledError() {
  const err = new Error("Capture cancelled.");
  err.cancelled = true;
  return err;
}

function cancelSession() {
  if (!session) return;
  session.aborted = true;
  try {
    session.abort?.abort();
  } catch {
    /* ignore */
  }
}

function delay(ms) {
  return new Promise((resolve, reject) => {
    if (session?.aborted) {
      reject(cancelledError());
      return;
    }
    const timer = setTimeout(() => {
      session?.abort?.signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(cancelledError());
    };
    session?.abort?.signal.addEventListener("abort", onAbort, { once: true });
  });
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
  if (session && payload?.type === "progress") {
    session.progress = {
      current: payload.current || 0,
      total: payload.total || 1,
      phase: payload.phase || "capturing",
    };
  }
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
  assertNotAborted();
  let response;
  try {
    response = await Promise.race([
      chrome.tabs.sendMessage(tabId, { ns: "ss", ...payload }),
      delay(10000).then(() => {
        throw new Error("The page stopped responding. Reload it and try again.");
      }),
    ]);
  } catch (err) {
    if (err?.cancelled) throw err;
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
    await Promise.race([
      chrome.debugger.attach(debuggee, "1.3"),
      delay(4000).then(() => {
        throw new Error("Close Chrome DevTools on this tab and try again.");
      }),
    ]);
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

async function captureDeviceFrame(debuggee, device, { scrollY = 0 } = {}) {
  const viewport = { x: 0, y: 0, width: device.width, height: device.height, scale: 1 };
  const documentSlice = { ...viewport, y: Math.max(0, scrollY) };
  const attempts = [
    { fromSurface: false },
    { fromSurface: true },
    { fromSurface: false, clip: viewport },
    { fromSurface: true, clip: viewport },
    { fromSurface: false, clip: documentSlice },
  ];
  const expected = Math.round(device.width * device.dpr);
  let best = null;
  let bestScore = Infinity;
  let lastError = null;
  for (const attempt of attempts) {
    try {
      const dataUrl = await captureEmulated(debuggee, attempt);
      const size = pngSize(dataUrl);
      if (!size.width) continue;
      const score = Math.abs(size.width - expected);
      if (score < bestScore) {
        best = dataUrl;
        bestScore = score;
      }
      if (score <= 2) return dataUrl;
    } catch (err) {
      lastError = err;
    }
  }
  if (best) return best;
  throw lastError || new Error("Couldn't photograph the emulated viewport.");
}

function snapPositions(positions, scenes, maxScroll) {
  if (!scenes?.length) return positions;
  const clamp = (y) => Math.max(0, Math.min(maxScroll, Math.round(y)));
  const keep = new Set(
    positions.filter((y) => !scenes.some((scene) => y > scene.start + 4 && y < scene.end - 4))
  );
  for (const scene of scenes) {
    keep.add(clamp(scene.start));
    keep.add(clamp(scene.end));
  }
  return [...keep].sort((a, b) => a - b);
}

async function scrollPage(tabId, y, debuggee) {
  if (debuggee) {
    try {
      await sendDebugger(debuggee, "Runtime.evaluate", {
        expression: `(() => {
          const y = ${Number(y)};
          const html = document.documentElement;
          const body = document.body;
          html.scrollTop = y;
          html.scrollLeft = 0;
          if (body) { body.scrollTop = y; body.scrollLeft = 0; }
          window.scrollTo(0, y);
          return true;
        })()`,
      });
    } catch {
      /* content-script scroll is the fallback */
    }
  }
  return sendToTab(tabId, { op: "scroll", x: 0, y });
}

async function layoutScrollY(debuggee) {
  if (!debuggee) return null;
  try {
    const metrics = await sendDebugger(debuggee, "Page.getLayoutMetrics");
    const visual = metrics.cssVisualViewport || metrics.visualViewport;
    if (visual && Number.isFinite(visual.pageY)) return Math.round(visual.pageY);
  } catch {
    /* ignore */
  }
  return null;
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
  if (session?.aborted) throw cancelledError();
}

async function startCapture({ mode, tabId, port, deviceId = null, jsHeavy = false }) {
  if (session) {
    post(port || session.port, {
      type: "error",
      error: session.aborted ? "Cancel is still finishing." : "A capture is already running.",
    });
    return;
  }

  session = {
    aborted: false,
    abort: new AbortController(),
    mode,
    port: port || null,
    progress: { current: 0, total: 1, phase: "preparing" },
  };
  post(session.port, { type: "progress", phase: "preparing", current: 0, total: 1 });

  await withKeepAlive(async () => {
    try {
      await runCapture(mode, tabId, deviceId, Boolean(port), jsHeavy);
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

async function runCapture(mode, tabId, deviceId, fromPopup, jsHeavy) {
  const tab = await chrome.tabs.get(tabId);
  if (isRestricted(tab.url || "")) {
    throw new Error(restrictedMessage(tab.url));
  }

  if (!tab.active) await chrome.tabs.update(tabId, { active: true });
  // Focusing the window closes the toolbar popup, so skip that when
  // capture was started from the popup itself.
  if (!fromPopup) await chrome.windows.update(tab.windowId, { focused: true });

  await setBadge("…");

  const device = resolveDevice(deviceId);
  let debuggee = null;
  try {
    if (device) debuggee = await attachDevice(tab.id, device);
    if (mode === "visible") {
      await captureVisible(tab, debuggee, device, jsHeavy);
      return;
    }
    await captureFull(tab, debuggee, device, jsHeavy);
  } finally {
    await detachDevice(debuggee);
  }
}

function buildPositions(documentHeight, windowHeight, stepRatio = 1) {
  const positions = [];
  const step = Math.max(1, Math.round(windowHeight * stepRatio));
  let y = 0;
  while (positions.length < MAX_CAPTURES) {
    const maxScroll = Math.max(0, documentHeight - windowHeight);
    const target = Math.min(y, maxScroll);
    if (positions.length && target === positions[positions.length - 1]) break;
    positions.push(target);
    if (target >= maxScroll) break;
    y += step;
  }
  return positions;
}

async function warmupPage(tabId, windowHeight, documentHeight, debuggee) {
  const positions = buildPositions(documentHeight, windowHeight, 0.55);
  post(session.port, {
    type: "progress",
    phase: "warming",
    current: 0,
    total: Math.max(1, positions.length),
  });
  for (let i = 0; i < positions.length; i++) {
    assertNotAborted();
    await scrollPage(tabId, positions[i], debuggee);
    await sendToTab(tabId, { op: "wait", jsHeavy: true });
    post(session.port, {
      type: "progress",
      phase: "warming",
      current: i + 1,
      total: positions.length,
    });
  }
  await sendToTab(tabId, { op: "scroll", x: 0, y: 0 });
  await sendToTab(tabId, { op: "wait", jsHeavy: true });
}

async function captureVisible(tab, debuggee, device, jsHeavy) {
  assertNotAborted();
  if (debuggee && device) {
    try {
      await inject(tab.id);
      await waitForDeviceWidth(tab.id, device.width);
      await delay(jsHeavy ? 400 : 200);
    } catch {
      await delay(200);
    }
  }
  try {
    await inject(tab.id);
    if (jsHeavy) {
      await sendToTab(tab.id, { op: "wake" });
      await sendToTab(tab.id, { op: "wait", jsHeavy: true });
    }
  } catch {
    /* visible capture can still proceed */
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

async function captureFull(tab, debuggee, device, jsHeavy) {
  try {
    await inject(tab.id);
  } catch {
    throw new Error("This page doesn't allow capture scripts. Try a normal webpage.");
  }
  if (device) {
    await waitForDeviceWidth(tab.id, device.width);
    await delay(jsHeavy ? 450 : 180);
  }
  await sendToTab(tab.id, { op: "prepare" });
  if (jsHeavy) await sendToTab(tab.id, { op: "wake" });
  await sendToTab(tab.id, { op: "wait", jsHeavy });
  const prepared = await sendToTab(tab.id, { op: "metrics" });
  let lastCaptureAt = 0;

  try {
    const windowHeight = Math.max(1, Math.round(prepared.windowHeight));
    let documentHeight = Math.max(windowHeight, Math.round(prepared.documentHeight));
    if (jsHeavy) {
      await warmupPage(tab.id, windowHeight, documentHeight, debuggee);
      const afterWarmup = await sendToTab(tab.id, { op: "metrics" });
      documentHeight = Math.max(documentHeight, Math.round(afterWarmup.documentHeight));
    }
    const positions = buildPositions(documentHeight, windowHeight, 1);
    let scenes = [];
    try {
      scenes = await sendToTab(tab.id, { op: "scenes" });
    } catch {
      scenes = [];
    }
    const capturePositions = snapPositions(positions, scenes, Math.max(0, documentHeight - windowHeight));

    const tiles = [];
    post(session.port, {
      type: "progress",
      phase: "capturing",
      current: 0,
      total: capturePositions.length,
    });

    for (let i = 0; i < capturePositions.length; i++) {
      assertNotAborted();
      await scrollPage(tab.id, capturePositions[i], debuggee);
      await sendToTab(tab.id, { op: "wait", jsHeavy });

      const shot = await captureWindow(tab.windowId, lastCaptureAt, debuggee, device, capturePositions[i]);
      lastCaptureAt = shot.at;
      const actual = await sendToTab(tab.id, { op: "metrics" });
      const layoutY = await layoutScrollY(debuggee);
      const reported = layoutY ?? Math.round(actual.scrollY);
      const intended = capturePositions[i];
      tiles.push({
        blob: dataUrlToBlob(shot.dataUrl),
        scrollY: Math.abs(reported - intended) <= 4 ? reported : intended,
      });

      await sendToTab(tab.id, { op: "hideFixed" });
      documentHeight = Math.max(documentHeight, Math.round(actual.documentHeight));
      await setBadge(`${i + 1}`);
      post(session.port, {
        type: "progress",
        phase: "capturing",
        current: i + 1,
        total: capturePositions.length,
      });

      if (i === capturePositions.length - 1) {
        const bottom = tiles[tiles.length - 1].scrollY + windowHeight;
        if (documentHeight > bottom + 8 && capturePositions.length < MAX_CAPTURES) {
          const next = Math.min(
            capturePositions[capturePositions.length - 1] + windowHeight,
            Math.max(0, documentHeight - windowHeight)
          );
          if (next > capturePositions[capturePositions.length - 1] + 1) {
            capturePositions.push(next);
          }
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
