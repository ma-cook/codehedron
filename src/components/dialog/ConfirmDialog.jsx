import React, { useEffect, useRef } from 'react';
import useDialogStore from '../../stores/dialogStore';

/**
 * Memoized confirm dialog (delete popups). Subscribes only to its own slice
 * of the dialog store and renders null while idle, so toast or prompt churn
 * never re-renders it.
 */
const ConfirmDialog = React.memo(() => {
  const confirmState = useDialogStore((state) => state.confirmState);
  const resolveConfirm = useDialogStore((state) => state.resolveConfirm);
  const confirmButtonRef = useRef(null);

  useEffect(() => {
    if (!confirmState) return undefined;

    const handleKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        resolveConfirm(false);
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    const focusTimer = setTimeout(() => confirmButtonRef.current?.focus(), 0);

    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      clearTimeout(focusTimer);
    };
  }, [confirmState, resolveConfirm]);

  if (!confirmState) return null;

  const handleBackdropMouseDown = (event) => {
    if (event.target === event.currentTarget) {
      resolveConfirm(false);
    }
  };

  return (
    <div className="app-dialog-overlay" onMouseDown={handleBackdropMouseDown}>
      <div
        className="app-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="app-dialog-title"
        aria-describedby={confirmState.message ? 'app-dialog-message' : undefined}
      >
        <div className="app-dialog-accent" aria-hidden="true" />
        <h2 id="app-dialog-title" className="app-dialog-title">
          {confirmState.title}
        </h2>
        {confirmState.message && (
          <p id="app-dialog-message" className="app-dialog-message">
            {confirmState.message}
          </p>
        )}
        <div className="app-dialog-actions">
          <button
            type="button"
            className="app-dialog-btn app-dialog-btn--ghost"
            onClick={() => resolveConfirm(false)}
          >
            {confirmState.cancelLabel}
          </button>
          <button
            ref={confirmButtonRef}
            type="button"
            className={`app-dialog-btn app-dialog-btn--confirm${
              confirmState.tone === 'danger' ? ' is-danger' : ''
            }`}
            onClick={() => resolveConfirm(true)}
          >
            {confirmState.confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
});

ConfirmDialog.displayName = 'ConfirmDialog';

export default ConfirmDialog;
