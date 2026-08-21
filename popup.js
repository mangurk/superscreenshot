import { DEVICES } from "./devices.js";

const RESTRICTED = /^(chrome|chrome-extension|edge|about|devtools|view-source|brave|opera):/i;
const STORE_HOSTS = /^(https:\/\/chrome\.google\.com\/webstore|https:\/\/chromewebstore\.google\.com)/i;

const fullBtn = document.getElementById("full");
const visibleBtn = document.getElementById("visible");
const warning = document.getElementById("warning");
const progress = document.getElementById("progress");
const progressLabel = document.getElementById("progress-label");
const progressCount = document.getElementById("progress-count");
const barFill = document.getElementById("bar-fill");
const cancelBtn = document.getElementById("cancel");
const shortcuts = document.getElementById("shortcuts");
const deviceHint = document.getElementById("device-hint");
const jsHeavy = document.getElementById("js-heavy");
const deviceBtns = [...document.querySelectorAll(".seg")];
let deviceId = "";

jsHeavy.checked = localStorage.getItem("ss-js-heavy") === "1";
jsHeavy.addEventListener("change", () => {
  localStorage.setItem("ss-js-heavy", jsHeavy.checked ? "1" : "0");
});

const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
shortcuts.textContent = isMac
  ? "Shortcuts: ⌥⇧S full page · ⌥⇧V visible area"
  : "Shortcuts: Alt+Shift+S full page · Alt+Shift+V visible area";

let port = null;
let tabId = null;
let busy = false;

function setWarning(text) {
  if (!text) {
    warning.hidden = true;
    warning.textContent = "";
    return;
  }
  warning.hidden = false;
  warning.textContent = text;
}

function setBusy(next) {
  busy = next;
  const blocked = next || fullBtn.dataset.blocked === "1";
  fullBtn.disabled = blocked;
  visibleBtn.disabled = blocked;
  for (const btn of deviceBtns) btn.disabled = blocked;
  jsHeavy.disabled = blocked;
  progress.hidden = !next;
}

function connect() {
  if (port) return port;
  port = chrome.runtime.connect({ name: "capture" });
  port.onMessage.addListener(onMessage);
  port.onDisconnect.addListener(() => {
    port = null;
  });
  return port;
}

function onMessage(msg) {
  if (msg.type === "progress") {
    setBusy(true);
    const total = Math.max(1, msg.total || 1);
    const current = msg.current || 0;
    const pct = msg.phase === "saving" ? 100 : Math.round((current / total) * 100);
    barFill.style.width = `${pct}%`;
    progressCount.textContent = msg.phase === "capturing" ? `${current}/${total}` : "";
    progressLabel.textContent =
      msg.phase === "preparing"
        ? "Preparing page…"
        : msg.phase === "warming"
          ? "Waiting for the page to load…"
          : msg.phase === "saving"
            ? "Opening preview…"
            : "Scrolling and capturing…";
    return;
  }
  if (msg.type === "done") {
    setBusy(false);
    window.close();
    return;
  }
  if (msg.type === "cancelled") {
    setBusy(false);
    progressLabel.textContent = "Cancelled";
    return;
  }
  if (msg.type === "error") {
    setBusy(false);
    setWarning(msg.error || "Capture failed.");
  }
}

function capture(mode) {
  if (busy || tabId == null) return;
  setWarning("");
  setBusy(true);
  progressLabel.textContent = "Starting…";
  progressCount.textContent = "";
  barFill.style.width = "8%";
  connect().postMessage({
    type: "CAPTURE",
    mode,
    tabId,
    device: deviceId || null,
    jsHeavy: jsHeavy.checked,
  });
}

for (const btn of deviceBtns) {
  btn.addEventListener("click", () => {
    deviceId = btn.dataset.device || "";
    for (const other of deviceBtns) {
      const on = other === btn;
      other.classList.toggle("on", on);
      other.setAttribute("aria-pressed", on ? "true" : "false");
    }
    if (!deviceId) {
      deviceHint.hidden = true;
      return;
    }
    const device = DEVICES[deviceId];
    deviceHint.hidden = false;
    deviceHint.textContent = device
      ? `Emulates ${device.width} × ${device.height}. Chrome will show a debugging banner until the capture finishes.`
      : "Emulates that screen size. Chrome will show a debugging banner until the capture finishes.";
  });
}

fullBtn.addEventListener("click", () => capture("full"));
visibleBtn.addEventListener("click", () => capture("visible"));
cancelBtn.addEventListener("click", () => {
  try {
    connect().postMessage({ type: "CANCEL" });
  } catch {
    /* port already gone */
  }
  chrome.runtime.sendMessage({ type: "CANCEL" }).catch(() => {});
  setBusy(false);
  progressLabel.textContent = "Cancelled";
});

const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
tabId = tab?.id ?? null;
const url = tab?.url || "";
if (tabId == null || RESTRICTED.test(url) || STORE_HOSTS.test(url)) {
  fullBtn.dataset.blocked = "1";
  fullBtn.disabled = true;
  visibleBtn.disabled = true;
  for (const btn of deviceBtns) btn.disabled = true;
  jsHeavy.disabled = true;
  setWarning("This tab can’t be captured. Open a regular webpage and try again.");
} else if (url.startsWith("file:")) {
  setWarning("For local files, enable “Allow access to file URLs” on chrome://extensions.");
}

const status = await chrome.runtime.sendMessage({ type: "STATUS" }).catch(() => null);
if (status?.capturing) {
  setBusy(true);
  onMessage({ type: "progress", ...status.progress });
  connect();
}
