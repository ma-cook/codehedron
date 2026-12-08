import { createWithEqualityFn } from 'zustand/traditional';

const useSceneStore = createWithEqualityFn((set) => ({
  landingScene: null,
  diagramScene: null,
  onDiagramPointerMissed: null,
  setLandingScene: (scene) => set({ landingScene: scene }),
  setDiagramScene: (scene, onPointerMissed) =>
    set({ diagramScene: scene, onDiagramPointerMissed: onPointerMissed }),
  // Frameloop the landing governor enforces: 'never' for the static grid,
  // 'demand' while the Home-space viewer is active (renders on data arrival
  // and camera interaction only).
  landingFrameloop: 'never',
  setLandingFrameloop: (mode) =>
    set({ landingFrameloop: mode === 'demand' ? 'demand' : 'never' }),
  // True while the pre-login Home-space viewer has content mounted — the
  // landing overlay uses it to pass pointer events through to the canvas.
  homeSpaceActive: false,
  setHomeSpaceActive: (active) => set({ homeSpaceActive: !!active }),
}));

export default useSceneStore;
