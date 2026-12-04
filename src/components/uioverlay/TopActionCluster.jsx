import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { useUIOverlayStore, useConnectionStore, useThemeStore } from '../../stores';
import { setCellBoundariesVisible } from '../../stores/uiOverlayStore';
import { screenRecorder } from '../../services/screenRecordingService';
import { markdownDiagramService } from '../../services/markdownDiagramService';
import { processCsvFile } from '../../services/csvDiagramService';
import useWorkflowStore from '../../stores/workflowStore';
import usePlanStore from '../../stores/planStore';
import RecordingFormatPrompt from '../RecordingFormatPrompt';
import ObjectSearch from '../ObjectSearch';
import TemplateMenu from './TemplateMenu';

// Self-contained theme toggle: subscribes only to the theme store, so it
// re-renders exclusively on theme change. Exported so UIOverlay's early-return
// TopBar reuses the same single definition.
export function ThemeToggleButton() {
  const mode = useThemeStore((state) => state.mode);
  const toggleTheme = useThemeStore((state) => state.toggleTheme);
  return (
    <button
      className="top-bar-btn"
      onClick={toggleTheme}
      title={mode === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
      aria-label={mode === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
    >
      {mode === 'dark' ? '☀' : '☾'}
    </button>
  );
}

/**
 * TopActionCluster — the top bar's action buttons (recording, connections
 * toggle, cell boundaries, 2D/3D switch, delete-all, rescan/background-scan,
 * repo analysis, workflow/plan windows, template menu, markdown download +
 * upload, CSV upload, object search), carved out of UIOverlay.
 *
 * Isolation contract: wrapped in memo and subscribed only to the slices these
 * buttons actually render — connection visibility from the connection store
 * and cell-boundary visibility from the overlay store. A diagram-store tick
 * or a scan-progress write no longer re-renders the recording button, the
 * file inputs, or the live RecordingFormatPrompt; space-coupled state (scan
 * jobs, repo info) flows in through props that only change when it changes.
 */
const TopActionCluster = ({
  user,
  trialMode,
  isConnectMode,
  currentSpaceId,
  spaceType,
  currentDiagramRepo,
  isScanning,
  isDeleting,
  backgroundJobRef,
  lastGeneratedMarkdownUrl,
  latestMarkdownUrl,
  isRecording,
  onSetRecording,
  isProcessingMarkdown,
  onSetProcessingMarkdown,
  showConnectionsHint,
  is2DReady,
  viewMode,
  onToggleViewMode,
  onRescan,
  onBackgroundScan,
  onDeleteAllCells,
  onSetAnalysisOpen,
  onNotification,
  onDownloadMarkdown,
  onCreateObject,
  userHasManuallyToggledRef,
  diagramIsBeingGeneratedRef,
}) => {
  // Narrow zustand selectors — only the slices these buttons render.
  const connectionsVisible = useConnectionStore(
    (state) => state.connectionsVisible
  );
  const toggleConnectionsVisible = useConnectionStore(
    (state) => state.toggleConnectionsVisible
  );
  const cellBoundariesVisible = useUIOverlayStore((state) => {
    const overlay = state.overlays['main'];
    return overlay ? overlay.cellBoundariesVisible : false;
  });

  // Recording format prompt — purely local to the cluster.
  const [recordingFormatOpen, setRecordingFormatOpen] = useState(false);
  const [isProcessingCsv, setIsProcessingCsv] = useState(false);
  const markdownFileInputRef = useRef(null);
  const csvFileInputRef = useRef(null);

  const handleArrowClick = useCallback(() => {
    userHasManuallyToggledRef.current = true;
    diagramIsBeingGeneratedRef.current = false;
    toggleConnectionsVisible();
  }, [toggleConnectionsVisible, userHasManuallyToggledRef, diagramIsBeingGeneratedRef]);

  const handleCellBoundariesToggle = useCallback(() => {
    setCellBoundariesVisible('main', !cellBoundariesVisible);
  }, [cellBoundariesVisible]);

  const handleRecordClick = useCallback(async () => {
    if (isRecording) {
      // Stop recording
      try {
        const blob = await screenRecorder.stopRecording();
        if (blob) {
          screenRecorder.downloadRecording(blob);
        }
      } catch {
        alert('Failed to stop recording');
      } finally {
        onSetRecording(false);
      }
    } else {
      setRecordingFormatOpen(true);
    }
  }, [isRecording, onSetRecording]);

  const handleFormatSelect = useCallback(async (format) => {
    setRecordingFormatOpen(false);
    const success = await screenRecorder.startRecording(format);
    if (success) {
      onSetRecording(true);
    }
  }, [onSetRecording]);

  const handleCancelPrompt = useCallback(() => {
    setRecordingFormatOpen(false);
  }, []);

  // Sync React state when recording stops via browser's "Stop sharing" button
  useEffect(() => {
    const handler = () => onSetRecording(false);
    window.addEventListener('screenRecordingStopped', handler);
    return () => window.removeEventListener('screenRecordingStopped', handler);
  }, [onSetRecording]);

  // Markdown upload handlers
  const handleMarkdownUpload = useCallback(() => {
    if (markdownFileInputRef.current) {
      markdownFileInputRef.current.click();
    }
  }, []);

  const handleMarkdownFileSelect = useCallback(
    async (e) => {
      const file = e.target.files?.[0];
      if (!file) {
        return;
      }

      onSetProcessingMarkdown(true);
      diagramIsBeingGeneratedRef.current = true;

      try {
        const result = await markdownDiagramService.processMarkdownFile(
          file,
          onCreateObject,
          currentSpaceId,
          user
        );

        if (result.success) {
          // Objects and connections are rendered immediately
          // But wait for database save to complete before showing completion message
          if (result.savePromise) {
            await result.savePromise;
          }

          onNotification({
            show: true,
            message: `Successfully processed ${result.diagramCount} diagram(s) and created ${result.objectsCreated} 3D objects with ${result.connectionsCreated} connections!`,
          });
          setTimeout(() => onNotification({ show: false, message: '' }), 4000);
        } else {
          onNotification({
            show: true,
            message: 'No 3D objects were created. Please check that your Merfolk syntax is correct.',
          });
          setTimeout(() => onNotification({ show: false, message: '' }), 3000);
        }
      } catch (error) {
        console.error('Failed to process markdown file:', error);
        onNotification({
          show: true,
          message: `Failed to process markdown file: ${error.message}. Please check the file format and try again.`,
        });
        setTimeout(() => onNotification({ show: false, message: '' }), 4000);
      } finally {
        onSetProcessingMarkdown(false);
        // Reset file input
        if (markdownFileInputRef.current) {
          markdownFileInputRef.current.value = '';
        }
      }
    },
    [onCreateObject, currentSpaceId, user, onSetProcessingMarkdown, onNotification, diagramIsBeingGeneratedRef]
  );

  // CSV upload handlers
  const handleCsvUpload = useCallback(() => {
    if (csvFileInputRef.current) {
      csvFileInputRef.current.click();
    }
  }, []);

  const handleCsvFileSelect = useCallback(
    async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;

      setIsProcessingCsv(true);
      try {
        const result = await processCsvFile(file, onCreateObject, currentSpaceId, user);
        if (result.success) {
          onNotification({
            show: true,
            message: `CSV processed! Created ${result.objectsCreated} objects in ${result.groupCount} group(s). Sized by: ${result.numericColumn}`,
          });
          setTimeout(() => onNotification({ show: false, message: '' }), 4000);
        } else {
          onNotification({ show: true, message: 'No objects created from CSV. Check the file format.' });
          setTimeout(() => onNotification({ show: false, message: '' }), 3000);
        }
      } catch (error) {
        onNotification({ show: true, message: `CSV error: ${error.message}` });
        setTimeout(() => onNotification({ show: false, message: '' }), 4000);
      } finally {
        setIsProcessingCsv(false);
        if (csvFileInputRef.current) csvFileInputRef.current.value = '';
      }
    },
    [onCreateObject, currentSpaceId, user, onNotification]
  );

  return (
    <>
      {(user || trialMode) && (
        <>
          <button
            className={`top-bar-btn record ${isRecording ? 'recording' : ''}`}
            onClick={handleRecordClick}
            title={isRecording ? 'Stop Recording' : 'Start Recording'}
            aria-label={isRecording ? 'Stop Recording' : 'Start Recording'}
          >
            {isRecording ? '■' : ''}
          </button>

          <div style={{ position: 'relative', display: 'inline-flex' }}>
            {showConnectionsHint && (
              <div
                style={{
                  position: 'absolute',
                  top: '110%',
                  left: '50%',
                  transform: 'translateX(-50%)',
                  background: 'rgba(0,0,0,0.85)',
                  color: '#fff',
                  fontSize: '11px',
                  whiteSpace: 'nowrap',
                  padding: '4px 8px',
                  borderRadius: '4px',
                  pointerEvents: 'none',
                  zIndex: 9999,
                }}
              >
                Show connections
              </div>
            )}
            <button
              className={`top-bar-btn ${isConnectMode ? 'active' : ''} ${connectionsVisible ? '' : 'accent-orange'}`}
              onClick={handleArrowClick}
              title="Toggle Connection Lines"
              aria-label="Toggle Connection Lines"
            >
              ↗
            </button>
          </div>

          <button
            className={`top-bar-btn ${cellBoundariesVisible ? 'active' : 'accent-blue'}`}
            onClick={handleCellBoundariesToggle}
            title="Toggle Cell Boundaries"
            aria-label="Toggle Cell Boundaries"
          >
            ⬜
          </button>

          {is2DReady && (
            <button
              className={`top-bar-btn ${viewMode === '2d' ? 'active' : ''}`}
              onClick={onToggleViewMode}
              title={viewMode === '3d' ? 'Switch to 2D Diagram' : 'Switch to 3D View'}
              aria-label="Toggle view mode"
              style={{ fontSize: 12, fontWeight: 600 }}
            >
              {viewMode === '3d' ? '2D' : '3D'}
            </button>
          )}

          <button
            className="top-bar-btn delete"
            onClick={onDeleteAllCells}
            disabled={isDeleting || window._bulkDeleteInProgress}
            title="Delete All Objects in Space"
            aria-label="Delete all objects"
          >
            {isDeleting ? '…' : '🗑'}
          </button>

          <button
            className="top-bar-btn rescan"
            onClick={() => onRescan(currentDiagramRepo)}
            disabled={!currentDiagramRepo || isScanning}
            title={currentDiagramRepo?.name ? `Rescan ${currentDiagramRepo.name}` : 'No repo scanned yet'}
            aria-label="Rescan repository"
          >
            ⟳
          </button>

          <button
            className="top-bar-btn background-scan"
            onClick={() => onBackgroundScan(currentDiagramRepo)}
            disabled={!currentDiagramRepo || (isScanning && !backgroundJobRef.current)}
            title={
              backgroundJobRef.current
                ? 'Cancel background scan'
                : currentDiagramRepo?.name
                  ? `Background-scan ${currentDiagramRepo.name} on the server`
                  : 'No repo scanned yet'
            }
            aria-label="Start background scan"
          >
            BG
          </button>

          {is2DReady && (
            <button
              className="top-bar-btn info"
              onClick={() => onSetAnalysisOpen(true)}
              title="Show repository analysis"
              aria-label="Show repository analysis"
            >
              i
            </button>
          )}
          <button
            className="top-bar-btn workflow-btn"
            onClick={() => useWorkflowStore.getState().toggleModal()}
            title="Workflow — View LLM task tickets"
            aria-label="Open workflow"
          >
            ☰
          </button>
          <button
            className="top-bar-btn plan-btn"
            onClick={() => usePlanStore.getState().togglePrimaryPlanWindow()}
            title="Plan - View LLM task plan"
            aria-label="Open plan"
          >
            ☑
          </button>

          {spaceType !== 'earth' && spaceType !== 'github_control_panel' && (
            <TemplateMenu onCreateObject={onCreateObject} />
          )}

          <button
            className="top-bar-btn"
            onClick={onDownloadMarkdown}
            disabled={!lastGeneratedMarkdownUrl && !latestMarkdownUrl}
            title={lastGeneratedMarkdownUrl || latestMarkdownUrl ? 'Download generated diagram markdown' : 'No diagram generated yet'}
          >
            ⤓
          </button>

          <div style={{ position: 'relative', display: 'inline-flex' }}>
            <button
              className="top-bar-btn"
              onClick={handleMarkdownUpload}
              disabled={isProcessingMarkdown}
              title="Upload Markdown with Merfolk diagrams"
              aria-label="Upload Markdown"
            >
              {isProcessingMarkdown ? '…' : 'M'}
            </button>
            <input
              ref={markdownFileInputRef}
              type="file"
              accept=".md,.markdown"
              style={{ display: 'none' }}
              onChange={handleMarkdownFileSelect}
            />
          </div>

          <div style={{ position: 'relative', display: 'inline-flex' }}>
            <button
              className="top-bar-btn"
              onClick={handleCsvUpload}
              disabled={isProcessingCsv}
              title="Upload CSV to create a 3D data visualization"
              aria-label="Upload CSV"
            >
              {isProcessingCsv ? '…' : '⊞'}
            </button>
            <input
              ref={csvFileInputRef}
              type="file"
              accept=".csv"
              style={{ display: 'none' }}
              onChange={handleCsvFileSelect}
            />
          </div>

          <ObjectSearch />
        </>
      )}
      <RecordingFormatPrompt
        open={recordingFormatOpen}
        onSelect={handleFormatSelect}
        onCancel={handleCancelPrompt}
      />
    </>
  );
};

TopActionCluster.displayName = 'TopActionCluster';

export default memo(TopActionCluster);
