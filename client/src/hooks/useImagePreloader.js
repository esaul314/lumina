import { useState, useLayoutEffect } from 'react';

// Deck preview availability is local UI, never a durable broken-photo report.
export function useImagePreloader(url, remoteDimensionsCache, remoteOrientationCache) {
  const [image, setImage] = useState({url:null,status:'loading',attempt:0});
  useLayoutEffect(() => {
    if (!url) return;
    let active = true;
    setImage(current => ({...current,url,status:'loading'}));
    const img = new window.Image();
    // Bind before src; cleanup also isolates an old retry after URL navigation.
    img.onload = () => {
      if (!active) return;
      const width = img.naturalWidth || img.width, height = img.naturalHeight || img.height;
      remoteDimensionsCache.current[url] = {w:width,h:height};
      remoteOrientationCache.current[url] = height > width ? 'portrait' : 'landscape';
      setImage(current => ({...current,url,status:'loaded'}));
    };
    img.onerror = () => {if (active) setImage(current => ({...current,url,status:'failed'}));};
    img.src = url;
    return () => {active=false;img.onload=null;img.onerror=null;};
  }, [url, image.attempt, remoteDimensionsCache, remoteOrientationCache]);
  return {
    imageStatus:image.url===url?image.status:'loading',
    retryImage:()=>setImage(current=>({...current,status:'loading',attempt:current.attempt+1}))
  };
}
