(() => {
  "use strict";

  const canvas = document.getElementById("unity-canvas");
  const safeAreaProbe = document.getElementById("safe-area");
  const parameters = new URLSearchParams(location.search);
  const hostMuted = parameters.get("mute") === "true";
  const graphicsPreferenceKey = "sas.webGraphicsPreset";
  const defaultGraphicsPreset = 1;
  const resolutionProfile = getResolutionProfile(window.navigator);
  const useWebKitFastAntiAliasing = parameters.get("webglAA") !== "smaa" &&
    isAppleWebKit(window.navigator);
  const requestedDpr = Number(parameters.get("dpr"));
  const explicitDprCap = Number.isFinite(requestedDpr) && requestedDpr > 0
    ? Math.max(0.25, Math.min(requestedDpr, 4)) : null;
  const activePointers = new Set();
  let graphicsPreset = readGraphicsPreset();
  window.ShellsDevicePerformance?.setGraphicsPreset(graphicsPreset);
  let unityModule;
  let pixelRatioQuery;
  let subscriptions = [];
  let observer;
  let interruptionRevision = 0;
  let cancellationRevision = 0;
  let safeAreaRevision = 0;
  let safeInsets = [0, 0, 0, 0];
  let blurred = false;
  let pageHidden = false;
  let interrupted = false;
  let audioBlocked = true;
  let audioGesture = false;
  let managedAudio = false;
  let audio;
  let audioResume;
  let cueRevision = 0;
  const voices = new Set();

  function readGraphicsPreset() {
    switch (parameters.get("quality")?.toLowerCase()) {
      case "potato":
      case "low":
      case "performance": return 0;
      case "default":
      case "medium":
      case "balanced": return 1;
      case "ultra":
      case "high": return 2;
    }
    try {
      const saved = window.localStorage.getItem(graphicsPreferenceKey);
      if (saved === "0" || saved === "1" || saved === "2") return Number(saved);
    } catch {
      // Private or embedded browsing can deny access to storage.
    }
    return defaultGraphicsPreset;
  }

  function getResolutionProfile(nav) {
    const platform = nav.userAgentData?.platform || nav.platform || "";
    const userAgent = nav.userAgent || "";
    const mac = /^Mac/i.test(platform) || /Macintosh/i.test(userAgent);
    // iPadOS can present a desktop Mac UA. Touch alone also occurs on PCs.
    if (nav.userAgentData?.mobile || /^(Android|iOS)$/i.test(platform) ||
        /Android|iPhone|iPad|iPod|Mobile/i.test(userAgent) || (mac && nav.maxTouchPoints > 1)) return "mobile";
    return mac ? "mac" : "desktop";
  }

  function isAppleWebKit(nav) {
    const userAgent = nav.userAgent || "";
    if (!/AppleWebKit\//i.test(userAgent)) return false;
    const platform = nav.userAgentData?.platform || nav.platform || "";
    const mac = /^Mac/i.test(platform) || /Macintosh/i.test(userAgent);
    if (/^iOS$/i.test(platform) || /iPhone|iPad|iPod/i.test(userAgent) || (mac && nav.maxTouchPoints > 1))
      return true;
    return mac && !/(?:Chrome|Chromium|Edg|Edge|OPR|Opera|Firefox|Vivaldi|YaBrowser)\//i.test(userAgent);
  }

  // Own the drawing buffer while CSS owns the full window. Changing the
  // scene's URP scale must never allocate a new browser surface by itself.
  let pixelBudget = 1920 * 1080;
  let maxDimension = 4096;
  let resizeTimer;
  let exactSize;
  let output;

  function measureOutput() {
    const box = canvas.getBoundingClientRect();
    if (!(box.width > 0 && box.height > 0)) return;
    const ratio = window.devicePixelRatio;
    const nativeDpr = Number.isFinite(ratio) && ratio > 0 ? ratio : 1;
    // Prefer exact pixel rounding. Ignore stale monitor or host compositor
    // measurements when the browser's current zoom/density disagrees.
    const exact = exactSize?.dpr === nativeDpr &&
      exactSize.cssWidth === box.width && exactSize.cssHeight === box.height &&
      Math.abs(exactSize.width - box.width * nativeDpr) <= 1 &&
      Math.abs(exactSize.height - box.height * nativeDpr) <= 1;
    const nativeWidth = exact ? exactSize.width : Math.max(1, Math.round(box.width * nativeDpr));
    const nativeHeight = exact ? exactSize.height : Math.max(1, Math.round(box.height * nativeDpr));
    const budgetScale = pixelBudget ? Math.sqrt(pixelBudget / (nativeWidth * nativeHeight)) : 1;
    // A diagnostic ?dpr= cap replaces the budget for repeatable A/B runs.
    const scale = Math.min(1, maxDimension / Math.max(nativeWidth, nativeHeight),
      explicitDprCap === null ? budgetScale : explicitDprCap / nativeDpr);
    output = {
      nativeDpr, nativeWidth, nativeHeight, effectiveDpr: nativeDpr * scale,
      targetWidth: Math.max(1, Math.floor(nativeWidth * scale)),
      targetHeight: Math.max(1, Math.floor(nativeHeight * scale))
    };
  }

  function refreshCanvasResolution() {
    measureOutput();
    if (!output) return;
    const { targetWidth, targetHeight, effectiveDpr } = output;
    // Shrink first on rotation so a portrait-to-landscape switch never
    // transiently allocates a buffer with two long sides.
    if (targetHeight < canvas.height) canvas.height = targetHeight;
    if (targetWidth !== canvas.width) canvas.width = targetWidth;
    if (targetHeight !== canvas.height) canvas.height = targetHeight;
    if (unityModule) unityModule.devicePixelRatio = effectiveDpr;
  }

  function setOutputBudget(pixels) {
    if (!Number.isSafeInteger(pixels) || pixels < 0 || pixels === pixelBudget) return;
    pixelBudget = pixels; // Zero requests native pixels within hardware limits.
    refreshCanvasResolution();
  }

  function outputBudgetInfo() {
    return { ...output, pixelBudget, forcedDpr: explicitDprCap || 0, maxDimension,
      width: canvas.width, height: canvas.height };
  }

  function canvasDevicePixelRatio() {
    return output?.effectiveDpr || 1;
  }

  function observeCanvas(entries) {
    const entry = entries[0], pixels = entry.devicePixelContentBoxSize?.[0];
    exactSize = pixels?.inlineSize && pixels.blockSize ? {
      dpr: window.devicePixelRatio, width: pixels.inlineSize, height: pixels.blockSize,
      cssWidth: entry.contentRect.width, cssHeight: entry.contentRect.height
    } : undefined;
    queueCanvasLayout();
  }

  function queueCanvasLayout() {
    // Coalesce viewport animations and resize drags, especially mobile browser chrome.
    if (resizeTimer !== undefined) window.clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(refreshCanvasLayout, 80);
  }

  // Allocate a bounded surface before the Unity loader creates its WebGL context.
  refreshCanvasResolution();

  function setGraphicsPreset(preset, module) {
    if (!Number.isInteger(preset) || preset < 0 || preset > 2) return;
    if (module) unityModule = module;
    graphicsPreset = preset;
    window.ShellsDevicePerformance?.setGraphicsPreset(preset);
    try {
      window.localStorage.setItem(graphicsPreferenceKey, String(preset));
    } catch {
      // The selection still applies to the current play session.
    }
  }

  function watchPixelRatio() {
    pixelRatioQuery?.removeEventListener?.("change", onPixelRatioChanged);
    pixelRatioQuery = window.matchMedia?.(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
    pixelRatioQuery?.addEventListener?.("change", onPixelRatioChanged);
  }

  function onPixelRatioChanged() {
    watchPixelRatio();
    exactSize = undefined;
    queueCanvasLayout();
  }

  function listen(target, type, handler, capture = false) {
    target.addEventListener(type, handler, capture);
    subscriptions.push(() => target.removeEventListener(type, handler, capture));
  }

  function cancelInput() {
    for (const pointerId of activePointers) {
      if (canvas.hasPointerCapture && canvas.hasPointerCapture(pointerId))
        canvas.releasePointerCapture(pointerId);
    }
    activePointers.clear();
    cancellationRevision++;
  }

  function stopCue() {
    cueRevision++;
    for (const voice of voices) {
      voice.stop();
      voice.disconnect();
    }
    voices.clear();
  }

  function refreshInterruption() {
    const next = blurred || pageHidden || document.hidden;
    if (next && !interrupted) {
      interruptionRevision++;
      cancelInput();
      stopCue();
    }
    interrupted = next;
  }

  function refreshSafeArea() {
    const css = getComputedStyle(safeAreaProbe);
    const box = canvas.getBoundingClientRect();
    const left = parseFloat(css.paddingLeft) || 0;
    const top = parseFloat(css.paddingTop) || 0;
    const right = innerWidth - (parseFloat(css.paddingRight) || 0);
    const bottom = innerHeight - (parseFloat(css.paddingBottom) || 0);
    const clamp = value => Math.min(1, Math.max(0, value));
    const width = Math.max(1, box.width);
    const height = Math.max(1, box.height);
    const next = [
      clamp((left - box.left) / width),
      clamp((top - box.top) / height),
      clamp((box.right - right) / width),
      clamp((box.bottom - bottom) / height)
    ];
    if (next.some((value, edge) => Math.abs(value - safeInsets[edge]) > 0.0001)) {
      safeInsets = next;
      safeAreaRevision++;
    }
  }

  function refreshCanvasLayout() {
    if (resizeTimer !== undefined) window.clearTimeout(resizeTimer);
    resizeTimer = undefined;
    refreshSafeArea();
    refreshCanvasResolution();
  }

  function activateAudio(event) {
    if (!event.isTrusted || interrupted) return;
    audioGesture = true;
    if (managedAudio) return;
    const Audio = window.AudioContext || window.webkitAudioContext;
    if (!Audio) return;
    try {
      audio ||= new Audio();
      if (audio.state !== "running") {
        audioResume = audio.resume().catch(() => {});
      }
    } catch {
      audio = undefined;
      audioResume = undefined;
    }
  }

  function playCue(isShot = false) {
    if (interrupted || audioBlocked || hostMuted || !audio) return;
    if (audio.state !== "running") {
      if (!audioResume) return;
      const request = ++cueRevision;
      const requestedAt = performance.now();
      audioResume.then(() => {
        if (request === cueRevision && performance.now() - requestedAt < 400 && audio.state === "running")
          playCue(isShot);
      });
      return;
    }
    stopCue();
    const now = audio.currentTime;
    const voice = audio.createOscillator();
    const gain = audio.createGain();
    gain.gain.setValueAtTime(0.0001, now);
    const duration = isShot ? 0.110 : 0.180;
    if (isShot) {
      voice.type = "square";
      voice.frequency.setValueAtTime(330, now);
      voice.frequency.exponentialRampToValueAtTime(110, now + 0.075);
      gain.gain.exponentialRampToValueAtTime(0.12, now + 0.002);
    } else {
      voice.type = "triangle";
      voice.frequency.setValueAtTime(494, now);
      voice.frequency.setValueAtTime(659, now + 0.070);
      gain.gain.exponentialRampToValueAtTime(0.090, now + 0.014);
    }
    gain.gain.exponentialRampToValueAtTime(0.0001, now + duration - 0.005);
    voice.connect(gain);
    gain.connect(audio.destination);
    voices.add(voice);
    voice.onended = () => {
      voices.delete(voice);
      voice.disconnect();
      gain.disconnect();
    };
    voice.start(now);
    voice.stop(now + duration);
  }

  function connect(module) {
    if (module) unityModule = module;
    if (module?.canvas) {
      // Query once on connection, never in the render loop.
      const gl = canvas.getContext("webgl2");
      if (gl && !gl.isContextLost()) maxDimension = Math.min(8192, gl.getParameter(gl.MAX_TEXTURE_SIZE),
        gl.getParameter(gl.MAX_RENDERBUFFER_SIZE), ...gl.getParameter(gl.MAX_VIEWPORT_DIMS));
    }
    refreshCanvasResolution();
    if (subscriptions.length) return;
    listen(document, "visibilitychange", () => {
      refreshInterruption();
      refreshCanvasLayout();
    });
    listen(window, "blur", () => {
      blurred = true;
      refreshInterruption();
    });
    listen(window, "focus", () => {
      blurred = false;
      refreshInterruption();
    });
    listen(window, "pagehide", () => {
      pageHidden = true;
      refreshInterruption();
    });
    listen(window, "pageshow", () => {
      pageHidden = false;
      refreshInterruption();
      refreshCanvasLayout();
    });
    listen(window, "resize", queueCanvasLayout);
    listen(document, "fullscreenchange", queueCanvasLayout);
    if (window.visualViewport) listen(window.visualViewport, "resize", queueCanvasLayout);
    if (window.ResizeObserver) {
      observer = new window.ResizeObserver(observeCanvas);
      try { observer.observe(canvas, { box: "device-pixel-content-box" }); }
      catch { observer.observe(canvas); }
    }
    watchPixelRatio();
    listen(canvas, "contextmenu", event => event.preventDefault());
    listen(canvas, "pointerdown", event => {
      // Unity can suppress native mouse focus. A click back into a visible
      // iframe arrives before window.focus, while interrupted is still true.
      if (event.isTrusted && event.button === 0 && event.pointerType !== "touch" &&
          !pageHidden && !document.hidden && (document.activeElement !== canvas || !document.hasFocus()))
        canvas.focus({ preventScroll: true });
      activePointers.add(event.pointerId);
      if (event.isTrusted && canvas.setPointerCapture) {
        try {
          canvas.setPointerCapture(event.pointerId);
        } catch (error) {
          if (error.name !== "NotFoundError") throw error;
        }
      }
      activateAudio(event);
    }, true);
    listen(window, "pointerup", event => activePointers.delete(event.pointerId), true);
    const cancelPointer = event => {
      // Unity's Input System clears an individual canceled touch. This fallback handles
      // a missing release for the last canvas pointer without canceling a different finger.
      if (activePointers.delete(event.pointerId) && activePointers.size === 0) cancellationRevision++;
    };
    listen(window, "pointercancel", cancelPointer, true);
    listen(canvas, "lostpointercapture", cancelPointer);
    listen(canvas, "pointerup", activateAudio, true);
    listen(canvas, "click", activateAudio, true);
    listen(canvas, "keydown", activateAudio, true);
    refreshInterruption();
    refreshCanvasLayout();
  }

  function disconnect() {
    for (const remove of subscriptions) remove();
    subscriptions = [];
    if (observer) observer.disconnect();
    observer = undefined;
    if (resizeTimer !== undefined) window.clearTimeout(resizeTimer);
    resizeTimer = exactSize = undefined;
    pixelRatioQuery?.removeEventListener?.("change", onPixelRatioChanged);
    pixelRatioQuery = undefined;
    unityModule = undefined;
    cancelInput();
    stopCue();
    if (audio) audio.close().catch(() => {});
    audio = undefined;
    audioResume = undefined;
    audioBlocked = true;
    managedAudio = false;
    blurred = false;
    pageHidden = false;
    interrupted = false;
  }

  window.ShellsFoundation = {
    connect,
    disconnect,
    getGraphicsPreset: () => graphicsPreset,
    resolutionProfile,
    useWebKitFastAntiAliasing,
    setGraphicsPreset,
    canvasDevicePixelRatio,
    setOutputBudget,
    outputBudgetInfo,
    isInterrupted: () => interrupted,
    isHostMuted: () => hostMuted,
    hasAudioGesture: () => audioGesture,
    useUnityAudio: () => { managedAudio = true; },
    interruptionRevision: () => interruptionRevision,
    cancellationRevision: () => cancellationRevision,
    safeAreaRevision: () => safeAreaRevision,
    safeInset: edge => safeInsets[edge],
    setAudioBlocked(blocked) {
      audioBlocked = blocked;
      if (blocked) stopCue();
    },
    playCue
  };
})();
