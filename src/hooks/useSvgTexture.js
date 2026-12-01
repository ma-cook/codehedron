import { useCallback, useEffect, useRef, useState } from 'react';
import * as THREE from 'three';

// ---------------------------------------------------------------------------
// useSvgTexture — rasterizes an SVG file into a square canvas texture for the
// regular plane mesh, and can re-rasterize frames for SMIL/CSS playback.
//
// The drawing is fitted with `contain` semantics (transparent letterboxing) so
// a 16:9 SVG is not stretched onto the plane's square geometry. Playback uses
// the same technique as SvgPlaneUI: an <img>-embedded SVG advances its own
// animation timeline, but a canvas drawImage captures it frozen, so the image's
// CSS `animation` property is flushed to step the timeline before each redraw.
// ---------------------------------------------------------------------------

const DEFAULT_CANVAS_SIZE = { width: 960, height: 540 };
const TEXTURE_MAX_WIDTH = 1024;
const ANIMATION_FRAME_INTERVAL_MS = 100;

export default function useSvgTexture(svgUrl, canvasSize) {
  const canvasW =
    Number(canvasSize?.width) > 0
      ? Number(canvasSize.width)
      : DEFAULT_CANVAS_SIZE.width;
  const canvasH =
    Number(canvasSize?.height) > 0
      ? Number(canvasSize.height)
      : DEFAULT_CANVAS_SIZE.height;

  const imgRef = useRef(null);
  const textureRef = useRef(null);
  const timerRef = useRef(null);

  const [texture, setTexture] = useState(null);
  const [isAnimating, setIsAnimating] = useState(false);

  const drawFrame = useCallback(() => {
    const img = imgRef.current;
    if (!img) return;
    try {
      const side = Math.max(1, Math.round(TEXTURE_MAX_WIDTH));
      // Fit the drawing into the square texture without distortion.
      const fit = Math.min(side / canvasW, side / canvasH);
      const drawW = Math.max(1, Math.round(canvasW * fit));
      const drawH = Math.max(1, Math.round(canvasH * fit));
      const dx = Math.round((side - drawW) / 2);
      const dy = Math.round((side - drawH) / 2);

      const canvas = document.createElement('canvas');
      canvas.width = side;
      canvas.height = side;
      const ctx = canvas.getContext('2d');
      ctx.clearRect(0, 0, side, side);
      ctx.drawImage(img, dx, dy, drawW, drawH);

      const next = new THREE.CanvasTexture(canvas);
      next.colorSpace = THREE.SRGBColorSpace;
      next.anisotropy = 4;
      next.needsUpdate = true;

      if (textureRef.current) {
        textureRef.current.dispose();
      }
      textureRef.current = next;
      setTexture(next);
    } catch (error) {
      console.error('[useSvgTexture] Failed to rasterize SVG texture:', error);
    }
  }, [canvasW, canvasH]);

  const stopAnimation = useCallback(() => {
    if (timerRef.current != null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    setIsAnimating(false);
  }, []);

  const beginAnimation = useCallback(() => {
    const img = imgRef.current;
    if (!img) return;
    stopAnimation();
    setIsAnimating(true);

    const captureFrame = () => {
      img.style.animation = 'none';
      void img.getBoundingClientRect();
      img.style.animation = '';
      drawFrame();
    };

    captureFrame();
    timerRef.current = window.setInterval(
      captureFrame,
      ANIMATION_FRAME_INTERVAL_MS
    );
  }, [drawFrame, stopAnimation]);

  useEffect(() => {
    stopAnimation();

    if (!svgUrl) {
      imgRef.current = null;
      if (textureRef.current) {
        textureRef.current.dispose();
        textureRef.current = null;
      }
      setTexture(null);
      return undefined;
    }

    let disposed = false;
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      if (disposed) return;
      imgRef.current = img;
      drawFrame();
    };
    img.onerror = (error) => {
      console.error('[useSvgTexture] Failed to load SVG:', svgUrl, error);
    };
    img.src = svgUrl;

    return () => {
      disposed = true;
      if (imgRef.current === img) imgRef.current = null;
    };
  }, [svgUrl, drawFrame, stopAnimation]);

  useEffect(
    () => () => {
      if (timerRef.current != null) {
        window.clearInterval(timerRef.current);
        timerRef.current = null;
      }
      if (textureRef.current) {
        textureRef.current.dispose();
        textureRef.current = null;
      }
      imgRef.current = null;
    },
    []
  );

  return { texture, isAnimating, beginAnimation, stopAnimation };
}
