import { create } from 'zustand';

let nextId = 1;

const useDialogStore = create((set, get) => ({
  confirmState: null,
  promptState: null,
  toasts: [],

  requestConfirm: (options = {}) =>
    new Promise((resolve) => {
      const currentPrompt = get().promptState;
      if (currentPrompt) {
        currentPrompt.resolve(null);
      }
      const current = get().confirmState;
      if (current) {
        current.resolve(false);
      }
      set({
        promptState: null,
        confirmState: {
          id: nextId++,
          title: options.title || 'Are you sure?',
          message: options.message || '',
          confirmLabel: options.confirmLabel || 'Delete',
          cancelLabel: options.cancelLabel || 'Cancel',
          tone: options.tone || 'danger',
          resolve,
        },
      });
    }),

  resolveConfirm: (value) => {
    const state = get().confirmState;
    if (!state) return;
    state.resolve(Boolean(value));
    set({ confirmState: null });
  },

  requestPrompt: (options = {}) =>
    new Promise((resolve) => {
      const current = get().promptState;
      if (current) {
        current.resolve(null);
      }
      const currentConfirm = get().confirmState;
      if (currentConfirm) {
        currentConfirm.resolve(false);
      }
      set({
        confirmState: null,
        promptState: {
          id: nextId++,
          title: options.title || 'Enter a name',
          message: options.message || '',
          label: options.label || 'Name',
          placeholder: options.placeholder || '',
          initialValue: options.initialValue || '',
          confirmLabel: options.confirmLabel || 'Save',
          cancelLabel: options.cancelLabel || 'Cancel',
          resolve,
        },
      });
    }),

  resolvePrompt: (value) => {
    const state = get().promptState;
    if (!state) return;
    state.resolve(typeof value === 'string' ? value : null);
    set({ promptState: null });
  },

  pushToast: (toast) => {
    const id = nextId++;
    set((state) => ({
      toasts: [...state.toasts, { id, type: 'info', duration: 4000, ...toast }],
    }));
    return id;
  },

  dismissToast: (id) =>
    set((state) => ({
      toasts: state.toasts.filter((toast) => toast.id !== id),
    })),
}));

export const confirmDialog = (options) => useDialogStore.getState().requestConfirm(options);

export const promptDialog = (options) => useDialogStore.getState().requestPrompt(options);

export const notify = (message, options = {}) => {
  const duration = options.duration ?? 4000;
  const id = useDialogStore.getState().pushToast({
    message,
    type: options.type || 'success',
    title: options.title,
    duration,
  });
  if (duration > 0) {
    setTimeout(() => useDialogStore.getState().dismissToast(id), duration);
  }
  return id;
};

export const dismissToast = (id) => useDialogStore.getState().dismissToast(id);

export default useDialogStore;
