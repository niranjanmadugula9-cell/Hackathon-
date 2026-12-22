/* PaperCraft Studio — Video Lock Proctoring Module
 *
 * Privacy-first local camera & exam-lock safeguards during Take Exam:
 * - Real webcam stream via navigator.mediaDevices.getUserMedia (local only, zero video upload)
 * - Graceful "Demo Proctor Cam" animated canvas fallback when no physical webcam is available
 * - Floating PiP monitor with LIVE status, strike counter (0/3), fullscreen button & Hold-to-End
 * - Tab-switch (visibilitychange), window blur, fullscreen exit & camera-off watchdogs
 * - Copy/paste/right-click deterrent inside #panel-take while locked
 * - Auto-submits on max strikes (default 3) and logs timestamped events with the attempt
 */
(() => {
  "use strict";

  const MAX_STRIKES = 3;

  const vl = {
    active: false,
    mode: "none", // "webcam" | "demo" | "none"
    stream: null,
    canvasRaf: null,
    strikes: 0,
    log: [],
    paused: false,
    inFaceUnlock: false,
    lastViolationAt: 0,
    onAutoSubmit: null,
    onStateChange: null,
    _boundHandlers: null,
    _graceUntil: 0,
  };

  function nowIso() {
    return new Date().toISOString();
  }

  function formatTime(iso) {
    try {
      return new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
    } catch (_) {
      return iso;
    }
  }

  function ensureDom() {
    if (!document.getElementById("video-lock-pip")) {
      const pip = document.createElement("aside");
      pip.id = "video-lock-pip";
      pip.className = "vl-pip hidden";
      pip.setAttribute("aria-label", "Video Lock Proctor Monitor");
      pip.innerHTML = `
        <div class="vl-pip-head">
          <span class="vl-dot" id="vl-live-dot"></span>
          <strong id="vl-pip-label">VIDEO LOCK</strong>
          <span class="vl-strike-pill" id="vl-strike-pill">0 / ${MAX_STRIKES}</span>
        </div>
        <div class="vl-media-box">
          <video id="vl-video" autoplay muted playsinline></video>
          <canvas id="vl-canvas" width="220" height="128" class="hidden"></canvas>
          <span class="vl-privacy-chip">LOCAL ONLY</span>
        </div>
        <div class="vl-pip-actions">
          <button type="button" class="btn btn-secondary btn-sm" id="vl-btn-fullscreen" title="Enter fullscreen lock">Fullscreen</button>
          <button type="button" class="btn btn-secondary btn-sm hold-btn" id="vl-btn-unlock" title="Hold to unlock and end Video Lock">Hold: Unlock</button>
        </div>
      `;
      document.body.appendChild(pip);
    }

    if (!document.getElementById("video-lock-overlay")) {
      const ov = document.createElement("div");
      ov.id = "video-lock-overlay";
      ov.className = "vl-overlay hidden";
      ov.setAttribute("role", "alertdialog");
      ov.setAttribute("aria-modal", "true");
      ov.innerHTML = `
        <div class="vl-overlay-card">
          <div class="vl-shield-badge">VIDEO LOCK PAUSED</div>
          <h2 id="vl-ov-title">Focus Violation Detected</h2>
          <p id="vl-ov-desc">Your exam is paused to protect integrity. Return to fullscreen and keep your camera active to continue.</p>
          <div class="vl-ov-meta">
            <span>Strikes: <strong id="vl-ov-strikes">1 / ${MAX_STRIKES}</strong></span>
            <span>Auto-submit at ${MAX_STRIKES}</span>
          </div>
          <div class="vl-ov-log" id="vl-ov-log"></div>
          <div class="vl-ov-actions">
            <button type="button" class="btn btn-primary" id="vl-btn-resume">Resume Locked Exam</button>
            <button type="button" class="btn btn-secondary" id="vl-btn-recam">Restart Camera</button>
            <button type="button" class="btn btn-secondary" id="vl-btn-ov-faceunlock">FaceUnlock AI</button>
            <button type="button" class="btn btn-secondary" id="vl-btn-ov-unlock">Unlock Video</button>
          </div>
          <details class="vl-faculty-box mt-sm">
            <summary>Faculty Video Unlock Override</summary>
            <form id="vl-faculty-unlock-form" class="compact-form mt-sm">
              <div class="form-row-2">
                <input type="text" id="vl-fac-id" class="input-control mono" placeholder="Faculty User ID" autocomplete="off" required>
                <input type="password" id="vl-fac-pw" class="input-control" placeholder="Password" required>
              </div>
              <button type="submit" class="btn btn-primary btn-sm full-w">Verify &amp; Unlock Video Lock</button>
              <div class="field-hint" id="vl-fac-msg"></div>
            </form>
          </details>
        </div>
      `;
      document.body.appendChild(ov);
    }
  }

  function startDemoCanvas(canvas) {
    canvas.classList.remove("hidden");
    const ctx = canvas.getContext("2d");
    let frame = 0;
    const draw = () => {
      if (!vl.active || vl.mode !== "demo") return;
      frame += 1;
      const w = canvas.width;
      const h = canvas.height;
      const grad = ctx.createLinearGradient(0, 0, w, h);
      grad.addColorStop(0, "#172554");
      grad.addColorStop(0.55, "#2563EB");
      grad.addColorStop(1, "#7C3AED");
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, w, h);

      // Subtle grid
      ctx.strokeStyle = "rgba(255,255,255,0.12)";
      ctx.lineWidth = 1;
      for (let x = 0; x < w; x += 22) {
        ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke();
      }
      for (let y = 0; y < h; y += 22) {
        ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
      }

      // Silhouette badge
      ctx.fillStyle = "rgba(255,255,255,0.88)";
      ctx.beginPath();
      ctx.arc(w / 2, h / 2 - 14, 18, 0, Math.PI * 2);
      ctx.fill();
      ctx.beginPath();
      ctx.arc(w / 2, h / 2 + 28, 30, Math.PI, 0, false);
      ctx.fill();

      // Scanning line
      const sy = ((frame * 1.4) % h);
      ctx.fillStyle = "rgba(56, 189, 248, 0.25)";
      ctx.fillRect(0, sy, w, 3);

      ctx.fillStyle = "#E2E8F0";
      ctx.font = "600 9px monospace";
      ctx.textAlign = "left";
      ctx.fillText("DEMO PROCTOR FEED", 8, 15);
      ctx.textAlign = "right";
      ctx.fillText(new Date().toLocaleTimeString(), w - 8, h - 8);
      ctx.textAlign = "left";
      vl.canvasRaf = requestAnimationFrame(draw);
    };
    draw();
  }

  function stopMedia() {
    if (vl.canvasRaf) {
      cancelAnimationFrame(vl.canvasRaf);
      vl.canvasRaf = null;
    }
    if (vl.stream) {
      vl.stream.getTracks().forEach((t) => {
        try { t.onended = null; t.onmute = null; t.stop(); } catch (_) {}
      });
      vl.stream = null;
    }
    const video = document.getElementById("vl-video");
    if (video) {
      video.srcObject = null;
      video.classList.add("hidden");
    }
    const canvas = document.getElementById("vl-canvas");
    if (canvas) canvas.classList.add("hidden");
  }

  function updateUI() {
    const pip = document.getElementById("video-lock-pip");
    const ov = document.getElementById("video-lock-overlay");
    if (!pip || !ov) return;
    pip.classList.toggle("hidden", !vl.active);
    const pill = document.getElementById("vl-strike-pill");
    if (pill) {
      pill.textContent = `${vl.strikes} / ${MAX_STRIKES}`;
      pill.classList.toggle("warn", vl.strikes > 0 && vl.strikes < MAX_STRIKES);
      pill.classList.toggle("bad", vl.strikes >= MAX_STRIKES);
    }
    const lbl = document.getElementById("vl-pip-label");
    if (lbl) lbl.textContent = vl.mode === "webcam" ? "VIDEO LOCK · CAM" : "VIDEO LOCK · DEMO";
    ov.classList.toggle("hidden", !(vl.active && vl.paused && !vl.inFaceUnlock));
    const ovS = document.getElementById("vl-ov-strikes");
    if (ovS) ovS.textContent = `${vl.strikes} / ${MAX_STRIKES}`;
    const logEl = document.getElementById("vl-ov-log");
    if (logEl) {
      logEl.innerHTML = vl.log.slice(-4).reverse().map((e) =>
        `<div><span class="mono">${formatTime(e.ts)}</span> · <strong>${e.type}</strong> — ${e.detail}</div>`
      ).join("");
    }
    if (typeof vl.onStateChange === "function") vl.onStateChange(getAudit());
  }

  function triggerViolation(type, detail) {
    if (!vl.active || vl.inFaceUnlock) return;
    const now = Date.now();
    if (now < vl._graceUntil) return;
    // Debounce twin blur + visibilitychange events within 1.4s
    if (now - vl.lastViolationAt < 1400) return;
    vl.lastViolationAt = now;

    vl.strikes += 1;
    vl.log.push({ ts: nowIso(), type, detail });
    vl.paused = true;

    const title = document.getElementById("vl-ov-title");
    const desc = document.getElementById("vl-ov-desc");
    if (title) title.textContent = `${type} (${vl.strikes} / ${MAX_STRIKES})`;
    if (desc) desc.textContent = detail;
    updateUI();

    if (vl.strikes >= MAX_STRIKES && typeof vl.onAutoSubmit === "function") {
      const cb = vl.onAutoSubmit;
      setTimeout(() => {
        if (vl.active) {
          stop();
          cb(type);
        }
      }, 900);
    }
  }

  function attachListeners() {
    detachListeners();
    const onVis = () => {
      if (document.hidden) triggerViolation("Tab Switch", "Browser tab or window was hidden during the locked exam.");
    };
    const onBlur = () => {
      triggerViolation("Window Focus Lost", "Another window or app gained focus during Video Lock.");
    };
    const onFs = () => {
      if (!document.fullscreenElement && vl.active && Date.now() >= vl._graceUntil) {
        triggerViolation("Fullscreen Exited", "Fullscreen lock was exited before submitting the exam.");
      }
    };
    const onBlock = (e) => {
      if (!vl.active) return;
      const takePanel = document.getElementById("panel-take");
      if (takePanel && takePanel.contains(e.target)) {
        e.preventDefault();
      }
    };
    document.addEventListener("visibilitychange", onVis);
    window.addEventListener("blur", onBlur);
    document.addEventListener("fullscreenchange", onFs);
    document.addEventListener("contextmenu", onBlock);
    document.addEventListener("copy", onBlock);
    document.addEventListener("paste", onBlock);
    vl._boundHandlers = { onVis, onBlur, onFs, onBlock };
  }

  function detachListeners() {
    if (!vl._boundHandlers) return;
    const { onVis, onBlur, onFs, onBlock } = vl._boundHandlers;
    document.removeEventListener("visibilitychange", onVis);
    window.removeEventListener("blur", onBlur);
    document.removeEventListener("fullscreenchange", onFs);
    document.removeEventListener("contextmenu", onBlock);
    document.removeEventListener("copy", onBlock);
    document.removeEventListener("paste", onBlock);
    vl._boundHandlers = null;
  }

  function wireControls() {
    ensureDom();
    const fsBtn = document.getElementById("vl-btn-fullscreen");
    if (fsBtn && !fsBtn.dataset.wired) {
      fsBtn.dataset.wired = "1";
      fsBtn.addEventListener("click", () => {
        vl._graceUntil = Date.now() + 1200;
        document.documentElement.requestFullscreen?.().catch(() => {});
      });
    }
    const resumeBtn = document.getElementById("vl-btn-resume");
    if (resumeBtn && !resumeBtn.dataset.wired) {
      resumeBtn.dataset.wired = "1";
      resumeBtn.addEventListener("click", () => {
        vl._graceUntil = Date.now() + 1200;
        vl.paused = false;
        document.documentElement.requestFullscreen?.().catch(() => {});
        updateUI();
      });
    }
    const recamBtn = document.getElementById("vl-btn-recam");
    if (recamBtn && !recamBtn.dataset.wired) {
      recamBtn.dataset.wired = "1";
      recamBtn.addEventListener("click", async () => {
        vl._graceUntil = Date.now() + 2000;
        await acquireCamera(vl.mode === "webcam");
        vl.paused = false;
        updateUI();
      });
    }
    const unlockBtn = document.getElementById("vl-btn-unlock");
    if (unlockBtn && !unlockBtn.dataset.wired) {
      unlockBtn.dataset.wired = "1";
      const doUnlock = () => unlock("Manual Unlock (PiP Hold)");
      if (window.PCMotion && window.PCMotion.attachHoldToConfirm) {
        window.PCMotion.attachHoldToConfirm(unlockBtn, doUnlock, { duration: 850, title: "Hold to unlock Video Lock" });
      } else {
        unlockBtn.addEventListener("click", doUnlock);
      }
    }
    const ovFuBtn = document.getElementById("vl-btn-ov-faceunlock");
    if (ovFuBtn && !ovFuBtn.dataset.wired) {
      ovFuBtn.dataset.wired = "1";
      ovFuBtn.addEventListener("click", () => {
        enterFaceUnlock();
        window.PCExt?.activateExtraTab?.("faceunlock");
      });
    }
    const ovUnlockBtn = document.getElementById("vl-btn-ov-unlock");
    if (ovUnlockBtn && !ovUnlockBtn.dataset.wired) {
      ovUnlockBtn.dataset.wired = "1";
      ovUnlockBtn.addEventListener("click", () => {
        if (vl.required && !vl.facultyOverrideAllowed) {
          const box = document.querySelector(".vl-faculty-box");
          if (box) box.open = true;
          const msg = document.getElementById("vl-fac-msg");
          if (msg) msg.textContent = "This exam requires Video Lock — ask Faculty to unlock below.";
          return;
        }
        unlock("Manual Unlock (Overlay)");
      });
    }
    const facForm = document.getElementById("vl-faculty-unlock-form");
    if (facForm && !facForm.dataset.wired) {
      facForm.dataset.wired = "1";
      facForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        const msg = document.getElementById("vl-fac-msg");
        const uid = (document.getElementById("vl-fac-id")?.value || "").trim();
        const pw = document.getElementById("vl-fac-pw")?.value || "";
        if (msg) msg.textContent = "Verifying with Faculty Portal…";
        try {
          const headers = { "Content-Type": "application/json" };
          const tok = sessionStorage.getItem("pc_portal_token") || localStorage.getItem("pc_token") || "";
          if (tok) headers["Authorization"] = `Bearer ${tok}`;
          const res = await fetch("/api/video-lock/verify-unlock", {
            method: "POST",
            headers,
            body: JSON.stringify({ user_id: uid, password: pw }),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) {
            if (msg) msg.textContent = data.detail || "Invalid Faculty credentials.";
            return;
          }
          document.getElementById("vl-fac-pw").value = "";
          if (msg) msg.textContent = "";
          unlock(`Unlocked by Faculty (${data.authorized_by || uid})`);
        } catch (err) {
          if (msg) msg.textContent = "Verification failed — try again.";
        }
      });
    }
  }

  async function acquireCamera(preferReal) {
    stopMedia();
    const video = document.getElementById("vl-video");
    const canvas = document.getElementById("vl-canvas");
    if (preferReal && navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
      try {
        vl._graceUntil = Date.now() + 3000; // permission dialog triggers blur!
        const stream = await navigator.mediaDevices.getUserMedia({ video: { width: 320, height: 180 }, audio: false });
        vl.stream = stream;
        vl.mode = "webcam";
        if (video) {
          video.classList.remove("hidden");
          video.srcObject = stream;
          await video.play().catch(() => {});
        }
        stream.getVideoTracks().forEach((t) => {
          t.onended = () => triggerViolation("Camera Turned Off", "Your webcam stream stopped during the locked exam.");
          t.onmute = () => triggerViolation("Camera Blocked", "Your webcam feed was muted or covered.");
        });
        return { ok: true, mode: "webcam" };
      } catch (err) {
        return { ok: false, error: err && err.message ? err.message : "Camera permission denied or no webcam detected." };
      }
    }
    vl.mode = "demo";
    if (canvas) startDemoCanvas(canvas);
    return { ok: true, mode: "demo" };
  }

  async function start({ mode = "webcam", required = false, onAutoSubmit = null, onStateChange = null, onUnlock = null } = {}) {
    wireControls();
    vl.strikes = 0;
    vl.required = !!required;
    vl.log = [{ ts: nowIso(), type: "Lock Started", detail: mode === "webcam" ? "Webcam Video Lock engaged." : "Demo Proctor Video Lock engaged." }];
    vl.paused = false;
    vl.lastViolationAt = 0;
    vl.onAutoSubmit = onAutoSubmit;
    vl.onStateChange = onStateChange;
    vl.onUnlock = onUnlock;
    vl.active = true;

    const camRes = await acquireCamera(mode === "webcam");
    if (!camRes.ok) {
      vl.active = false;
      stopMedia();
      return camRes;
    }

    vl._graceUntil = Date.now() + 1800;
    document.documentElement.requestFullscreen?.().catch(() => {});
    attachListeners();
    updateUI();
    return { ok: true, mode: vl.mode };
  }

  function unlock(reason = "Manual Unlock") {
    if (!vl.active) return false;
    vl.log.push({ ts: nowIso(), type: "Video Unlocked", detail: reason });
    const cb = vl.onUnlock;
    stop();
    if (typeof cb === "function") cb(reason);
    if (window.PCVideoLockNotify) window.PCVideoLockNotify(`Video Lock unlocked (${reason}). Audit log retained.`);
    return true;
  }

  function stop() {
    vl.active = false;
    vl.paused = false;
    vl.inFaceUnlock = false;
    detachListeners();
    stopMedia();
    if (document.fullscreenElement) {
      document.exitFullscreen?.().catch(() => {});
    }
    updateUI();
  }

  function enterFaceUnlock() {
    if (!vl.active) return false;
    vl.inFaceUnlock = true;
    updateUI();
    return true;
  }

  function returnFromFaceUnlock() {
    if (!vl.inFaceUnlock) return false;
    vl.inFaceUnlock = false;
    vl._graceUntil = Date.now() + 1500;
    updateUI();
    return true;
  }

  function simulateViolation() {
    if (!vl.active) return false;
    vl._graceUntil = 0;
    vl.lastViolationAt = 0;
    triggerViolation("Simulated Focus Check", "Demo test triggered a Video Lock violation pause.");
    return true;
  }

  function getAudit() {
    const used = vl.log.length > 0;
    return {
      active: vl.active,
      mode: vl.mode,
      required: !!vl.required,
      video_lock_used: used,
      violation_count: vl.strikes,
      proctor_log: vl.log.slice(),
    };
  }

  function resetAudit() {
    vl.strikes = 0;
    vl.log = [];
    vl.mode = "none";
    vl.required = false;
    vl.inFaceUnlock = false;
    updateUI();
  }

  window.PCVideoLock = { start, stop, unlock, enterFaceUnlock, returnFromFaceUnlock, simulateViolation, getAudit, resetAudit, MAX_STRIKES };
})();
