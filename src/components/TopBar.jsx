import React, { useState, useEffect, useRef, useCallback } from 'react';
import './TopBar.css';
import {
  getUserOrganizations,
  getPendingInvitesForUser,
} from '../services/organizationService';
import svgAnimationController, {
  SVG_PLANES_PLAY_EVENT,
  SVG_PLANES_STOP_EVENT,
} from '../services/svgAnimationController';
import { notify } from '../stores/dialogStore';

const getInitials = (displayName) => {
  if (!displayName) return '?';
  const parts = displayName.trim().split(/\s+/);
  if (parts.length === 1) return parts[0][0].toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
};

const Avatar = ({ user }) => {
  const [imgError, setImgError] = useState(false);

  const displayName = user.displayName || user.name || user.email;
  const photoURL = user.photoURL || user.picture;
  const tooltipLabel = user.isGuest ? 'Guest' : displayName || 'User';

  return (
    <div
      style={{
        width: 32,
        height: 32,
        borderRadius: '50%',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        fontSize: 12,
        fontWeight: 600,
        color: '#fff',
        background: user.isGuest ? '#888' : '#4a90d9',
        overflow: 'hidden',
        border: '2px solid rgba(255,255,255,0.6)',
        boxShadow: '0 1px 4px rgba(0,0,0,0.3)',
        flexShrink: 0,
        cursor: 'pointer',
        userSelect: 'none',
        position: 'relative',
      }}
    >
      {user.isGuest ? (
        'G'
      ) : photoURL && !imgError ? (
        <img
          src={photoURL}
          alt={tooltipLabel}
          referrerPolicy="no-referrer"
          onError={() => setImgError(true)}
          style={{ width: '100%', height: '100%', objectFit: 'cover' }}
        />
      ) : (
        getInitials(displayName)
      )}
    </div>
  );
};

/**
 * Single top bar shared across the landing and space views.
 * - Left: menu button + CODEHEDRON brand (menu content stays per-view).
 * - Space only: action buttons (`actions` slot) and presence/coordinates
 *   (`presence` slot).
 * - Right (any logged-in user): organization name (first org, clickable to
 *   open the Organization Manager), username, then the avatar with a dropdown.
 *
 * The Admin entry appears only when the caller passes BOTH `isAdmin` and
 * `onOpenAdmin`, which only the landing view does — so the entry point is
 * scoped to the landing page topbar and absent from the space view.
 */
const TopBar = ({
  view = 'landing',
  user,
  onSignIn,
  onMenuToggle,
  onLogout,
  onOpenOrgManager,
  onOpenAdmin,
  onOpenApiKeys,
  onOpenFeatures,
  onOpenFaq,
  onOpenFaerie,
  onBrandClick,
  activeLandingView,
  isAdmin,
  organizationName: organizationNameProp,
  pendingInviteCount,
  actions,
  presence,
  svgAnimControls = false,
}) => {
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const dropdownRef = useRef(null);
  const [actionsOpen, setActionsOpen] = useState(false);
  const actionsRef = useRef(null);
  const [organizationName, setOrganizationName] = useState(organizationNameProp || null);
  const [pendingCount, setPendingCount] = useState(0);

  const hasExplicitPendingCount = typeof pendingInviteCount === 'number';
  const hasOrganizationNameProp = organizationNameProp !== undefined;

  useEffect(() => {
    if (hasOrganizationNameProp) {
      setOrganizationName(organizationNameProp || null);
      return;
    }
    if (!user || user.isGuest) {
      setOrganizationName(null);
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const orgs = await getUserOrganizations();
        if (!cancelled) setOrganizationName(orgs?.[0]?.name || null);
      } catch {
        if (!cancelled) setOrganizationName(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [user, organizationNameProp, hasOrganizationNameProp]);

  useEffect(() => {
    if (hasExplicitPendingCount) {
      setPendingCount(pendingInviteCount);
      return;
    }
    if (!user || user.isGuest) {
      setPendingCount(0);
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const invites = await getPendingInvitesForUser();
        if (!cancelled) setPendingCount(invites?.length || 0);
      } catch {
        if (!cancelled) setPendingCount(0);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [user, pendingInviteCount, hasExplicitPendingCount]);

  // --- SVG animation playback (svg_space) ----------------------------------
  //
  // The controller owns playback; this component mirrors its running flag so
  // the play button can react. The flag is synced via the controller's play/
  // stop window events, so it stays correct no matter who starts or stops.
  const [isSvgAnimPlaying, setIsSvgAnimPlaying] = useState(
    () => svgAnimationController.isPlaying()
  );
  const [animMenuOpen, setAnimMenuOpen] = useState(false);
  const animMenuRef = useRef(null);

  useEffect(() => {
    const handlePlay = () => setIsSvgAnimPlaying(true);
    const handleStop = () => setIsSvgAnimPlaying(false);
    window.addEventListener(SVG_PLANES_PLAY_EVENT, handlePlay);
    window.addEventListener(SVG_PLANES_STOP_EVENT, handleStop);
    return () => {
      window.removeEventListener(SVG_PLANES_PLAY_EVENT, handlePlay);
      window.removeEventListener(SVG_PLANES_STOP_EVENT, handleStop);
    };
  }, []);

  // Close the playback dropdown when clicking outside of it (same pattern
  // as the avatar dropdown below).
  useEffect(() => {
    if (!animMenuOpen) return undefined;
    const handlePointerDown = (e) => {
      if (animMenuRef.current && !animMenuRef.current.contains(e.target)) {
        setAnimMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    return () => document.removeEventListener('mousedown', handlePointerDown);
  }, [animMenuOpen]);

  const handleSvgPlayAll = useCallback(() => {
    setAnimMenuOpen(false);
    const planeCount = svgAnimationController.playAll();
    setIsSvgAnimPlaying(planeCount > 0);
    notify(
      planeCount > 0
        ? `Playing all ${planeCount} drawing${planeCount === 1 ? '' : 's'} simultaneously`
        : 'No saved drawings to play',
      {
        title: 'SVG playback',
        type: planeCount > 0 ? 'success' : 'info',
      }
    );
  }, []);

  const handleSvgPlaySequential = useCallback(async () => {
    setAnimMenuOpen(false);
    const planeCount = await svgAnimationController.playSequential();
    // A stop() during duration measurement leaves the controller idle —
    // trust its flag over the plane count.
    const playing = planeCount > 0 && svgAnimationController.isPlaying();
    setIsSvgAnimPlaying(playing);
    notify(
      planeCount > 0
        ? playing
          ? `Playing ${planeCount} drawing${planeCount === 1 ? '' : 's'} in sequence`
          : 'Playback stopped'
        : 'No saved drawings to play',
      {
        title: 'SVG playback',
        type: playing ? 'success' : 'info',
      }
    );
  }, []);

  const handleSvgStop = useCallback(() => {
    setAnimMenuOpen(false);
    svgAnimationController.stop();
    setIsSvgAnimPlaying(false);
  }, []);

  useEffect(() => {
    const handleClickOutside = (e) => {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target)) {
        setDropdownOpen(false);
      }
    };
    if (dropdownOpen) {
      document.addEventListener('mousedown', handleClickOutside);
    }
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [dropdownOpen]);

  useEffect(() => {
    const handleClickOutside = (e) => {
      if (actionsRef.current && !actionsRef.current.contains(e.target)) {
        setActionsOpen(false);
      }
    };
    if (actionsOpen) {
      document.addEventListener('mousedown', handleClickOutside);
    }
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [actionsOpen]);

  const isSpace = view === 'space';
  const showSignIn = view === 'landing' && !user && typeof onSignIn === 'function';

  // Guests are never admins, and the entry needs somewhere to go. Both
  // conditions are supplied by the caller so this stays a pure presentational
  // decision — the server is the actual authority.
  const showAdminEntry = Boolean(isAdmin) && !user?.isGuest && typeof onOpenAdmin === 'function';

  // "Features" entry point sits next to the brand — available to signed-in and
  // anonymous visitors alike (the doc pages are no longer pre-login only).
  const showFeaturesEntry =
    view === 'landing' && typeof onOpenFeatures === 'function';

  const showFaerieEntry =
    view === 'landing' && typeof onOpenFaerie === 'function';

  const showFaqEntry =
    view === 'landing' && typeof onOpenFaq === 'function';

  return (
    <div className="top-bar" onClick={(e) => e.stopPropagation()}>
      <div className="top-bar-section">
        <button
          className="top-bar-menu-button"
          onClick={onMenuToggle}
          aria-label="Toggle menu"
          title="Menu"
        >
          ☰
        </button>
        {typeof onBrandClick === 'function' ? (
          <button
            type="button"
            className="top-bar-brand top-bar-brand-button"
            onClick={onBrandClick}
            aria-label="CodeHedron"
            title="Back to the main page"
          >
            CODE<span className="brand-accent">HEDRON</span>
          </button>
        ) : (
          <div className="top-bar-brand" aria-label="CodeHedron">
            CODE<span className="brand-accent">HEDRON</span>
          </div>
        )}
        {showFeaturesEntry && (
          <button
            type="button"
            className={`top-bar-features${activeLandingView === 'features' ? ' active' : ''}`}
            onClick={onOpenFeatures}
          >
            Features
          </button>
        )}
        {showFaerieEntry && (
          <button
            type="button"
            className={`top-bar-features top-bar-faerie${activeLandingView === 'faerie' ? ' active' : ''}`}
            onClick={onOpenFaerie}
            title="Faerie diagram syntax guide"
          >
            Faerie
          </button>
        )}
        {showFaqEntry && (
          <button
            type="button"
            className={`top-bar-features top-bar-faq${activeLandingView === 'faq' ? ' active' : ''}`}
            onClick={onOpenFaq}
          >
            FAQ
          </button>
        )}
      </div>

      {isSpace && actions && (
        <>
          <div className="top-bar-divider" />
          {svgAnimControls && (
            <div className="top-bar-svg-anim-wrap" ref={animMenuRef}>
              <button
                type="button"
                className={`top-bar-btn svg-anim${isSvgAnimPlaying ? ' active' : ''}`}
                onClick={() => setAnimMenuOpen((v) => !v)}
                title="Play SVG animations"
                aria-label="Play SVG animations"
                aria-expanded={animMenuOpen}
              >
                {isSvgAnimPlaying ? '⏸' : '▶'}
              </button>
              {animMenuOpen && (
                <div className="top-bar-dropdown top-bar-svg-anim-dropdown">
                  <button
                    type="button"
                    className="avatar-dropdown-item svg-anim-menu-item"
                    onClick={handleSvgPlayAll}
                  >
                    ▶ Play all simultaneously
                    <span className="svg-anim-menu-hint">
                      Every saved drawing animates at once
                    </span>
                  </button>
                  <button
                    type="button"
                    className="avatar-dropdown-item svg-anim-menu-item"
                    onClick={handleSvgPlaySequential}
                  >
                    ▶▶ Play sequentially
                    <span className="svg-anim-menu-hint">
                      One drawing after another, in grid order
                    </span>
                  </button>
                  <button
                    type="button"
                    className="avatar-dropdown-item svg-anim-menu-item svg-anim-menu-stop"
                    onClick={handleSvgStop}
                    disabled={!isSvgAnimPlaying}
                  >
                    ⏹ Stop playback
                  </button>
                </div>
              )}
            </div>
          )}
          <div className="top-bar-section actions" ref={actionsRef}>
            <button
              type="button"
              className="top-bar-btn top-bar-actions-toggle"
              onClick={() => setActionsOpen((prev) => !prev)}
              aria-label="Space actions"
              aria-expanded={actionsOpen}
              title="Space actions"
            >
              ⋯
            </button>
            <div
              className={`top-bar-actions-content${actionsOpen ? ' open' : ''}`}
              onClick={(e) => {
                if (
                  e.target.closest('.top-bar-template-wrap') ||
                  e.target.closest('.object-search-wrapper')
                ) {
                  return;
                }
                if (e.target.closest('button')) setActionsOpen(false);
              }}
            >
              {actions}
            </div>
          </div>
        </>
      )}

      {isSpace && presence && (
        <>
          <div className="top-bar-divider" />
          <div className="top-bar-section">{presence}</div>
        </>
      )}

      {showSignIn && (
        <div className="top-bar-section" style={{ marginLeft: 'auto' }}>
          <button
            type="button"
            className="top-bar-signin"
            onClick={onSignIn}
          >
            Sign In
          </button>
        </div>
      )}

      {user && (
        <div
          className="top-bar-section"
          ref={dropdownRef}
          style={!isSpace || (!actions && !presence) ? { marginLeft: 'auto' } : undefined}
        >
          {organizationName && (
            <button
              className="top-bar-org-name"
              title="Open Organization Manager"
              onClick={() => {
                onOpenOrgManager?.();
              }}
            >
              <span className="top-bar-org-icon">⬡</span>
              <span className="top-bar-org-text">{organizationName}</span>
              {pendingCount > 0 && (
                <span className="sidebar-pending-badge">{pendingCount}</span>
              )}
            </button>
          )}
          {!user.isGuest && user.displayName && (
            <span className="top-bar-username">{user.displayName}</span>
          )}
          <div style={{ position: 'relative' }}>
            <div onClick={() => setDropdownOpen((prev) => !prev)}>
              <Avatar user={user} />
            </div>
            {dropdownOpen && (
              <div className="avatar-dropdown">
                <div className="avatar-dropdown-user">
                  {user.displayName || user.email || '(logged in)'}
                </div>
                {showAdminEntry && (
                  <button
                    className="avatar-dropdown-item"
                    onClick={() => {
                      setDropdownOpen(false);
                      onOpenAdmin?.();
                    }}
                  >
                    Admin
                  </button>
                )}
                {!user.isGuest && typeof onOpenApiKeys === 'function' && (
                  <button
                    className="avatar-dropdown-item"
                    onClick={() => {
                      setDropdownOpen(false);
                      onOpenApiKeys();
                    }}
                  >
                    API keys
                  </button>
                )}
                <button
                  className="avatar-dropdown-logout"
                  onClick={() => {
                    setDropdownOpen(false);
                    onLogout?.();
                  }}
                >
                  Logout
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};

export default React.memo(TopBar);