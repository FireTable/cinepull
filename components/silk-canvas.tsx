"use client";

import { useEffect, useRef } from "react";

interface SilkCanvasProps {
  focusActive?: boolean;
  pulling?: boolean;
  distillPulseKey?: number;
}

export function SilkCanvas({
  focusActive = false,
  pulling = false,
  distillPulseKey = 0,
}: SilkCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const targetFocusRef = useRef(focusActive ? 1 : 0);
  const targetFlowRef = useRef(pulling ? 3.2 : 1);
  const distillSurgeRef = useRef(0);
  const reducedMotionRef = useRef(false);

  useEffect(() => {
    targetFocusRef.current = focusActive ? 1 : 0;
  }, [focusActive]);

  useEffect(() => {
    targetFlowRef.current = pulling ? 3.2 : 1;
  }, [pulling]);

  useEffect(() => {
    if (distillPulseKey > 0 && !reducedMotionRef.current) {
      distillSurgeRef.current = 1;
    }
  }, [distillPulseKey]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const metaTheme = document.querySelector('meta[name="color-scheme"]') as HTMLMetaElement | null;
    const darkMql = window.matchMedia("(prefers-color-scheme: dark)");
    const reducedMotionMql = window.matchMedia("(prefers-reduced-motion: reduce)");
    reducedMotionRef.current = reducedMotionMql.matches;

    const q = new URLSearchParams(window.location.search);
    const rawT = Number(q.get("t"));
    const seedPhase = Number.isFinite(rawT) && rawT !== 0 ? rawT : 2.4;

    let pointerX = 0.5;
    let pointerY = 0.5;
    let smoothX = 0.5;
    let smoothY = 0.5;
    let focusEnergy = 0;
    let flowSpeed = 1;
    let simTime = seedPhase;
    let rafId: number | null = null;
    let lastTs = performance.now();

    function resolvedScheme(): "light" | "dark" {
      const content = metaTheme?.content;
      if (content === "light" || content === "dark") return content;
      return darkMql.matches ? "dark" : "light";
    }

    function resizeCanvas() {
      if (!canvas || !ctx) return;
      const w = window.innerWidth;
      const h = window.innerHeight;
      if (w <= 0 || h <= 0) {
        canvas.width = 0;
        canvas.height = 0;
        return;
      }
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.floor(w * dpr);
      canvas.height = Math.floor(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    function drawSilkFrame(tVal: number) {
      if (!canvas || !ctx) return;
      const w = window.innerWidth;
      const h = window.innerHeight;
      if (w <= 0 || h <= 0 || canvas.width <= 0 || canvas.height <= 0) return;

      const isDark = resolvedScheme() === "dark";
      const isReduced = reducedMotionMql.matches;
      ctx.clearRect(0, 0, w, h);

      if (!isReduced) {
        smoothX += (pointerX - smoothX) * 0.06;
        smoothY += (pointerY - smoothY) * 0.06;
        focusEnergy += (targetFocusRef.current - focusEnergy) * 0.08;
        distillSurgeRef.current *= 0.92;
        flowSpeed += (targetFlowRef.current - flowSpeed) * 0.06;
      } else {
        smoothX = 0.5;
        smoothY = 0.5;
        focusEnergy = 0;
        distillSurgeRef.current = 0;
        flowSpeed = 1;
      }

      const surge = distillSurgeRef.current;
      const outerRadius = Math.max(1, Math.max(w, h) * 0.72);
      const innerRadius = Math.max(0.5, Math.min(w * 0.05, outerRadius * 0.5));

      const atm = ctx.createRadialGradient(
        w * (0.64 + (smoothX - 0.5) * 0.06),
        h * (0.34 + (smoothY - 0.5) * 0.06),
        innerRadius,
        w * 0.55,
        h * 0.45,
        outerRadius,
      );
      if (isDark) {
        atm.addColorStop(0, "rgba(232, 180, 136, 0.11)");
        atm.addColorStop(0.45, "rgba(116, 148, 255, 0.08)");
        atm.addColorStop(1, "rgba(10, 10, 14, 0)");
      } else {
        atm.addColorStop(0, "rgba(218, 134, 96, 0.11)");
        atm.addColorStop(0.48, "rgba(92, 114, 214, 0.08)");
        atm.addColorStop(1, "rgba(247, 246, 242, 0)");
      }
      ctx.fillStyle = atm;
      ctx.fillRect(0, 0, w, h);

      const ribbons = 26;
      const steps = 44;
      const centerPull = focusEnergy * 0.14 + surge * 0.34;
      const ampScale = (1 - surge * 0.32) * (h * 0.16);

      for (let r = 0; r < ribbons; r++) {
        const u = r / (ribbons - 1);
        const phase = tVal + u * 2.15;
        const spread = (u - 0.5) * h * (0.42 - centerPull * 0.22);

        ctx.beginPath();
        for (let s = 0; s <= steps; s++) {
          const p = s / steps;
          const x = -w * 0.08 + p * (w * 1.16);
          const arch = h * (0.68 - p * 0.38) - Math.sin(p * Math.PI) * h * 0.11;
          const wave1 =
            Math.sin(p * 4.4 + phase) * ampScale * (0.45 + 0.55 * Math.sin(p * Math.PI));
          const wave2 = Math.cos(p * 2.3 - phase * 0.7 + u * 3.1) * (ampScale * 0.48);
          const pointerBend =
            Math.exp(-Math.pow((p - smoothX) * 2.6, 2)) * (smoothY - 0.5) * h * 0.12;
          const y = arch + spread + wave1 + wave2 + pointerBend;
          if (s === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }

        const grad = ctx.createLinearGradient(0, h * 0.7, w, h * 0.25);
        const edgeFade = Math.sin(u * Math.PI);
        const alpha = 0.09 + 0.24 * edgeFade + surge * 0.16 + focusEnergy * 0.06;

        if (isDark) {
          grad.addColorStop(0, `rgba(116, 148, 255, ${(alpha * 0.75).toFixed(3)})`);
          grad.addColorStop(0.5, `rgba(232, 180, 136, ${alpha.toFixed(3)})`);
          grad.addColorStop(1, `rgba(235, 232, 245, ${(alpha * 0.8).toFixed(3)})`);
        } else {
          grad.addColorStop(0, `rgba(92, 114, 214, ${(alpha * 0.72).toFixed(3)})`);
          grad.addColorStop(0.52, `rgba(218, 134, 96, ${(alpha * 0.92).toFixed(3)})`);
          grad.addColorStop(1, `rgba(176, 112, 142, ${(alpha * 0.68).toFixed(3)})`);
        }

        ctx.strokeStyle = grad;
        ctx.lineWidth = r % 4 === 0 ? 1.5 : 0.9;
        ctx.stroke();
      }
    }

    function stopLoop() {
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
    }

    function tick(now: number) {
      rafId = null;
      if (reducedMotionMql.matches) {
        drawSilkFrame(simTime);
        return;
      }
      const dt = Math.min(Math.max(0, (now - lastTs) / 1000), 0.05);
      lastTs = now;
      simTime += dt * 0.36 * flowSpeed;
      drawSilkFrame(simTime);
      rafId = requestAnimationFrame(tick);
    }

    function startLoop() {
      if (reducedMotionMql.matches) {
        stopLoop();
        drawSilkFrame(simTime);
        return;
      }
      if (rafId === null) {
        lastTs = performance.now();
        rafId = requestAnimationFrame(tick);
      }
    }

    const onResize = () => {
      resizeCanvas();
      drawSilkFrame(simTime);
    };

    const onPointerMove = (e: PointerEvent) => {
      if (reducedMotionMql.matches) return;
      const w = window.innerWidth;
      const h = window.innerHeight;
      if (w > 0 && h > 0) {
        pointerX = e.clientX / w;
        pointerY = e.clientY / h;
      }
    };

    const onVisibilityChange = () => {
      if (!document.hidden) {
        lastTs = performance.now();
        if (reducedMotionMql.matches) {
          drawSilkFrame(simTime);
        }
      }
    };

    const onThemeSignal = () => {
      drawSilkFrame(simTime);
    };

    const onStorage = (e: StorageEvent) => {
      if (e.key === "cinepull:color-scheme") {
        drawSilkFrame(simTime);
      }
    };

    const onReducedMotionChange = () => {
      reducedMotionRef.current = reducedMotionMql.matches;
      if (reducedMotionMql.matches) {
        stopLoop();
        drawSilkFrame(simTime);
      } else {
        startLoop();
      }
    };

    const observer = metaTheme
      ? new MutationObserver(() => {
          drawSilkFrame(simTime);
        })
      : null;

    if (observer && metaTheme) {
      observer.observe(metaTheme, { attributes: true, attributeFilter: ["content"] });
    }

    resizeCanvas();
    drawSilkFrame(simTime);
    if (!reducedMotionMql.matches) {
      startLoop();
    }

    window.addEventListener("resize", onResize);
    window.addEventListener("pointermove", onPointerMove, { passive: true });
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("storage", onStorage);
    darkMql.addEventListener("change", onThemeSignal);
    reducedMotionMql.addEventListener("change", onReducedMotionChange);

    return () => {
      stopLoop();
      observer?.disconnect();
      window.removeEventListener("resize", onResize);
      window.removeEventListener("pointermove", onPointerMove);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("storage", onStorage);
      darkMql.removeEventListener("change", onThemeSignal);
      reducedMotionMql.removeEventListener("change", onReducedMotionChange);
    };
  }, []);

  return <canvas ref={canvasRef} id="silkCanvas" className="silk-canvas" aria-hidden="true" />;
}
