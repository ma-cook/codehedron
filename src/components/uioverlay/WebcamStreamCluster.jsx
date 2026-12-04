import React, { useCallback, useEffect, useRef } from 'react';
import { useUIOverlayStore } from '../../stores';

/**
 * Pinned webcam overlay — floats the webcam stream over the space while a
 * plane has it pinned. Memoized and self-subscribing to
 * pinnedWebcamPlaneId only, so overlay-wide re-renders never reach it and
 * no media session is disturbed by UI churn.
 */
const WebcamStreamCluster = () => {
  const pinnedWebcamPlaneId = useUIOverlayStore((state) => state.pinnedWebcamPlaneId);
  const clearPinnedWebcam = useUIOverlayStore((state) => state.clearPinnedWebcam);
  const pinnedVideoRef = useRef(null);
  const pinnedStreamRef = useRef(null);

  useEffect(() => {
    if (!pinnedWebcamPlaneId) {
      // Clean up stream when unpinned
      if (pinnedStreamRef.current) {
        pinnedStreamRef.current.getTracks().forEach((t) => t.stop());
        pinnedStreamRef.current = null;
      }
      if (pinnedVideoRef.current) {
        pinnedVideoRef.current.srcObject = null;
      }
      return;
    }

    let cancelled = false;
    navigator.mediaDevices
      .getUserMedia({ video: true, audio: false })
      .then((stream) => {
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        pinnedStreamRef.current = stream;
        if (pinnedVideoRef.current) {
          pinnedVideoRef.current.srcObject = stream;
        }
      })
      .catch((err) => {
        console.error('Failed to get webcam for pinned overlay:', err);
      });

    return () => {
      cancelled = true;
      if (pinnedStreamRef.current) {
        pinnedStreamRef.current.getTracks().forEach((t) => t.stop());
        pinnedStreamRef.current = null;
      }
    };
  }, [pinnedWebcamPlaneId]);

  const handleUnpinWebcam = useCallback(() => {
    clearPinnedWebcam();
  }, [clearPinnedWebcam]);

  if (!pinnedWebcamPlaneId) return null;

  return (
    <div className="pinned-webcam-overlay">
      <video
        ref={pinnedVideoRef}
        autoPlay
        playsInline
        muted
        className="pinned-webcam-video"
      />
      <button
        className="pinned-webcam-close"
        onClick={handleUnpinWebcam}
        title="Unpin webcam"
      >
        ✕
      </button>
    </div>
  );
};

WebcamStreamCluster.displayName = 'WebcamStreamCluster';

export default React.memo(WebcamStreamCluster);
