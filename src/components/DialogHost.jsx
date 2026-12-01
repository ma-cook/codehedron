import React, { useEffect, useRef, useState } from 'react';
import useDialogStore from '../stores/dialogStore';
import './DialogHost.css';

const TOAST_META = {
  success: { icon: '✓', label: 'Success' },
  error: { icon: '!', label: 'Error' },
  warning: { icon: '!', label: 'Warning' },
  info: { icon: 'i', label: 'Notice' },
};

export const DialogHost = React.memo(() => {
  const confirmState = useDialogStore((state) => state.confirmState);
  const resolveConfirm = useDialogStore((state) => state.resolveConfirm);
  const promptState = useDialogStore((state) => state.promptState);
  const resolvePrompt = useDialogStore((state) => state.resolvePrompt);
  const toasts = useDialogStore((state) => state.toasts);
  const dismissToast = useDialogStore((state) => state.dismissToast);
  const confirmButtonRef = useRef(null);
  const promptInputRef = useRef(null);
  const [promptValue, setPromptValue] = useState('');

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

  useEffect(() => {
    if (!promptState) return undefined;

    setPromptValue(promptState.initialValue || '');

    const handleKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        resolvePrompt(null);
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    const focusTimer = setTimeout(() => {
      promptInputRef.current?.focus();
      promptInputRef.current?.select();
    }, 0);

    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      clearTimeout(focusTimer);
    };
  }, [promptState, resolvePrompt]);

  const handleBackdropMouseDown = (event) => {
    if (event.target === event.currentTarget) {
      resolveConfirm(false);
    }
  };

  const handlePromptBackdropMouseDown = (event) => {
    if (event.target === event.currentTarget) {
      resolvePrompt(null);
    }
  };

  const handlePromptSubmit = (event) => {
    event.preventDefault();
    const value = promptValue.trim();
    if (!value) return;
    resolvePrompt(value);
  };

  return (
    <>
      {confirmState && (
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
      )}

      {promptState && (
        <div
          className="app-dialog-overlay"
          onMouseDown={handlePromptBackdropMouseDown}
        >
          <form
            className="app-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="app-prompt-title"
            aria-describedby={promptState.message ? 'app-prompt-message' : undefined}
            onSubmit={handlePromptSubmit}
          >
            <div className="app-dialog-accent" aria-hidden="true" />
            <h2 id="app-prompt-title" className="app-dialog-title">
              {promptState.title}
            </h2>
            {promptState.message && (
              <p id="app-prompt-message" className="app-dialog-message">
                {promptState.message}
              </p>
            )}
            <label className="app-dialog-field">
              <span className="app-dialog-label">{promptState.label}</span>
              <input
                ref={promptInputRef}
                className="app-dialog-input"
                type="text"
                value={promptValue}
                placeholder={promptState.placeholder}
                onChange={(event) => setPromptValue(event.target.value)}
                autoComplete="off"
              />
            </label>
            <div className="app-dialog-actions">
              <button
                type="button"
                className="app-dialog-btn app-dialog-btn--ghost"
                onClick={() => resolvePrompt(null)}
              >
                {promptState.cancelLabel}
              </button>
              <button
                type="submit"
                className="app-dialog-btn app-dialog-btn--confirm"
                disabled={!promptValue.trim()}
              >
                {promptState.confirmLabel}
              </button>
            </div>
          </form>
        </div>
      )}

      {toasts.length > 0 && (
        <div className="app-toast-stack" aria-live="polite">
          {toasts.map((toast) => {
            const meta = TOAST_META[toast.type] || TOAST_META.info;
            return (
              <div
                key={toast.id}
                className={`app-toast app-toast--${toast.type || 'info'}`}
                role={toast.type === 'error' ? 'alert' : 'status'}
              >
                <span className="app-toast-icon" aria-hidden="true">
                  {meta.icon}
                </span>
                <div className="app-toast-body">
                  {toast.title && <div className="app-toast-title">{toast.title}</div>}
                  <div className="app-toast-message">{toast.message}</div>
                </div>
                <button
                  type="button"
                  className="app-toast-close"
                  aria-label="Dismiss notification"
                  onClick={() => dismissToast(toast.id)}
                >
                  ×
                </button>
              </div>
            );
          })}
        </div>
      )}
    </>
  );
});

export default DialogHost;
