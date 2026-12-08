import { useEffect } from 'react';
import { useThree } from '@react-three/fiber';
import useSceneStore from '../stores/sceneStore';

/**
 * Governs the R3F render loop while the landing page is shown.
 *
 * The shared Canvas defaults to frameloop "demand", and the app's only
 * render-loop controller (FrameloopController) lives inside DiagramApp, which
 * is unmounted on the landing page — so the static landing scene used to be
 * re-rendered at 60fps for the entire visit. This controller drops it to
 * "never" and re-renders on demand:
 *   – one frame on mount
 *   – one frame on window resize (camera aspect)
 * It restores "demand" when the landing view unmounts; the diagram's own
 * governor takes over from there.
 *
 * While the Home-space viewer is active (sceneStore.landingFrameloop =
 * "demand"), the governor enforces "demand" instead of "never": the viewer
 * and its OrbitControls call invalidate() on data arrival and camera change,
 * so idle CPU stays near zero but interaction renders.
 *
 * Note: R3F's CanvasImpl re-applies its `frameloop` prop (SharedCanvas passes
 * "demand") on every canvas re-render via a deps-less configure() effect,
 * which would silently restart the perpetual render loop. The effect below
 * therefore re-asserts the governed value whenever the store drifts away from
 * it, so a single re-assertion settles the loop instead of letting it spin at
 * display refresh rate for the whole visit.
 */
function LandingRenderController() {
  const set = useThree((s) => s.set);
  const invalidate = useThree((s) => s.invalidate);
  const frameloop = useThree((s) => s.frameloop);
  const landingFrameloop = useSceneStore((s) => s.landingFrameloop);

  useEffect(() => {
    if (frameloop !== landingFrameloop) {
      set({ frameloop: landingFrameloop });
    }
  }, [frameloop, landingFrameloop, set]);

  useEffect(() => () => set({ frameloop: 'demand' }), [set]);

  useEffect(() => {
    invalidate();
  }, [invalidate]);

  useEffect(() => {
    const handleResize = () => invalidate();
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, [invalidate]);

  return null;
}

export default LandingRenderController;
