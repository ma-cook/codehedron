import React from 'react';
import useDialogStore from '../../stores/dialogStore';

const TOAST_META = {
  success: { icon: '✓', label: 'Success' },
  error: { icon: '!', label: 'Error' },
  warning: { icon: '!', label: 'Warning' },
  info: { icon: 'i', label: 'Notice' },
};

/**
 * Memoized toast stack. Subscribes only to its own slice of the dialog store
 * and renders null while idle, so confirm/prompt churn never re-renders it.
 */
const ToastStack = React.memo(() => {
  const toasts = useDialogStore((state) => state.toasts);
  const dismissToast = useDialogStore((state) => state.dismissToast);

  if (toasts.length === 0) return null;

  return (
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
  );
});

ToastStack.displayName = 'ToastStack';

export default ToastStack;
