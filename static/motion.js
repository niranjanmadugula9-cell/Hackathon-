/* PaperCraft Studio — Tactile Micro-Interaction Engine (zero dependencies)
 * Implements:
 * 1. Tab Pill Glide (sliding spring pill across nav tabs & filter pills)
 * 2. Magnetic Buttons (cursor-tracking elastic pull)
 * 3. Velocity Tilt (cursor-velocity 3D perspective + specular glare sheen)
 * 4. Hold to Confirm (press-and-hold progress fill with release cancel)
 * 5. Buttons to Progress (inline loading bar + morphing checkmark feedback)
 * 6. Origin-Aware Menu / Modal (transform-origin anchored to trigger coordinates)
 * 7. Search Expand (smooth width/focus expand)
 * 8. Toggle Squash (elastic checkbox/switch animation via CSS + class trigger)
 * 9. Liquid Heart (SVG liquid wave fill + particle burst + saved persistence)
 * 10. Skeleton Handoff (shimmer placeholders cross-fading smoothly into live UI)
 */
(() => {
  "use strict";

  const prefersReduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const SAVED_KEY = "pc_saved_hearts";
  const THEME_KEY = "pc_theme";

  function loadSavedSet() {
    try {
      const arr = JSON.parse(localStorage.getItem(SAVED_KEY) || "[]");
      return new Set(Array.isArray(arr) ? arr : []);
    } catch (_) {
      return new Set();
    }
  }

  function saveSavedSet(set) {
    try {
      localStorage.setItem(SAVED_KEY, JSON.stringify(Array.from(set)));
    } catch (_) {}
  }

  const savedHearts = loadSavedSet();

  /* ---------------- Theme (Light Mineral Grid <-> Dark Observatory Grid) ---------------- */

  function applyTheme(theme) {
    const t = theme === "dark" ? "dark" : "light";
    document.documentElement.setAttribute("data-theme", t);
    try { localStorage.setItem(THEME_KEY, t); } catch (_) {}
    const sw = document.getElementById("theme-toggle-input");
    if (sw) sw.checked = t === "dark";
    const lbl = document.getElementById("theme-toggle-label");
    if (lbl) lbl.textContent = t === "dark" ? "Dark" : "Light";
    // Re-sync nav glider after theme paint
    requestAnimationFrame(() => updateAllGliders());
  }

  function initTheme() {
    let saved = "light";
    try { saved = localStorage.getItem(THEME_KEY) || "light"; } catch (_) {}
    applyTheme(saved);
    const sw = document.getElementById("theme-toggle-input");
    if (sw) {
      sw.addEventListener("change", () => {
        applyTheme(sw.checked ? "dark" : "light");
        const box = sw.closest(".squash-toggle");
        if (box) {
          box.classList.remove("is-squashing");
          void box.offsetWidth;
          box.classList.add("is-squashing");
        }
      });
    }
  }

  /* ---------------- 1. Tab Pill Glide ---------------- */

  function positionGlider(container, activeSelector = ".active", gliderClass = "tab-pill-glider") {
    if (!container) return;
    let glider = container.querySelector(`:scope > .${gliderClass}`);
    if (!glider) {
      glider = document.createElement("span");
      glider.className = gliderClass;
      glider.setAttribute("aria-hidden", "true");
      container.prepend(glider);
    }
    const active = container.querySelector(activeSelector);
    if (!active) {
      glider.style.opacity = "0";
      return;
    }
    const cRect = container.getBoundingClientRect();
    const aRect = active.getBoundingClientRect();
    const x = aRect.left - cRect.left + container.scrollLeft;
    const y = aRect.top - cRect.top + container.scrollTop;
    glider.style.opacity = "1";
    glider.style.width = `${aRect.width}px`;
    glider.style.height = `${aRect.height}px`;
    glider.style.transform = `translate3d(${x}px, ${y}px, 0)`;
  }

  function updateAllGliders() {
    const nav = document.getElementById("primary-nav");
    if (nav) positionGlider(nav, ".nav-tab.active", "nav-pill-glider");
    document.querySelectorAll(".filter-group").forEach((g) => {
      if (g.offsetParent !== null) positionGlider(g, ".filter-pill.active", "filter-pill-glider");
    });
  }

  function initGliders() {
    const nav = document.getElementById("primary-nav");
    if (nav) {
      nav.addEventListener("scroll", () => positionGlider(nav, ".nav-tab.active", "nav-pill-glider"), { passive: true });
    }
    window.addEventListener("resize", () => requestAnimationFrame(updateAllGliders));
    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(() => updateAllGliders());
    }
    setTimeout(updateAllGliders, 60);
    setTimeout(updateAllGliders, 320);
  }

  /* ---------------- 2. Magnetic Buttons ---------------- */

  function bindMagnetic(el, strength = 0.24) {
    if (!el || el.dataset.magneticBound || prefersReduced) return;
    el.dataset.magneticBound = "1";
    el.classList.add("magnetic-el");
    el.addEventListener("pointermove", (e) => {
      if (el.disabled || e.pointerType === "touch") return;
      const r = el.getBoundingClientRect();
      const dx = (e.clientX - (r.left + r.width / 2)) * strength;
      const dy = (e.clientY - (r.top + r.height / 2)) * strength;
      const clampedX = Math.max(-9, Math.min(9, dx));
      const clampedY = Math.max(-6, Math.min(6, dy));
      el.style.transform = `translate3d(${clampedX.toFixed(1)}px, ${clampedY.toFixed(1)}px, 0)`;
    });
    el.addEventListener("pointerleave", () => {
      el.style.transform = "";
    });
    el.addEventListener("pointerdown", () => {
      el.style.transform = "scale(0.97)";
    });
    el.addEventListener("pointerup", () => {
      el.style.transform = "";
    });
  }

  function refreshMagnetic() {
    document.querySelectorAll(".btn-primary, .magnetic-target").forEach((el) => bindMagnetic(el, 0.22));
  }

  /* ---------------- 3. Velocity Tilt ---------------- */

  function bindVelocityTilt(card, maxDeg = 6.5) {
    if (!card || card.dataset.tiltBound || prefersReduced) return;
    card.dataset.tiltBound = "1";
    card.classList.add("velocity-tilt-card");

    let lastX = 0;
    let lastY = 0;
    let lastT = performance.now();
    let rafId = null;

    card.addEventListener("pointerenter", (e) => {
      lastX = e.clientX;
      lastY = e.clientY;
      lastT = performance.now();
      card.style.transition = "transform 110ms ease-out, box-shadow 200ms ease, border-color 180ms ease";
    });

    card.addEventListener("pointermove", (e) => {
      if (e.pointerType === "touch") return;
      const now = performance.now();
      const dt = Math.max(8, now - lastT);
      const vx = (e.clientX - lastX) / dt;
      const vy = (e.clientY - lastY) / dt;
      lastX = e.clientX;
      lastY = e.clientY;
      lastT = now;

      const r = card.getBoundingClientRect();
      const px = (e.clientX - r.left) / r.width;
      const py = (e.clientY - r.top) / r.height;

      // Blend static position tilt + velocity impulse for tactile physical feel
      const posX = (py - 0.5) * -maxDeg;
      const posY = (px - 0.5) * maxDeg;
      const velBoostX = Math.max(-3.5, Math.min(3.5, -vy * 4.2));
      const velBoostY = Math.max(-3.5, Math.min(3.5, vx * 4.2));

      const rx = Math.max(-maxDeg - 2, Math.min(maxDeg + 2, posX + velBoostX));
      const ry = Math.max(-maxDeg - 2, Math.min(maxDeg + 2, posY + velBoostY));

      if (rafId) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        card.style.setProperty("--glare-x", `${(px * 100).toFixed(1)}%`);
        card.style.setProperty("--glare-y", `${(py * 100).toFixed(1)}%`);
        card.style.setProperty("--glare-op", "1");
        card.style.transform = `perspective(900px) rotateX(${rx.toFixed(2)}deg) rotateY(${ry.toFixed(2)}deg) translateZ(4px)`;
      });
    });

    card.addEventListener("pointerleave", () => {
      if (rafId) cancelAnimationFrame(rafId);
      card.style.transition = "transform 420ms cubic-bezier(0.22, 1, 0.36, 1), box-shadow 260ms ease, border-color 180ms ease";
      card.style.setProperty("--glare-op", "0");
      card.style.transform = "";
    });
  }

  function refreshTilt(selector = ".exam-card, .pillars-panel, .perf-score-dial, .metric-item") {
    document.querySelectorAll(selector).forEach((el) => bindVelocityTilt(el, el.classList.contains("pillars-panel") ? 4 : 6));
  }

  /* ---------------- 4. Hold to Confirm ---------------- */

  function attachHoldToConfirm(btn, onConfirm, options = {}) {
    if (!btn || btn.dataset.holdBound) return;
    btn.dataset.holdBound = "1";
    const duration = options.duration || 850;
    const holdLabel = options.holdLabel || "Keep holding…";
    btn.classList.add("hold-btn");

    let fill = btn.querySelector(":scope > .hold-fill");
    if (!fill) {
      fill = document.createElement("span");
      fill.className = "hold-fill";
      fill.setAttribute("aria-hidden", "true");
      btn.prepend(fill);
    }

    let timer = null;
    let holding = false;
    let origTitle = "";

    const startHold = (e) => {
      if (btn.disabled || holding) return;
      if (e.type === "pointerdown" && e.button !== 0) return;
      holding = true;
      origTitle = btn.dataset.origLabel || btn.textContent.trim();
      btn.dataset.origLabel = origTitle;
      btn.classList.add("is-holding");
      fill.style.transition = `width ${duration}ms linear`;
      fill.style.width = "100%";
      if (options.showHint && window.__pcToast) {
        // Subtle tactile cue only via visual label if space allows
      }
      timer = setTimeout(() => {
        holding = false;
        btn.classList.remove("is-holding");
        btn.classList.add("hold-confirmed");
        fill.style.transition = "width 120ms ease-out";
        setTimeout(() => {
          fill.style.width = "0%";
          btn.classList.remove("hold-confirmed");
        }, 280);
        onConfirm(btn);
      }, duration);
    };

    const cancelHold = () => {
      if (!holding) return;
      holding = false;
      clearTimeout(timer);
      timer = null;
      btn.classList.remove("is-holding");
      fill.style.transition = "width 220ms cubic-bezier(0.22, 1, 0.36, 1)";
      fill.style.width = "0%";
    };

    btn.addEventListener("pointerdown", startHold);
    btn.addEventListener("pointerup", cancelHold);
    btn.addEventListener("pointerleave", cancelHold);
    btn.addEventListener("pointercancel", cancelHold);
    btn.addEventListener("keydown", (e) => {
      if (e.key === " " || e.key === "Enter") {
        e.preventDefault();
        if (!e.repeat) startHold(e);
      }
    });
    btn.addEventListener("keyup", (e) => {
      if (e.key === " " || e.key === "Enter") cancelHold();
    });
    // Suppress instant click firing since hold triggers callback
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    btn.setAttribute("title", options.title || `Hold ${(duration / 1000).toFixed(1)}s to confirm`);
  }

  /* ---------------- 5. Buttons to Progress ---------------- */

  async function runButtonProgress(btn, asyncTask, labels = {}) {
    if (!btn) return asyncTask();
    const originalHtml = btn.innerHTML;
    const busyText = labels.busy || "Working…";
    const doneText = labels.done || "Done ✓";
    btn.disabled = true;
    btn.classList.add("btn-progress-active");
    btn.innerHTML = `<span class="btn-prog-bar" aria-hidden="true"></span><span class="btn-prog-text"><span class="btn-spinner"></span>${busyText}</span>`;

    const bar = btn.querySelector(".btn-prog-bar");
    requestAnimationFrame(() => {
      if (bar) bar.style.width = "74%";
    });

    try {
      const res = await asyncTask();
      if (bar) {
        bar.style.transition = "width 180ms ease-out";
        bar.style.width = "100%";
      }
      btn.classList.add("btn-progress-done");
      btn.querySelector(".btn-prog-text").textContent = doneText;
      await new Promise((r) => setTimeout(r, labels.holdMs ?? 480));
      return res;
    } catch (err) {
      btn.classList.add("btn-progress-error");
      throw err;
    } finally {
      setTimeout(() => {
        btn.classList.remove("btn-progress-active", "btn-progress-done", "btn-progress-error");
        btn.innerHTML = originalHtml;
        btn.disabled = false;
      }, 120);
    }
  }

  /* ---------------- 6. Origin-Aware Menu / Modal ---------------- */

  function openOriginAware(panelEl, triggerEl) {
    if (!panelEl) return;
    let ox = "50%";
    let oy = "50%";
    if (triggerEl && typeof triggerEl.getBoundingClientRect === "function") {
      const tr = triggerEl.getBoundingClientRect();
      const tx = tr.left + tr.width / 2;
      const ty = tr.top + tr.height / 2;
      if (panelEl.classList.contains("modal-backdrop")) {
        const card = panelEl.querySelector(".modal-card");
        panelEl.classList.remove("hidden");
        if (card) {
          const cr = card.getBoundingClientRect();
          card.style.transformOrigin = `${Math.round(tx - cr.left)}px ${Math.round(ty - cr.top)}px`;
          card.classList.remove("origin-pop");
          void card.offsetWidth;
          card.classList.add("origin-pop");
        }
        return;
      }
      const pr = panelEl.getBoundingClientRect();
      ox = `${Math.round(tx - pr.left)}px`;
      oy = `${Math.round(ty - pr.top)}px`;
    }
    panelEl.style.transformOrigin = `${ox} ${oy}`;
    panelEl.classList.remove("hidden", "origin-pop");
    void panelEl.offsetWidth;
    panelEl.classList.add("origin-pop");
  }

  function closeOriginAware(panelEl) {
    if (!panelEl) return;
    panelEl.classList.add("hidden");
  }

  /* ---------------- 7. Search Expand ---------------- */

  function initSearchExpand() {
    document.querySelectorAll(".search-expand").forEach((wrap) => {
      const inp = wrap.querySelector("input");
      if (!inp) return;
      const sync = () => wrap.classList.toggle("has-value", inp.value.trim().length > 0);
      inp.addEventListener("focus", () => wrap.classList.add("is-expanded"));
      inp.addEventListener("blur", () => {
        sync();
        if (!inp.value.trim()) wrap.classList.remove("is-expanded");
      });
      inp.addEventListener("input", sync);
      sync();
    });
    // Quick keyboard '/' focuses active tab search
    document.addEventListener("keydown", (e) => {
      if (e.key !== "/") return;
      const tag = (e.target?.tagName || "").toLowerCase();
      if (tag === "input" || tag === "textarea" || tag === "select") return;
      const activeSearch = document.querySelector(".tab-panel.active .search-expand input");
      if (activeSearch) {
        e.preventDefault();
        activeSearch.focus();
      }
    });
  }

  /* ---------------- 9. Liquid Heart ---------------- */

  function liquidHeartButtonHtml(itemId, label = "Save item") {
    const active = savedHearts.has(itemId);
    const clipId = `lh-${itemId.replace(/[^a-zA-Z0-9_-]/g, "")}`;
    return `
      <button type="button" class="liquid-heart-btn ${active ? "is-loved" : ""}" data-heart-id="${itemId}" aria-pressed="${active}" aria-label="${label}" title="${active ? "Saved" : "Save"}">
        <svg viewBox="0 0 28 28" class="liquid-heart-svg" aria-hidden="true">
          <defs>
            <clipPath id="${clipId}">
              <path d="M14 23.6C13.5 23.6 4.2 17.6 4.2 10.6C4.2 7.2 6.8 4.6 10 4.6C11.9 4.6 13.4 5.6 14 6.9C14.6 5.6 16.1 4.6 18 4.6C21.2 4.6 23.8 7.2 23.8 10.6C23.8 17.6 14.5 23.6 14 23.6Z"/>
            </clipPath>
          </defs>
          <g clip-path="url(#${clipId})">
            <rect class="lh-bg" x="0" y="0" width="28" height="28"/>
            <g class="lh-liquid">
              <path class="lh-wave" d="M-28 10 Q-21 6 -14 10 T0 10 T14 10 T28 10 T42 10 T56 10 V32 H-28 Z"/>
            </g>
          </g>
          <path class="lh-outline" d="M14 23.6C13.5 23.6 4.2 17.6 4.2 10.6C4.2 7.2 6.8 4.6 10 4.6C11.9 4.6 13.4 5.6 14 6.9C14.6 5.6 16.1 4.6 18 4.6C21.2 4.6 23.8 7.2 23.8 10.6C23.8 17.6 14.5 23.6 14 23.6Z"/>
        </svg>
        <span class="lh-burst" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i><i></i></span>
      </button>`;
  }

  function bindLiquidHearts(root = document, onToggle) {
    root.querySelectorAll(".liquid-heart-btn").forEach((btn) => {
      if (btn.dataset.heartBound) return;
      btn.dataset.heartBound = "1";
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const id = btn.dataset.heartId;
        const loved = !savedHearts.has(id);
        if (loved) savedHearts.add(id);
        else savedHearts.delete(id);
        saveSavedSet(savedHearts);

        // Sync every heart sharing this ID
        document.querySelectorAll(`.liquid-heart-btn[data-heart-id="${id}"]`).forEach((b) => {
          b.classList.toggle("is-loved", loved);
          b.setAttribute("aria-pressed", String(loved));
          b.title = loved ? "Saved" : "Save";
          if (loved) {
            b.classList.remove("is-popping");
            void b.offsetWidth;
            b.classList.add("is-popping");
          }
        });
        if (typeof onToggle === "function") onToggle(id, loved, savedHearts.size);
      });
    });
  }

  /* ---------------- 10. Skeleton Handoff ---------------- */

  function skeletonCardsHtml(count = 6, variant = "exam") {
    if (variant === "question") {
      return Array.from({ length: count })
        .map(
          () => `
        <div class="skel-card">
          <div class="skel-row"><span class="skel skel-pill"></span><span class="skel skel-pill"></span><span class="skel skel-pill sm"></span></div>
          <div class="skel skel-line w-90"></div>
          <div class="skel skel-line w-65"></div>
          <div class="skel-row mt-sm"><span class="skel skel-btn"></span><span class="skel skel-btn"></span></div>
        </div>`
        )
        .join("");
    }
    if (variant === "take") {
      return `
        <div class="skel-take">
          <div class="skel-row"><span class="skel skel-pill"></span><span class="skel skel-pill"></span></div>
          <div class="skel skel-title w-85"></div>
          <div class="skel skel-line w-60"></div>
          <div class="skel skel-option"></div>
          <div class="skel skel-option"></div>
          <div class="skel skel-option"></div>
          <div class="skel skel-option"></div>
        </div>`;
    }
    return Array.from({ length: count })
      .map(
        () => `
      <div class="skel-card">
        <div class="skel-row"><span class="skel skel-pill"></span><span class="skel skel-pill sm"></span></div>
        <div class="skel skel-title w-80"></div>
        <div class="skel skel-box"></div>
        <div class="skel skel-line w-70"></div>
        <div class="skel-row mt-sm"><span class="skel skel-line w-40"></span><span class="skel skel-btn"></span></div>
      </div>`
      )
      .join("");
  }

  function revealHandoff(el) {
    if (!el || prefersReduced) return;
    el.classList.remove("handoff-in");
    void el.offsetWidth;
    el.classList.add("handoff-in");
  }

  /* ---------------- Toggle Squash Helper ---------------- */

  function initToggleSquash() {
    document.addEventListener("change", (e) => {
      const inp = e.target;
      if (!inp || inp.type !== "checkbox") return;
      const wrap = inp.closest(".squash-toggle");
      if (wrap) {
        wrap.classList.remove("is-squashing");
        void wrap.offsetWidth;
        wrap.classList.add("is-squashing");
      }
    });
  }

  /* ---------------- Expose API ---------------- */

  window.PCMotion = {
    init() {
      initTheme();
      initGliders();
      initSearchExpand();
      initToggleSquash();
      refreshMagnetic();
      refreshTilt();
    },
    applyTheme,
    updateAllGliders,
    positionGlider,
    refreshMagnetic,
    refreshTilt,
    attachHoldToConfirm,
    runButtonProgress,
    openOriginAware,
    closeOriginAware,
    liquidHeartButtonHtml,
    bindLiquidHearts,
    isSaved: (id) => savedHearts.has(id),
    savedCount: () => savedHearts.size,
    skeletonCardsHtml,
    revealHandoff,
  };
})();
