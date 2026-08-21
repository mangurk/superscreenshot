(() => {
  if (globalThis.__superScreenshotReady) return;
  globalThis.__superScreenshotReady = true;

  const STYLE_ID = "__ss-capture-style";
  const state = {
    prepared: false,
    scrollX: 0,
    scrollY: 0,
    htmlOverflow: "",
    bodyOverflow: "",
    htmlScrollBehavior: "",
    hidden: [],
    collapsed: [],
    root: null,
    fontsReady: false,
  };

  function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function findScrollRoot() {
    const doc = document.documentElement;
    const body = document.body;
    const windowHeight = window.innerHeight;
    const docHeight = Math.max(
      doc.scrollHeight,
      body ? body.scrollHeight : 0,
      doc.offsetHeight,
      body ? body.offsetHeight : 0
    );

    if (docHeight > windowHeight + 8) {
      return { isWindow: true, el: null };
    }

    let best = null;
    let bestOverflow = 0;
    const nodes = body ? body.querySelectorAll("*") : [];
    for (const el of nodes) {
      const style = getComputedStyle(el);
      const overflowY = style.overflowY;
      if (overflowY !== "auto" && overflowY !== "scroll" && overflowY !== "overlay") continue;
      const extra = el.scrollHeight - el.clientHeight;
      if (extra < 80) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 80 || rect.height < 80) continue;
      const area = Math.min(rect.width, window.innerWidth) * Math.min(rect.height, windowHeight);
      const score = extra * area;
      if (score > bestOverflow) {
        bestOverflow = score;
        best = el;
      }
    }

    if (best) return { isWindow: false, el: best };
    return { isWindow: true, el: null };
  }

  function currentScroll() {
    if (state.root && !state.root.isWindow && state.root.el) {
      return { x: state.root.el.scrollLeft, y: state.root.el.scrollTop };
    }
    const html = document.documentElement;
    const body = document.body;
    return {
      x: Math.max(window.scrollX || 0, html.scrollLeft || 0, body ? body.scrollLeft : 0),
      y: Math.max(window.scrollY || 0, html.scrollTop || 0, body ? body.scrollTop : 0),
    };
  }

  function metrics() {
    const doc = document.documentElement;
    const body = document.body;
    const windowWidth = window.innerWidth;
    const windowHeight = window.innerHeight;
    const root = state.root || findScrollRoot();

    let documentHeight;
    let documentWidth;
    if (!root.isWindow && root.el) {
      documentHeight = root.el.scrollHeight;
      documentWidth = Math.min(root.el.clientWidth, windowWidth);
    } else {
      documentHeight = Math.max(
        doc.scrollHeight,
        body ? body.scrollHeight : 0,
        doc.offsetHeight,
        body ? body.offsetHeight : 0,
        windowHeight
      );
      documentWidth = windowWidth;
    }

    const scroll = currentScroll();
    return {
      windowWidth,
      windowHeight,
      documentWidth,
      documentHeight,
      scrollX: scroll.x,
      scrollY: scroll.y,
      dpr: window.devicePixelRatio || 1,
      usesInnerScroller: Boolean(root && !root.isWindow),
    };
  }

  function ensureStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = `
      html::-webkit-scrollbar, body::-webkit-scrollbar, *::-webkit-scrollbar {
        width: 0 !important;
        height: 0 !important;
        background: transparent !important;
      }
      html, body { scrollbar-width: none !important; }
      html { scroll-behavior: auto !important; }
      * { content-visibility: visible !important; }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  function prepare() {
    const doc = document.documentElement;
    const body = document.body;
    state.root = findScrollRoot();
    const scroll = currentScroll();
    state.scrollX = scroll.x;
    state.scrollY = scroll.y;
    state.htmlOverflow = doc.style.overflow;
    state.bodyOverflow = body ? body.style.overflow : "";
    state.htmlScrollBehavior = doc.style.scrollBehavior;
    state.hidden = [];
    state.collapsed = [];
    state.prepared = true;
    doc.style.scrollBehavior = "auto";
    ensureStyle();
    return metrics();
  }

  function scrollToPos(x, y) {
    const root = state.root || findScrollRoot();
    if (!root.isWindow && root.el) {
      try {
        root.el.scrollTo({ left: x, top: y, behavior: "instant" });
      } catch {
        root.el.scrollTop = y;
        root.el.scrollLeft = x;
      }
      if (Math.abs(root.el.scrollTop - y) > 1) root.el.scrollTop = y;
      if (Math.abs(root.el.scrollLeft - x) > 1) root.el.scrollLeft = x;
    } else {
      const html = document.documentElement;
      const body = document.body;
      html.scrollTop = y;
      html.scrollLeft = x;
      if (body) {
        body.scrollTop = y;
        body.scrollLeft = x;
      }
      try {
        window.scrollTo({ left: x, top: y, behavior: "instant" });
      } catch {
        window.scrollTo(x, y);
      }
    }
    return currentScroll();
  }

  function inViewport(el) {
    const rect = el.getBoundingClientRect();
    return rect.bottom > 0 && rect.top < window.innerHeight && rect.right > 0 && rect.left < window.innerWidth;
  }

  function frames(count = 2) {
    return Promise.race([
      new Promise((resolve) => {
        const step = () => {
          if (count <= 1) {
            requestAnimationFrame(() => resolve());
            return;
          }
          count -= 1;
          requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      }),
      delay(400),
    ]);
  }

  function canvasHasInk(canvas) {
    if (!canvas.width || !canvas.height) return false;
    try {
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (!ctx) return true;
      const w = Math.min(canvas.width, 48);
      const h = Math.min(canvas.height, 48);
      const data = ctx.getImageData(0, 0, w, h).data;
      for (let i = 3; i < data.length; i += 16) {
        if (data[i] > 8) return true;
      }
      return false;
    } catch {
      return true;
    }
  }

  function fireLayoutEvents() {
    try {
      window.dispatchEvent(new Event("resize"));
      window.dispatchEvent(new Event("scroll"));
      document.dispatchEvent(new Event("scroll"));
    } catch {
      /* ignore */
    }
  }

  async function waitForViewportMedia() {
    const images = [...document.images].filter((img) => !img.complete && inViewport(img));
    if (images.length) {
      await Promise.race([
        Promise.all(
          images.map((img) => {
            if (typeof img.decode === "function") return img.decode().catch(() => {});
            return new Promise((resolve) => {
              img.addEventListener("load", resolve, { once: true });
              img.addEventListener("error", resolve, { once: true });
            });
          })
        ),
        delay(1200),
      ]);
    }
    const canvases = [...document.querySelectorAll("canvas")].filter(inViewport);
    if (!canvases.length) return;
    const deadline = Date.now() + 1400;
    while (Date.now() < deadline) {
      if (canvases.every((canvas) => canvas.width > 0 && canvasHasInk(canvas))) return;
      fireLayoutEvents();
      await frames(2);
      await delay(90);
    }
  }

  async function waitForPaint(jsHeavy = false) {
    await frames(2);
    fireLayoutEvents();
    if (!jsHeavy) {
      await delay(80);
      return currentScroll();
    }
    if (!state.fontsReady && document.fonts?.ready) {
      await Promise.race([document.fonts.ready.catch(() => {}), delay(700)]);
      state.fontsReady = true;
    }
    await waitForViewportMedia();
    await frames(3);
    await delay(120);
    return currentScroll();
  }

  function wakePage() {
    document.documentElement.classList.remove("can-reveal");
    for (const el of document.querySelectorAll("[data-reveal], [data-aos], .reveal")) {
      el.classList.add("is-visible", "aos-animate");
      el.style.opacity = "1";
      el.style.transform = "none";
      el.style.visibility = "visible";
    }
    for (const img of document.images) {
      if (img.getAttribute("loading") === "lazy") img.loading = "eager";
      const lazySrc = img.dataset.src || img.dataset.lazySrc || img.dataset.original;
      if (lazySrc && img.src !== lazySrc) img.src = lazySrc;
      const lazySrcset = img.dataset.srcset;
      if (lazySrcset && !img.srcset) img.srcset = lazySrcset;
    }
    for (const source of document.querySelectorAll("source[data-srcset]")) {
      if (!source.srcset) source.srcset = source.dataset.srcset;
    }
    fireLayoutEvents();
    return metrics();
  }

  function stickyScenes() {
    const body = document.body;
    if (!body) return [];
    const vh = window.innerHeight;
    const scrollY = currentScroll().y;
    const scenes = [];
    for (const el of body.querySelectorAll("*")) {
      const style = getComputedStyle(el);
      if (style.position !== "sticky") continue;
      const rect = el.getBoundingClientRect();
      if (rect.height < vh * 0.7) continue;
      const parent = el.parentElement;
      if (!parent) continue;
      const parentRect = parent.getBoundingClientRect();
      const parentTop = parentRect.top + scrollY;
      const parentHeight = parent.offsetHeight;
      if (parentHeight < rect.height + 80) continue;
      scenes.push({
        start: Math.max(0, Math.round(parentTop)),
        end: Math.max(0, Math.round(parentTop + parentHeight - rect.height)),
      });
    }
    return scenes;
  }

  function hideFixed() {
    const body = document.body;
    if (!body) return { ...metrics(), hidden: 0 };
    const vh = window.innerHeight;
    const vw = window.innerWidth;
    const scrollY = currentScroll().y;
    const next = [...state.hidden];
    const already = new Set(next.map((item) => item.el));

    for (const el of body.querySelectorAll("*")) {
      if (el.id === STYLE_ID || already.has(el)) continue;
      const style = getComputedStyle(el);
      const isFixed = style.position === "fixed";
      const isSticky = style.position === "sticky";
      if (!isFixed && !isSticky) continue;
      if (style.display === "none" || style.visibility === "hidden") continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 2 || rect.height < 2) continue;

      const coversViewport = rect.width >= vw * 0.9 && rect.height >= vh * 0.9;
      if (isFixed && coversViewport) continue;

      if (rect.top >= vh) continue;
      if (isSticky && rect.height >= vh * 0.7) {
        const parent = el.parentElement;
        if (parent) {
          const parentTop = parent.getBoundingClientRect().top + scrollY;
          const unstickAt = parentTop + parent.offsetHeight - rect.height;
          if (scrollY < unstickAt - 2) continue;
        }
      } else if (rect.bottom <= 0) {
        continue;
      }

      next.push({
        el,
        visibility: el.style.visibility,
        important: el.style.getPropertyPriority("visibility"),
      });
      already.add(el);
      el.style.setProperty("visibility", "hidden", "important");
    }
    state.hidden = next;
    return { ...metrics(), hidden: next.length };
  }

  function restore() {
    for (const item of state.hidden) {
      if (!item.el) continue;
      if (item.visibility) {
        item.el.style.setProperty("visibility", item.visibility, item.important || "");
      } else {
        item.el.style.removeProperty("visibility");
      }
    }
    state.hidden = [];
    for (const item of state.collapsed) {
      if (!item.el) continue;
      if (item.height) item.el.style.height = item.height;
      else item.el.style.removeProperty("height");
      if (item.minHeight) item.el.style.minHeight = item.minHeight;
      else item.el.style.removeProperty("min-height");
    }
    state.collapsed = [];
    const style = document.getElementById(STYLE_ID);
    if (style) style.remove();
    if (state.prepared) {
      document.documentElement.style.overflow = state.htmlOverflow;
      document.documentElement.style.scrollBehavior = state.htmlScrollBehavior;
      if (document.body) document.body.style.overflow = state.bodyOverflow;
      scrollToPos(state.scrollX, state.scrollY);
      state.prepared = false;
    }
    return { restored: true };
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || msg.ns !== "ss") return;
    Promise.resolve()
      .then(() => {
        switch (msg.op) {
          case "prepare":
            return prepare();
          case "wake":
            return wakePage();
          case "metrics":
            return metrics();
          case "scroll":
            return scrollToPos(msg.x ?? 0, msg.y ?? 0);
          case "wait":
            return waitForPaint(Boolean(msg.jsHeavy));
          case "scenes":
            return stickyScenes();
          case "hideFixed":
            return hideFixed();
          case "restore":
            return restore();
          default:
            throw new Error(`Unknown op: ${msg.op}`);
        }
      })
      .then((result) => sendResponse({ ok: true, result }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  });
})();
