import React, { useCallback, useState } from 'react';
import * as THREE from 'three';
import usePipelineStore from '../../stores/pipelineStore';
import useEarthSettingsStore from '../../stores/earthSettingsStore';
import { createRepoContainer } from '../../services/repoContainerService';
import {
  fetchRepositories as fetchGithubRepositories,
  isGithubAuthenticated as checkGithubAuth,
  getGithubOAuthUrl,
} from '../../services/githubRepoService';

const PRESET_LOCATIONS = [
  { name: 'Himalayas', lat: 27.99, lon: 86.93 },
  { name: 'Grand Canyon', lat: 36.1, lon: -112.1 },
  { name: 'Alps', lat: 46.85, lon: 9.83 },
  { name: 'Andes', lat: -13.16, lon: -72.55 },
  { name: 'Mariana Trench', lat: 11.35, lon: 142.2 },
  { name: 'Rockies', lat: 39.11, lon: -106.45 },
  { name: 'Great Rift Valley', lat: -1.95, lon: 36.0 },
  { name: 'Mid-Atlantic Ridge', lat: 23.0, lon: -45.0 },
];

const EarthSidebarSections = React.memo(() => {
  const radius = useEarthSettingsStore((s) => s.radius);
  const setRadius = useEarthSettingsStore((s) => s.setRadius);
  const exaggeration = useEarthSettingsStore((s) => s.exaggeration);
  const setExaggeration = useEarthSettingsStore((s) => s.setExaggeration);
  const colorScheme = useEarthSettingsStore((s) => s.colorScheme);
  const setColorScheme = useEarthSettingsStore((s) => s.setColorScheme);
  const showOceanFloor = useEarthSettingsStore((s) => s.showOceanFloor);
  const setShowOceanFloor = useEarthSettingsStore((s) => s.setShowOceanFloor);
  const lineWidth = useEarthSettingsStore((s) => s.lineWidth);
  const setLineWidth = useEarthSettingsStore((s) => s.setLineWidth);
  const targetLatitude = useEarthSettingsStore((s) => s.targetLatitude);
  const setTargetLatitude = useEarthSettingsStore((s) => s.setTargetLatitude);
  const targetLongitude = useEarthSettingsStore((s) => s.targetLongitude);
  const setTargetLongitude = useEarthSettingsStore((s) => s.setTargetLongitude);

  const [globeOpen, setGlobeOpen] = useState(false);
  const [navOpen, setNavOpen] = useState(false);
  const [displayOpen, setDisplayOpen] = useState(false);

  return (
    <>
      {/* Globe Settings */}
      <div className="template-section">
        <button
          className="template-toggle-button"
          onClick={() => setGlobeOpen((v) => !v)}
        >
          Globe Settings {globeOpen ? '▼' : '▶'}
        </button>
        {globeOpen && (
          <div className="template-dropdown">
            <div className="template-config">
              <div className="config-group">
                <label>Radius:</label>
                <input
                  type="number"
                  min="10"
                  max="500"
                  value={radius}
                  onChange={(e) => setRadius(Number(e.target.value))}
                />
              </div>
              <div className="config-group">
                <label>Altitude Exaggeration:</label>
                <input
                  type="range"
                  min="1"
                  max="30"
                  value={exaggeration}
                  onChange={(e) => setExaggeration(Number(e.target.value))}
                />
                <span style={{ fontSize: '12px', marginLeft: '6px' }}>{exaggeration}×</span>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Position Navigation */}
      <div className="template-section">
        <button
          className="template-toggle-button"
          onClick={() => setNavOpen((v) => !v)}
        >
          Position Navigation {navOpen ? '▼' : '▶'}
        </button>
        {navOpen && (
          <div className="template-dropdown">
            <div className="template-config">
              <div className="config-group">
                <label>Latitude:</label>
                <input
                  type="number"
                  min="-90"
                  max="90"
                  step="0.01"
                  value={targetLatitude}
                  onChange={(e) => setTargetLatitude(Number(e.target.value))}
                />
              </div>
              <div className="config-group">
                <label>Longitude:</label>
                <input
                  type="number"
                  min="-180"
                  max="180"
                  step="0.01"
                  value={targetLongitude}
                  onChange={(e) => setTargetLongitude(Number(e.target.value))}
                />
              </div>
              <div className="config-group">
                <label>Presets:</label>
                <select
                  value=""
                  onChange={(e) => {
                    const loc = PRESET_LOCATIONS.find((l) => l.name === e.target.value);
                    if (loc) {
                      setTargetLatitude(loc.lat);
                      setTargetLongitude(loc.lon);
                    }
                  }}
                >
                  <option value="" disabled>Select location…</option>
                  {PRESET_LOCATIONS.map((loc) => (
                    <option key={loc.name} value={loc.name}>{loc.name}</option>
                  ))}
                </select>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Display Settings */}
      <div className="template-section">
        <button
          className="template-toggle-button"
          onClick={() => setDisplayOpen((v) => !v)}
        >
          Display Settings {displayOpen ? '▼' : '▶'}
        </button>
        {displayOpen && (
          <div className="template-dropdown">
            <div className="template-config">
              <div className="config-group">
                <label>Color Scheme:</label>
                <select
                  value={colorScheme}
                  onChange={(e) => setColorScheme(e.target.value)}
                >
                  <option value="terrain">Terrain</option>
                  <option value="monochrome">Monochrome</option>
                  <option value="ocean">Ocean Emphasis</option>
                  <option value="elevation">Elevation Only</option>
                </select>
              </div>
              <div className="config-group">
                <label>Line Width:</label>
                <input
                  type="range"
                  min="0.5"
                  max="5"
                  step="0.5"
                  value={lineWidth}
                  onChange={(e) => setLineWidth(Number(e.target.value))}
                />
                <span style={{ fontSize: '12px', marginLeft: '6px' }}>{lineWidth}px</span>
              </div>
              <div className="config-group">
                <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={showOceanFloor}
                    onChange={(e) => setShowOceanFloor(e.target.checked)}
                  />
                  Show Ocean Floor
                </label>
              </div>
            </div>
          </div>
        )}
      </div>
    </>
  );
});
EarthSidebarSections.displayName = 'EarthSidebarSections';

/**
 * Space-type sections of the sidebar menu — the GitHub control panel and the
 * Earth settings blocks, carved out of UIOverlay. Memoized and
 * self-subscribing (pipeline store slices + its own repo-picker state), so
 * overlay-wide re-renders never reach it.
 */
const SpaceTypeUI = ({ user, spaceType, currentSpaceId, isGithubAuthenticated }) => {
  const pipelineAutoApprove = usePipelineStore((s) => s.autoApprove);
  const pipelineConnectedRepos = usePipelineStore((s) => s.connectedRepos);

  const [repositories, setRepositories] = useState([]);
  const [showRepos, setShowRepos] = useState(false);
  const [selectedRepoSlugs, setSelectedRepoSlugs] = useState(new Set());

  const fetchRepositories = useCallback(async () => {
    if (!checkGithubAuth()) {
      alert('Please log in to GitHub first.');
      return;
    }

    try {
      const repos = await fetchGithubRepositories();
      setRepositories(repos);
    } catch (error) {
      console.error('Error fetching repositories:', error);
    }
  }, []);

  const handleCreateContainers = useCallback(async () => {
    // Compute camera position & forward direction
    const camera =
      window.cameraRef?.current?.camera ||
      window.camera ||
      window.orbitControls?.object;
    let basePos = [0, 0, -100];
    let rightDir = [1, 0, 0];
    if (camera) {
      const camPos = camera.position;
      const fwd = new THREE.Vector3();
      camera.getWorldDirection(fwd);
      // Base position: 300 units in front of camera
      basePos = [
        camPos.x + fwd.x * 300,
        camPos.y + fwd.y * 300,
        camPos.z + fwd.z * 300,
      ];
      // Right vector for spacing multiple containers
      const up = new THREE.Vector3(0, 1, 0);
      const right = new THREE.Vector3().crossVectors(fwd, up).normalize();
      // If camera looks straight up/down, fall back to world X
      if (right.length() < 0.01) right.set(1, 0, 0);
      rightDir = [right.x, right.y, right.z];
    }

    const slugs = [...selectedRepoSlugs];
    const spacing = 50;
    const totalWidth = (slugs.length - 1) * spacing;

    for (let i = 0; i < slugs.length; i++) {
      const [owner, repo] = slugs[i].split('/');
      // Center the group: offset from -totalWidth/2 to +totalWidth/2
      const offset = -totalWidth / 2 + i * spacing;
      const pos = [
        basePos[0] + rightDir[0] * offset,
        basePos[1] + rightDir[1] * offset,
        basePos[2] + rightDir[2] * offset,
      ];
      usePipelineStore.getState().addRepo(owner, repo);
      await createRepoContainer(owner, repo, user, currentSpaceId, pos);
    }
    usePipelineStore.getState().persistState(currentSpaceId);
    setSelectedRepoSlugs(new Set());
  }, [selectedRepoSlugs, user, currentSpaceId]);

  return (
    <>
      {spaceType === 'github_control_panel' && user?.uid && (
        <div style={{ fontSize: '11px', color: '#888' }}>
          <span>UUID: </span>
          <span style={{ fontFamily: 'monospace', userSelect: 'all' }}>{user.uid}</span>
        </div>
      )}

      {/* Github Control Panel Section */}
      {spaceType === 'github_control_panel' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '12px', padding: '4px 0' }}>
          {/* GitHub Auth */}
          {isGithubAuthenticated ? (
            <div className="github-repos-dropdown">
              <span style={{ color: '#28a745', fontSize: '14px' }}>✓ Connected to GitHub</span>
            </div>
          ) : (
            <button
              className="github-login-button"
              onClick={() => (window.location.href = getGithubOAuthUrl())}
            >
              Connect to GitHub
            </button>
          )}

          {/* Repo Dropdown with Checkboxes */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
            <button
              className="repos-toggle-button"
              onClick={() => {
                if (!showRepos) { fetchRepositories(); }
                setShowRepos((prev) => !prev);
              }}
              style={{
                padding: '6px 12px',
                fontSize: '12px',
                border: '1px solid #555',
                borderRadius: '4px',
                background: '#333',
                color: '#eee',
                cursor: 'pointer',
                textAlign: 'left',
              }}
            >
              {showRepos ? 'Hide Repositories ▼' : 'Show Repositories ▶'}
            </button>
            {showRepos && (
              <div style={{ maxHeight: '200px', overflowY: 'auto', border: '1px solid #444', borderRadius: '4px', background: '#1e1e1e' }}>
                {repositories.map((repo) => {
                  const slug = `${repo.owner.login}/${repo.name}`;
                  const isSelected = selectedRepoSlugs.has(slug);
                  const alreadyConnected = pipelineConnectedRepos.some((r) => r.slug === slug);
                  return (
                    <label
                      key={repo.id}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: '8px',
                        padding: '4px 8px',
                        cursor: 'pointer',
                        fontSize: '12px',
                        color: alreadyConnected ? '#4caf50' : '#ccc',
                        background: isSelected ? '#2a3a4a' : 'transparent',
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={isSelected || alreadyConnected}
                        disabled={alreadyConnected}
                        onChange={() => {
                          setSelectedRepoSlugs((prev) => {
                            const next = new Set(prev);
                            if (next.has(slug)) next.delete(slug);
                            else next.add(slug);
                            return next;
                          });
                        }}
                      />
                      {repo.name}
                      {alreadyConnected && <span style={{ fontSize: '10px', color: '#4caf50' }}>✓</span>}
                    </label>
                  );
                })}
              </div>
            )}
            {selectedRepoSlugs.size > 0 && (
              <button
                onClick={handleCreateContainers}
                style={{
                  padding: '6px 12px',
                  fontSize: '12px',
                  border: 'none',
                  borderRadius: '4px',
                  background: '#2196f3',
                  color: '#fff',
                  cursor: 'pointer',
                }}
              >
                Create Containers ({selectedRepoSlugs.size})
              </button>
            )}
          </div>

          {/* Connected Repos */}
          {pipelineConnectedRepos.length > 0 && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px' }}>
              {pipelineConnectedRepos.map((r) => (
                <span
                  key={r.slug}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '4px',
                    padding: '2px 8px',
                    fontSize: '11px',
                    borderRadius: '12px',
                    background: '#2a3a2a',
                    color: '#4caf50',
                    border: '1px solid #4caf50',
                  }}
                >
                  {r.repo}
                  <span
                    style={{ cursor: 'pointer', marginLeft: '2px' }}
                    onClick={() => {
                      usePipelineStore.getState().removeRepo(r.slug);
                      usePipelineStore.getState().persistState(currentSpaceId);
                    }}
                  >
                    ×
                  </span>
                </span>
              ))}
            </div>
          )}

          {/* Auto-approve toggle */}
          <label style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px', color: '#ccc', cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={pipelineAutoApprove}
              onChange={(e) => {
                usePipelineStore.getState().setAutoApprove(e.target.checked);
                usePipelineStore.getState().persistState(currentSpaceId);
              }}
            />
            Auto-approve & merge PRs
          </label>
        </div>
      )}
      {/* Earth Space Sections */}
      {spaceType === 'earth' && (
        <EarthSidebarSections />
      )}
    </>
  );
};

SpaceTypeUI.displayName = 'SpaceTypeUI';

export default React.memo(SpaceTypeUI);
