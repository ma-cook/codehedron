// ---------------------------------------------------------------------------
// HomeSpaceViewer — read-only 3D backdrop for the pre-login landing page.
//
// Loads the space flagged "Home" (forced public server-side) and renders it
// with the app's real ObjectsRenderer + ConnectionsRenderer in a fully
// passive mode: every interaction handler is a no-op, so objects can be seen
// but never edited. Falls back silently (grid-only backdrop) when no Home
// space exists, it was deleted, or it isn't publicly readable.
//
// Store hygiene matters here: the landing and the diagram app share
// objectsStore/connectionStore, so the viewer resets them before populating
// and on teardown — entering a space from the landing therefore starts clean
// (the diagram's own space-switch reset only fires when switching BETWEEN
// spaces, not on first entry).
// ---------------------------------------------------------------------------

import { memo, useCallback, useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { useThree } from '@react-three/fiber';
import { OrbitControls } from '@react-three/drei';
import ObjectsRenderer from '../components/ObjectsRenderer';
import ConnectionsRenderer from '../components/ConnectionsRenderer';
import useAuthStore from '../stores/authStore';
import useSceneStore from '../stores/sceneStore';
import useObjectsStore from '../stores/objectsStore';
import useConnectionStore from '../stores/connectionStore';
import {
  fetchHomeSpace,
  fetchHomeSpaceContent,
} from '../services/homeSpaceService';

const noop = () => {};

// Frame the camera so the whole space fits: target the content centroid,
// pull back by the bounding-sphere radius.
function frameCameraOnContent(camera, controls, objects) {
  const box = new THREE.Box3();
  for (const obj of objects) {
    if (Array.isArray(obj.position) && obj.position.length === 3) {
      box.expandByPoint(new THREE.Vector3(...obj.position));
    }
  }
  if (box.isEmpty()) return false;

  const center = box.getCenter(new THREE.Vector3());
  const radius = Math.max(box.getSize(new THREE.Vector3()).length() / 2, 100);
  const distance = radius * 2.2;

  camera.near = 0.1;
  camera.far = Math.max(50000, distance * 4);
  camera.position.set(
    center.x + distance * 0.45,
    center.y + distance * 0.5,
    center.z + distance
  );
  camera.lookAt(center);
  camera.updateProjectionMatrix();

  if (controls) {
    controls.target.copy(center);
    controls.update();
  }
  return true;
}

const HomeSpaceViewer = memo(function HomeSpaceViewer() {
  const user = useAuthStore((s) => s.user);
  const isAuthReady = useAuthStore((s) => s.isAuthReady);
  const invalidate = useThree((s) => s.invalidate);
  const camera = useThree((s) => s.camera);

  const [ready, setReady] = useState(false);
  const [viewerObjects, setViewerObjects] = useState([]);
  const controlsRef = useRef(null);
  // Pre-login only — the viewer unmount-gates on login state changes.
  const active = isAuthReady && !user;

  const handleControlsChange = useCallback(() => invalidate(), [invalidate]);

  // Load/teardown keyed on the gate: when it closes (login while viewing, or
  // unmount on navigation), stores are handed back clean and the frameloop
  // restored — the diagram app's own space-switch reset does NOT fire on
  // first entry from the landing, so this cleanup is load-bearing.
  useEffect(() => {
    if (!active) {
      useObjectsStore.getState().resetObjects();
      useConnectionStore.getState().resetConnections();
      useConnectionStore.setState({ connectionsVisible: false });
      useSceneStore.getState().setLandingFrameloop('never');
      useSceneStore.getState().setHomeSpaceActive(false);
      setReady(false);
      setViewerObjects([]);
      return undefined;
    }

    let cancelled = false;
    const setLandingFrameloop = useSceneStore.getState().setLandingFrameloop;
    const setHomeSpaceActive = useSceneStore.getState().setHomeSpaceActive;

    (async () => {
      const home = await fetchHomeSpace();
      if (cancelled) return;
      if (!home) return; // no Home assigned — grid-only backdrop

      const { objects: homeObjects, connections } = await fetchHomeSpaceContent(
        home.id,
        home.ownerId
      );
      if (cancelled) return;

      useObjectsStore.getState().resetObjects();
      useConnectionStore.getState().resetConnections();

      if (!homeObjects.length) return; // empty Home space — grid-only

      useObjectsStore.getState().setObjects(homeObjects);
      if (connections.length > 0) {
        useConnectionStore.getState().bulkAddConnections(connections);
      }
      // The backdrop must show lines regardless of the global toggle.
      useConnectionStore.setState({ connectionsVisible: true });

      setViewerObjects(homeObjects);
      setReady(true);
      setLandingFrameloop('demand');
      setHomeSpaceActive(true);
      // One frame after the renderers have mounted; framing happens in the
      // camera effect below once controls exist.
      invalidate();
    })();

    return () => {
      cancelled = true;
    };
  }, [active, invalidate]);

  // Frame once controls exist and content is ready.
  useEffect(() => {
    if (!ready) return;
    const controls = controlsRef.current;
    if (controls && frameCameraOnContent(camera, controls, viewerObjects)) {
      controls.update();
    }
    invalidate();
  }, [ready, viewerObjects, camera, invalidate]);

  if (!active || !ready) return null;

  return (
    <>
      <OrbitControls
        ref={controlsRef}
        makeDefault
        enableDamping
        dampingFactor={0.08}
        onChange={handleControlsChange}
      />
      <ObjectsRenderer
        objects={viewerObjects}
        selectedId={null}
        handleObjectClick={noop}
        handleObjectMove={noop}
        handleObjectUpdate={noop}
        disableOrbitControls={noop}
        enableOrbitControls={noop}
        handleFaceIndicatorClick={noop}
        handleFaceClick={noop}
        showAllCubesIndicators={false}
        activeIndicator={null}
        indicatorMode={null}
        selectedIndicators={null}
        handleIndicatorDeselected={noop}
        registerTransformingObject={noop}
        handleObjectMatrixChanged={noop}
        handleIndicatorSelected={noop}
        globalIndicatorSelected={false}
        handleObjectDelete={noop}
        user={null}
        currentSpaceId={null}
        getTransformStartPosition={noop}
        checkPositionJitter={noop}
        useLOD={true}
        onCodeToggle={noop}
      />
      <ConnectionsRenderer
        objects={viewerObjects}
        onLineStyleChange={noop}
        onLineColorChange={noop}
        onConnectionClick={noop}
        onLineTextClick={noop}
        onLineTextSubmit={noop}
        onLineTextStyleChange={noop}
      />
    </>
  );
});

HomeSpaceViewer.displayName = 'HomeSpaceViewer';

export default HomeSpaceViewer;
