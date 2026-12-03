import { useState, useCallback, useEffect, useRef } from 'react';
import LandingApp from './landing/LandingApp';
import DiagramApp from './App.jsx';
import SharedCanvas from './components/SharedCanvas';
import DialogHost from './components/DialogHost';
import SvgDrawOverlay2D from './components/SvgDrawOverlay2D';
import HtmlBuilderOverlay from './components/HtmlBuilderOverlay';
import useSceneStore from './stores/sceneStore';
import useObjectsStore from './stores/objectsStore';
import useConnectionStore from './stores/connectionStore';
import useDiagramStore from './stores/diagramStore';
import useCodeStore from './stores/codeStore';
import useSpatialManagerStore from './stores/spatialManagerStore';
import useAuthStore from './stores/authStore';
import useSpaceManagerStore from './stores/spaceManagerStore';
import useSvgDrawStore from './stores/svgDrawStore';
import useHtmlBuilderStore from './stores/htmlBuilderStore';
import { getContentStore } from './services/context/contentStore';
import { clearAllCellCaches } from './services/cellObjectCache';
import {
  resolveUpgradeSpace,
  migrateTrialObjects,
} from './services/trialUpgradeService';

const setPageIndexable = (indexable) => {
  const robots = document.querySelector('meta[name="robots"]');
  if (robots) {
    robots.setAttribute('content', indexable ? 'index, follow' : 'noindex, nofollow');
  }
};

const isIndexableLocation = () =>
  !window.location.hostname.endsWith('.pages.dev') &&
  window.location.search.length <= 1;

/**
 * Space types recognized by the app shell. Must stay in sync with
 * VALID_SPACE_TYPES in backend/src/api/spaces.js (the API rejects anything
 * else on create/update) and the <option> list in CreateSpacePopup.
 */
const VALID_SPACE_TYPES = [
  'diagram',
  'brain_space',
  'earth',
  'github_control_panel',
  'svg',
];

// Unknown ?type= values fall back to the default diagram space.
const normalizeSpaceType = (type) =>
  VALID_SPACE_TYPES.includes(type) ? type : 'diagram';

const AppShell = () => {
  const [activeView, setActiveView] = useState('landing'); // 'landing' | 'diagram'
  const [spaceContext, setSpaceContext] = useState(null);
  const [trialMode, setTrialMode] = useState(false);

  const landingScene = useSceneStore((s) => s.landingScene);
  const diagramScene = useSceneStore((s) => s.diagramScene);
  const onDiagramPointerMissed = useSceneStore((s) => s.onDiagramPointerMissed);
  const svgEditorOpen = useSvgDrawStore((s) => s.editorOpen);

  // Check URL on mount — if spaceId/space/code exists, go straight to diagram
  useEffect(() => {
    setPageIndexable(isIndexableLocation());
    const params = new URLSearchParams(window.location.search);
    if (params.get('spaceId') || params.get('space') || params.get('code')) {
      const urlSpaceType = params.get('type');
      const urlSpaceId = params.get('spaceId') || params.get('space');
      if (urlSpaceId && urlSpaceType) {
        setSpaceContext((prev) => prev || { spaceId: urlSpaceId, ownerId: null, spaceType: normalizeSpaceType(urlSpaceType) });
      }
      setActiveView('diagram');
    }
  }, []);

  const handleOpenSpace = useCallback((spaceId, ownerId, spaceType = 'diagram') => {
    setPageIndexable(false);
    setSpaceContext({ spaceId, ownerId, spaceType: normalizeSpaceType(spaceType) });
    let newUrl = `${window.location.pathname}?spaceId=${encodeURIComponent(spaceId)}`;
    if (spaceType && spaceType !== 'diagram') {
      newUrl += `&type=${encodeURIComponent(spaceType)}`;
    }
    window.history.pushState({}, '', newUrl);
    setActiveView('diagram');
  }, []);

  const handleBackToLanding = useCallback(() => {
    useObjectsStore.getState().resetObjects();
    useConnectionStore.getState().resetConnections();
    useDiagramStore.getState().clear();
    useCodeStore.getState().reset();
    useSpatialManagerStore.getState().resetSpatialManager();
    useSvgDrawStore.getState().closeEditor();
    useHtmlBuilderStore.getState().setOpen(false);
    clearAllCellCaches();
    try { getContentStore().clear(); } catch { /* singleton may not exist */ }
    window.history.pushState({}, '', window.location.pathname);
    setPageIndexable(isIndexableLocation());
    window.isTrialMode = false;
    setTrialMode(false);
    setSpaceContext(null);
    setActiveView('landing');
  }, []);

  const handleTryWithoutAccount = useCallback(() => {
    window.isTrialMode = true;
    setTrialMode(true);
    setSpaceContext(null);
    setActiveView('diagram');
  }, []);

  // Detect a sign-in that happened while in trial mode (started from
  // "Try without account") and convert the session: exit trial mode, ensure
  // the user has an owned space to be in, open it, and migrate the trial
  // session's objects so nothing the user placed is lost. Only runs when a
  // logged-out user signs in during a trial session (not when an already
  // logged-in user toggles trial mode).
  const authState = useAuthStore((s) => s.authState);
  const user = authState.user;
  const prevUserRef = useRef(null);
  const trialUpgradeStartedRef = useRef(false);

  useEffect(() => {
    const previousUser = prevUserRef.current;
    prevUserRef.current = user;

    if (!trialMode || !user || user.isGuest) return;
    if (previousUser || trialUpgradeStartedRef.current) return;

    trialUpgradeStartedRef.current = true;
    let cancelled = false;

    (async () => {
      try {
        const spaceId = await resolveUpgradeSpace(user);
        if (cancelled) return;
        if (!spaceId) {
          trialUpgradeStartedRef.current = false;
          return;
        }

        await migrateTrialObjects(user, spaceId);
        if (cancelled) return;

        const searchParams = new URLSearchParams(window.location.search);
        const spaceType = searchParams.get('type');
        let newUrl = `${window.location.pathname}?spaceId=${encodeURIComponent(spaceId)}`;
        if (spaceType) newUrl += `&type=${encodeURIComponent(spaceType)}`;
        window.history.pushState({}, '', newUrl);

        sessionStorage.setItem('currentSpaceId', spaceId);
        window.currentSpaceOwner = user.uid;
        window.isTrialMode = false;
        setTrialMode(false);
        setSpaceContext({ spaceId, ownerId: user.uid, spaceType: 'diagram' });

        const spaceManager = useSpaceManagerStore.getState();
        spaceManager.setCurrentSpaceId(spaceId);
        await spaceManager.fetchCurrentSpace(user);
      } catch (error) {
        console.error('[TrialUpgrade] Failed to convert trial session:', error);
        trialUpgradeStartedRef.current = false;
        window.isTrialMode = false;
        setTrialMode(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [trialMode, user]);

  useEffect(() => {
    const handlePopState = () => {
      // Drawing editors belong to the space that opened them.
      useSvgDrawStore.getState().closeEditor();
      setPageIndexable(isIndexableLocation());
      const params = new URLSearchParams(window.location.search);
      if (params.get('spaceId') || params.get('space') || params.get('code')) {
        setActiveView('diagram');
      } else {
        useObjectsStore.getState().resetObjects();
        useConnectionStore.getState().resetConnections();
        useDiagramStore.getState().clear();
        useCodeStore.getState().reset();
        useSpatialManagerStore.getState().resetSpatialManager();
        clearAllCellCaches();
        try { getContentStore().clear(); } catch { /* singleton may not exist */ }
        setActiveView('landing');
        setSpaceContext(null);
      }
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  return (
    <>
      <SharedCanvas
        onPointerMissed={activeView === 'diagram' ? onDiagramPointerMissed : undefined}
      >
        {activeView === 'landing' ? landingScene : diagramScene}
      </SharedCanvas>

      <div style={{ position: 'relative', zIndex: 1, width: '100%', height: '100%', pointerEvents: 'none' }}>
        <div
          style={{
            opacity: activeView === 'landing' ? 1 : 0,
            pointerEvents: 'none',
            transition: 'opacity 0.4s ease-in-out',
            position: 'absolute',
            inset: 0,
          }}
        >
          {activeView === 'landing' && (
            <LandingApp onOpenSpace={handleOpenSpace} onTryWithoutAccount={handleTryWithoutAccount} />
          )}
        </div>

        <div
          style={{
            opacity: activeView === 'diagram' ? 1 : 0,
            pointerEvents: 'none',
            transition: 'opacity 0.4s ease-in-out',
            position: 'absolute',
            inset: 0,
          }}
        >
          {activeView === 'diagram' && (
            <DiagramApp
              initialSpaceContext={spaceContext}
              onBackToLanding={handleBackToLanding}
              trialMode={trialMode}
              spaceType={spaceContext?.spaceType || 'diagram'}
            />
          )}
        </div>
      </div>

      <DialogHost />
      {svgEditorOpen && <SvgDrawOverlay2D fullPage />}
      <HtmlBuilderOverlay />
    </>
  );
};

export default AppShell;
