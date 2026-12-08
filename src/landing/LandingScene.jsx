import PerspectiveGrid from './PerspectiveGrid';
import LandingRenderController from './LandingRenderController';
import HomeSpaceViewer from './HomeSpaceViewer';

/**
 * Backdrop for the landing page.
 * A static, fixed camera over a light-grey reference lattice — the landing
 * overlays float on top. When an admin has flagged a space as "Home" and the
 * visitor is logged out, HomeSpaceViewer renders that space's objects and
 * connections over the lattice (falling back to grid-only when there is no
 * readable Home space).
 */
const LandingScene = () => (
  <>
    <LandingRenderController />
    <ambientLight intensity={2} />
    <PerspectiveGrid />
    <HomeSpaceViewer />
    <perspectiveCamera
      makeDefault
      fov={70}
      near={0.1}
      far={5000}
      position={[0, 0, 600]}
      aspect={window.innerWidth / window.innerHeight}
    />
  </>
);

export default LandingScene;