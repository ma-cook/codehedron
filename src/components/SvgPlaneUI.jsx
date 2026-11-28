// ---------------------------------------------------------------------------
// SvgPlaneUI — in-scene object UI for saved SVG plane objects (svg_space).
//
// Mounted by ObjectRenderer for objects with type 'svg_plane' (created by
// svgPlaneService / laid out by svgPlaneLayoutService). Mirrors the ObjectUI
// toolbar pattern used by the other primitives:
//   • header  (H)  — show/hide a title label above the plane. Persisted on
//                    the object as `svgShowHeader` / `svgHeaderText` so it
//                    survives reloads and syncs to other clients.
//   • resize  (↔)  — TransformControls in scale mode; the new scale is
//                    written back through onUpdate on drag end.
//   • AI     (✨)  — opens SpaceChat pre-configured for this plane's SVG
//                    file by dispatching the `svg-plane-ai-chat` window
//                    event (UIOverlay listens and opens the chat bound to
//                    the uploaded file).
//
// The plane body renders the saved SVG drawing (metadata.svgUrl) as a
// canvas-rasterized texture so it stays crisp when scaled up.
// ---------------------------------------------------------------------------

import React, { useRef, useEffect, useState, useCallback, useMemo } from 'react';
import { Html, TransformControls } from '@react-three/drei';
import { useFrame, useThree } from '@react-three/fiber';
import * as THREE from 'three';
import { useObjectsStore, getObjectById } from '../stores';
import { confirmDialog } from '../stores/dialogStore';
import { frameCounter } from '../utils/frameCounter';
import {
  SVG_PLANES_PLAY_EVENT,
  SVG_PLANES_STOP_EVENT,
} from '../services/svgAnimationController';

// World-unit width of an unscaled SVG plane. The layout grid spaces planes
// 100 units apart (SVG_PLANE_SPACING_X), so 60 leaves a comfortable gutter
// between neighbouring planes in the same row.
const SVG_PLANE_BASE_WIDTH = 60;
// Fallback drawing size when metadata.svgCanvasSize is missing.
const DEFAULT_CANVAS_SIZE = { width: 960, height: 540 };
// Cap for the offscreen rasterization so huge drawings stay bounded.
const MAX_TEXTURE_WIDTH = 2048;
// Lower cap while a drawing is animating — frames are re-rasterized many
// times per second, so a bounded texture keeps playback cheap.
const ANIMATION_TEXTURE_MAX_WIDTH = 1024;
// Frame cadence for animated drawings (~10 fps matches the plane lookAt
// throttle and keeps re-rasterization cost low).
const ANIMATION_FRAME_INTERVAL_MS = 100;

// Resolve the saved file name from an svgUrl (last path segment, query
// stripped) → used as the default header label.
function svgFileName(svgUrl) {
  if (!svgUrl) return 'Drawing';
  try {
    const path = String(svgUrl).split('?')[0];
    const name = decodeURIComponent(path.split('/').pop() || '');
    return name.replace(/\.svg$/i, '') || 'Drawing';
  } catch {
    return 'Drawing';
  }
}

const SvgPlaneUI = ({
  id,
  selected,
  onClick,
  onUpdate,
  onMove,
  onDelete,
  onTransformStart,
  onTransformEnd,
}) => {
  // PERFORMANCE: O(1) lookup via objectsById cache (same pattern as Plane).
  const objectData = useObjectsStore(
    useCallback((state) => getObjectById(state, id), [id])
  );

  const groupRef = useRef();
  const meshRef = useRef();
  const { camera } = useThree();
  const lastCameraLookRef = useRef(0);
  const prevTextureRef = useRef(null);
  // Animation playback refs (see beginAnimation below).
  const baseImageRef = useRef(null);
  const frameTimerRef = useRef(null);
  const isAnimatingRef = useRef(false);

  // Ephemeral UI state (not persisted — like Plane's isResizing).
  const [isResizing, setIsResizing] = useState(false);
  const [texture, setTexture] = useState(null);
  const [isAnimating, setIsAnimating] = useState(false);

  const meta = objectData?.metadata || {};
  const svgUrl = meta.svgUrl || objectData?.svgUrl || null;
  const canvasSize = meta.svgCanvasSize ||
    objectData?.svgCanvasSize ||
    DEFAULT_CANVAS_SIZE;
  const canvasW = Number(canvasSize.width) || DEFAULT_CANVAS_SIZE.width;
  const canvasH = Number(canvasSize.height) || DEFAULT_CANVAS_SIZE.height;

  // Header option — persisted on the object (default ON so the file name is
  // visible as soon as a plane is saved).
  const showHeader = objectData?.svgShowHeader !== false;
  const headerLabel = objectData?.svgHeaderText || svgFileName(svgUrl);

  // Plane geometry: fixed aspect from the drawing, scaled by object scale.
  const safeScale = useMemo(() => {
    const s = objectData?.scale;
    return Array.isArray(s) && s.length === 3 && s.every((n) => Number.isFinite(n))
      ? s
      : [1, 1, 1];
  }, [objectData?.scale]);

  // World position of the plane (grid slot from svgPlaneLayoutService).
  const position = useMemo(() => {
    const p = objectData?.position;
    return Array.isArray(p) && p.length === 3 && p.every((n) => Number.isFinite(n))
      ? p
      : [0, 0, 0];
  }, [objectData?.position]);

  const planeWidth = SVG_PLANE_BASE_WIDTH;
  const planeHeight = canvasW > 0 ? (SVG_PLANE_BASE_WIDTH * canvasH) / canvasW : SVG_PLANE_BASE_WIDTH * 0.5625;

  // Rasterize the loaded SVG image into a fresh texture. Browsers rasterize
  // <img> SVGs at their intrinsic size, so redraw onto an upscaled canvas to
  // keep the texture sharp when the plane is zoomed or resized larger. Called
  // once on load and again per frame while the drawing animates.
  const drawSvgFrame = useCallback(() => {
    const img = baseImageRef.current;
    if (!img) return;
    try {
      const outW = Math.min(
        isAnimatingRef.current ? ANIMATION_TEXTURE_MAX_WIDTH : MAX_TEXTURE_WIDTH,
        canvasW * 2
      );
      const outH = Math.max(1, Math.round((outW * canvasH) / canvasW));
      const canvas = document.createElement('canvas');
      canvas.width = outW;
      canvas.height = outH;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0, outW, outH);
      const tex = new THREE.CanvasTexture(canvas);
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.anisotropy = 4;
      tex.needsUpdate = true;
      if (prevTextureRef.current) {
        prevTextureRef.current.dispose();
      }
      prevTextureRef.current = tex;
      setTexture(tex);
    } catch (error) {
      console.error('[SvgPlaneUI] Failed to rasterize SVG texture:', error);
    }
  }, [canvasW, canvasH]);

  // Load the SVG into an offscreen <img> kept in a ref so animated drawings
  // can be re-rasterized frame by frame (see beginAnimation below).
  useEffect(() => {
    if (!svgUrl) return undefined;
    let disposed = false;
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      if (disposed) return;
      baseImageRef.current = img;
      isAnimatingRef.current = false;
      drawSvgFrame();
    };
    img.onerror = (error) => {
      console.error('[SvgPlaneUI] Failed to load SVG:', svgUrl, error);
    };
    img.src = svgUrl;
    return () => {
      disposed = true;
      if (baseImageRef.current === img) baseImageRef.current = null;
    };
  }, [svgUrl, drawSvgFrame]);

  // Dispose the texture on unmount.
  useEffect(() => () => {
    if (prevTextureRef.current) {
      prevTextureRef.current.dispose();
      prevTextureRef.current = null;
    }
  }, []);

  // --- animation playback -------------------------------------------------
  //
  // CSS/SMIL animations inside an <img>-embedded SVG advance on their own,
  // but a canvas drawImage captures them frozen. Toggling the image's CSS
  // `animation` property forces the browser to step the SVG's animation
  // timeline, so each redraw captures the next frame — that is what the
  // interval below does (~10 fps).

  const stopAnimation = useCallback(() => {
    if (frameTimerRef.current != null) {
      window.clearInterval(frameTimerRef.current);
      frameTimerRef.current = null;
    }
    isAnimatingRef.current = false;
    setIsAnimating(false);
  }, []);

  const beginAnimation = useCallback(() => {
    const img = baseImageRef.current;
    if (!img) return; // drawing not loaded yet — nothing to animate
    stopAnimation();
    isAnimatingRef.current = true;
    setIsAnimating(true);
    const captureFrame = () => {
      img.style.animation = 'none';
      void img.getBoundingClientRect(); // flush style before re-enabling
      img.style.animation = '';
      drawSvgFrame();
    };
    captureFrame();
    frameTimerRef.current = window.setInterval(
      captureFrame,
      ANIMATION_FRAME_INTERVAL_MS
    );
  }, [drawSvgFrame, stopAnimation]);

  // Listen for play/stop events from the TopBar play controls (see
  // svgAnimationController). objectId === null means "every plane";
  // otherwise only the addressed plane reacts. A fresh play event restarts
  // cleanly even when this plane is already animating.
  useEffect(() => {
    const handlePlay = (e) => {
      const detail = e?.detail || {};
      if (detail.objectId != null && detail.objectId !== id) return;
      beginAnimation();
    };
    const handleStop = () => stopAnimation();
    window.addEventListener(SVG_PLANES_PLAY_EVENT, handlePlay);
    window.addEventListener(SVG_PLANES_STOP_EVENT, handleStop);
    return () => {
      window.removeEventListener(SVG_PLANES_PLAY_EVENT, handlePlay);
      window.removeEventListener(SVG_PLANES_STOP_EVENT, handleStop);
      stopAnimation();
    };
  }, [id, beginAnimation, stopAnimation]);

  // Billboard toward the camera, throttled like Plane.jsx (10fps).
  useFrame(() => {
    if (groupRef.current) {
      if (frameCounter.shouldUpdate(lastCameraLookRef.current, 100)) {
        groupRef.current.lookAt(camera.position);
        lastCameraLookRef.current = frameCounter.getTime();
      }
    }
  });

  // Persist a partial update — handleObjectUpdate merges it into the object
  // before saving, so untouched fields (svgUrl, grid index…) are preserved.
  const persistUpdates = useCallback(
    (updates) => {
      if (!onUpdate || !id) return;
      onUpdate(id, { type: 'svg_plane', ...updates });
    },
    [onUpdate, id]
  );

  const handleClick = useCallback(
    (e) => {
      e.stopPropagation();
      onClick?.();
    },
    [onClick]
  );

  const handleHeaderToggle = useCallback(() => {
    persistUpdates({ svgShowHeader: !showHeader });
  }, [persistUpdates, showHeader]);

  const handleResizeToggle = useCallback(() => {
    setIsResizing((prev) => !prev);
  }, []);

  // AI button — open SpaceChat bound to this plane's SVG file. The scene has
  // no direct handle on UIOverlay's chat state, so bridge through a window
  // event (same pattern as 'space-objects-cleared' / 'auth:logout').
  const handleAiClick = useCallback(() => {
    window.dispatchEvent(
      new CustomEvent('svg-plane-ai-chat', {
        detail: {
          objectId: id,
          name: headerLabel,
          svgUrl,
          headerText: headerLabel,
        },
      })
    );
  }, [id, headerLabel, svgUrl]);

  const handleDelete = useCallback(async () => {
    const confirmed = await confirmDialog({
      title: 'Delete SVG plane',
      message: 'Delete this saved drawing? The uploaded SVG file stays in storage.',
      confirmLabel: 'Delete plane',
      tone: 'danger',
    });
    if (confirmed) {
      onDelete?.();
    }
  }, [onDelete]);

  // TransformControls (scale mode) — live-update the store for visual
  // feedback, persist the final scale on drag end (Plane.handleScale pattern).
  const handleScale = useCallback(
    (e) => {
      if (!e?.target?.object) return;
      const s = e.target.object.scale;
      const newScale = [s.x, s.y, safeScale[2]];
      const epsilon = 0.0001;
      if (
        Math.abs(newScale[0] - safeScale[0]) < epsilon &&
        Math.abs(newScale[1] - safeScale[1]) < epsilon
      ) {
        return;
      }
      const objectsStore = useObjectsStore.getState();
      objectsStore.setObjects(
        objectsStore.objects.map((obj) =>
          obj.id === id ? { ...obj, scale: newScale } : obj
        )
      );
    },
    [id, safeScale]
  );

  const handleResizeStart = useCallback(() => {
    if (window.orbitControls) window.orbitControls.enabled = false;
    onTransformStart?.(id);
  }, [onTransformStart, id]);

  const handleResizeEnd = useCallback(() => {
    if (window.orbitControls) window.orbitControls.enabled = true;
    const mesh = meshRef.current;
    if (mesh) {
      persistUpdates({ scale: [mesh.scale.x, mesh.scale.y, safeScale[2]] });
    }
    onTransformEnd?.(id);
  }, [persistUpdates, safeScale, onTransformEnd, id]);

  if (!objectData) return null;

  const tools = [
    {
      name: 'header',
      icon: 'H',
      active: showHeader,
      title: showHeader ? 'Hide header' : 'Show header',
      onClick: handleHeaderToggle,
    },
    {
      name: 'resize',
      icon: '↔',
      active: isResizing,
      title: isResizing ? 'Done resizing' : 'Resize plane',
      onClick: handleResizeToggle,
    },
    {
      name: 'ai',
      icon: '✨',
      title: 'Ask AI about this drawing',
      onClick: handleAiClick,
    },
    {
      name: 'animate',
      icon: isAnimating ? '⏹' : '▶',
      active: isAnimating,
      title: isAnimating ? 'Stop animation' : 'Play this drawing’s animation',
      onClick: isAnimating ? stopAnimation : beginAnimation,
    },
    {
      name: 'delete',
      icon: '🗑️',
      title: 'Delete plane',
      onClick: handleDelete,
    },
  ];

  return (
    <group ref={groupRef} position={position}>
      <mesh ref={meshRef} scale={safeScale} onClick={handleClick}>
        <planeGeometry args={[planeWidth, planeHeight]} />
        <meshBasicMaterial
          map={texture}
          color={texture ? '#ffffff' : '#161a20'}
          transparent
          side={THREE.DoubleSide}
          toneMapped={false}
        />
      </mesh>

      {isResizing && meshRef.current && (
        <TransformControls
          object={meshRef}
          mode="scale"
          size={0.8}
          onMouseDown={handleResizeStart}
          onMouseUp={handleResizeEnd}
          onObjectChange={handleScale}
        />
      )}

      {showHeader && (
        <Html
          position={[0, planeHeight / 2 + 2.5, 0]}
          center
          style={{ pointerEvents: 'none' }}
          zIndexRange={[99990, 0]}
        >
          <div
            style={{
              fontSize: '13px',
              fontWeight: 600,
              color: '#fff',
              background: 'rgba(10, 12, 16, 0.72)',
              padding: '2px 10px',
              borderRadius: '4px',
              whiteSpace: 'nowrap',
              border: '1px solid rgba(255,255,255,0.14)',
            }}
          >
            {headerLabel}
          </div>
        </Html>
      )}

      {selected && (
        <Html
          position={[0, planeHeight / 2 + (showHeader ? 6 : 3), 0]}
          center
          style={{ pointerEvents: 'auto' }}
          zIndexRange={[99999, 0]}
        >
          <div
            className="object-ui-content"
            onClick={(e) => e.stopPropagation()}
            style={{
              display: 'flex',
              flexDirection: 'row',
              gap: '4px',
              padding: '4px',
              borderRadius: '4px',
              background: 'var(--panel-bg)',
            }}
          >
            {tools.map((tool) => (
              <button
                key={tool.name}
                className={`face-tool-button ${tool.active ? 'active-tool' : ''}`}
                title={tool.title}
                onClick={(e) => {
                  e.stopPropagation();
                  tool.onClick?.();
                }}
                style={
                  tool.active
                    ? { backgroundColor: '#4CAF50', color: 'white' }
                    : {}
                }
              >
                {tool.icon}
              </button>
            ))}
          </div>
        </Html>
      )}
    </group>
  );
};

SvgPlaneUI.displayName = 'SvgPlaneUI';

export default SvgPlaneUI;
