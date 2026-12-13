import { useState, useEffect, useLayoutEffect, useRef } from 'react';
import { findPhotoByUrl, getFramePhoto } from '../state/frameSelectors';
import { getPointerClientY, projectCropPosition } from '../state/cropDrag';

export function useCropDrag(actions, state, previewDimensions, blocked = false) {
  const [dragState, setDragState] = useState({
    isDragging: false,
    startY: 0,
    startCropY: 50,
    photoUrl: null,
    isSecond: false
  });
  const [currentDragY, setCurrentDragY] = useState(null);
  const cropTimeoutRef = useRef(null);

  useEffect(() => {
    return () => {
      if (cropTimeoutRef.current) clearTimeout(cropTimeoutRef.current.timer);
    };
  }, []);

  useLayoutEffect(() => {
    if (!blocked) return;
    if (cropTimeoutRef.current) {
      const { timer, intent } = cropTimeoutRef.current;
      clearTimeout(timer);
      cropTimeoutRef.current = null;
      actions.retainUnsentCrop(intent);
    }
    setDragState(previous => previous.isDragging ? { ...previous, isDragging: false } : previous);
    setCurrentDragY(null);
  }, [blocked]);

  const handleDragStart = (e, photoUrl, isSecond) => {
    if (!photoUrl || blocked) return;
    e.preventDefault();
    const clientY = getPointerClientY(e);
    if (clientY === null) return;
    
    const photoObj = isSecond
      ? findPhotoByUrl(state, photoUrl, getFramePhoto(state, 'secondary'))
      : findPhotoByUrl(state, photoUrl, getFramePhoto(state, 'primary'));
    
    const currentCropY = photoObj && photoObj.cropPositionY !== undefined ? photoObj.cropPositionY : 50;

    setDragState({
      isDragging: true,
      startY: clientY,
      startCropY: currentCropY,
      photoUrl: photoUrl,
      isSecond: isSecond,
      revision: state.slideshowRevision,
      title: photoObj?.title
    });
    setCurrentDragY(currentCropY);
  };

  useEffect(() => {
    if (!dragState.isDragging) return;

    const handleDragMove = (e) => {
      if (blocked) return;
      const clientY = getPointerClientY(e);
      const newCropY = clientY === null
        ? null
        : projectCropPosition({
          startY: dragState.startY,
          startCropY: dragState.startCropY,
          clientY,
          containerHeight: previewDimensions.height
        });

      if (newCropY === null) return;

      setCurrentDragY(newCropY);

      if (cropTimeoutRef.current) clearTimeout(cropTimeoutRef.current.timer);
      const intent = { url: dragState.photoUrl, cropPositionY: newCropY, title: dragState.title,
        expectedSelection: { revision: dragState.revision, side: dragState.isSecond ? 'secondary' : 'primary' } };
      const timer = setTimeout(() => {
        cropTimeoutRef.current = null;
        actions.setPhotoCrop(intent.url, undefined, intent.cropPositionY, intent.expectedSelection, intent.title);
      }, 30);
      cropTimeoutRef.current = { timer, intent };
    };

    const handleDragEnd = () => {
      setDragState(prev => ({ ...prev, isDragging: false }));
      setCurrentDragY(null);
    };

    window.addEventListener('mousemove', handleDragMove);
    window.addEventListener('mouseup', handleDragEnd);
    window.addEventListener('touchmove', handleDragMove, { passive: false });
    window.addEventListener('touchend', handleDragEnd);

    return () => {
      window.removeEventListener('mousemove', handleDragMove);
      window.removeEventListener('mouseup', handleDragEnd);
      window.removeEventListener('touchmove', handleDragMove);
      window.removeEventListener('touchend', handleDragEnd);
    };
  }, [dragState, previewDimensions.height, actions, blocked]);

  return {
    dragState,
    currentDragY,
    handleDragStart
  };
}
