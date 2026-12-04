import React, { useEffect, useRef, useState } from 'react';
import useDialogStore from '../../stores/dialogStore';

/**
 * Memoized text prompt dialog. Subscribes only to its own slice of the
 * dialog store and renders null while idle, so toast or confirm churn never
 * re-renders it.
 */
const PromptDialog = React.memo(() => {
  const promptState = useDialogStore((state) => state.promptState);
  const resolvePrompt = useDialogStore((state) => state.resolvePrompt);
  const promptInputRef = useRef(null);
  const [promptValue, setPromptValue] = useState('');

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

  if (!promptState) return null;

  const handleBackdropMouseDown = (event) => {
    if (event.target === event.currentTarget) {
      resolvePrompt(null);
    }
  };

  const handleSubmit = (event) => {
    event.preventDefault();
    const value = promptValue.trim();
    if (!value) return;
    resolvePrompt(value);
  };

  return (
    <div className="app-dialog-overlay" onMouseDown={handleBackdropMouseDown}>
      <form
        className="app-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="app-prompt-title"
        aria-describedby={promptState.message ? 'app-prompt-message' : undefined}
        onSubmit={handleSubmit}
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
  );
});

PromptDialog.displayName = 'PromptDialog';

export default PromptDialog;
