import React from 'react';
import ConfirmDialog from './dialog/ConfirmDialog';
import PromptDialog from './dialog/PromptDialog';
import ToastStack from './dialog/ToastStack';
import './DialogHost.css';

/**
 * Memoized host that composes the memoized dialog children. Each child
 * subscribes to its own slice of the dialog store and renders null while
 * idle, so toast churn never re-renders the confirm/prompt dialogs and
 * dialog churn never re-renders the toast stack.
 */
export const DialogHost = React.memo(() => (
  <>
    <ConfirmDialog />
    <PromptDialog />
    <ToastStack />
  </>
));

DialogHost.displayName = 'DialogHost';

export default DialogHost;
