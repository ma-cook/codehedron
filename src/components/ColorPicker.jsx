import { useEffect, useRef, memo } from 'react';
import { HexColorPicker } from 'react-colorful';
import { useColorPickerStore } from '../stores';

const ColorPicker = memo(({
  onColorSelect,
  onClose,
  pickerId = 'default',
}) => {
  const pickerRef = useRef();

  // Use store for color picker state
  const setCurrentColor = useColorPickerStore((state) => state.setCurrentColor);
  const applyColor = useColorPickerStore((state) => state.applyColor);
  const cancelColorPicker = useColorPickerStore(
    (state) => state.cancelColorPicker
  );

  // Subscribe directly to this picker's state object (stable ref per picker)
  // so our own setCurrentColor writes re-render the display live — the old
  // imperative getColorPicker call never triggered a re-render here.
  const defaultColor = useColorPickerStore((state) => state.defaultColor);
  const pickerState = useColorPickerStore(
    (state) => state.colorPickers[pickerId]
  );
  const currentColor = pickerState?.currentColor ?? defaultColor;

  // NOTE: there is deliberately NO "initialize on mount" effect here. Every
  // caller opens its picker's store entry (openColorPicker with the gating id
  // and the current color) BEFORE this component mounts, and closes it on
  // Apply/Cancel. The old re-open effect fired after that close and re-opened
  // the same gated entry with the white default — resetting the swatch to
  // white and keeping the picker mounted no matter how many times Apply or
  // Cancel closed it.
  useEffect(() => {
    if (window.orbitControls) {
      window.orbitControls.enabled = false;
    }
    return () => {
      if (window.orbitControls) {
        window.orbitControls.enabled = true;
      }
    };
  }, []);

  const handleColorChange = (color) => {
    setCurrentColor(pickerId, color);
  };

  const handleContainerClick = (e) => {
    e.stopPropagation();
  };

  const handleApplyColor = (e) => {
    e.stopPropagation();
    applyColor(pickerId, onColorSelect);
    onClose();
  };

  const handleCancel = (e) => {
    e.stopPropagation();
    cancelColorPicker(pickerId);
    onClose();
  };

  return (
    <div
      ref={pickerRef}
      style={{
        position: 'absolute',
        background: '#333',
        padding: '12px',
        borderRadius: '8px',
        display: 'flex',
        flexDirection: 'column',
        gap: '8px',
        alignItems: 'center',
        zIndex: 1000,
      }}
      onClick={handleContainerClick}
      onPointerDown={handleContainerClick}
    >
      <div onClick={handleContainerClick}>
        <HexColorPicker
          color={currentColor}
          onChange={handleColorChange}
          style={{ width: '200px', height: '200px' }}
        />
      </div>
      <div style={{ display: 'flex', gap: '8px' }}>
        <button
          onClick={handleApplyColor}
          style={{
            padding: '4px 8px',
            borderRadius: '4px',
            background: '#444',
            color: 'white',
            border: 'none',
            cursor: 'pointer',
          }}
        >
          Apply
        </button>{' '}
        <button
          onClick={handleCancel}
          style={{
            padding: '4px 8px',
            borderRadius: '4px',
            background: '#444',
            color: 'white',
            border: 'none',
            cursor: 'pointer',
          }}
        >
          Cancel
        </button>
      </div>
    </div>
  );
});

ColorPicker.displayName = 'ColorPicker';

export default ColorPicker;
