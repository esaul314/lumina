// @ts-check

export const LOCAL_PREVIEW_LIMIT = 2 * 1024 * 1024;
const previewTypes = new Set(['image/jpeg','image/png','image/webp','image/gif','image/avif']);

/** Read one explicitly requested external preview without credentials or redirects.
 * @param {string} url @param {AbortSignal} signal @returns {Promise<Blob>} */
export async function readLocalPreview(url, signal) {
  const response=await fetch(url,{mode:'cors',credentials:'omit',redirect:'error',referrerPolicy:'no-referrer',cache:'no-store',signal});
  const type=response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() ?? '';
  const declared=Number(response.headers.get('content-length'));
  if(!response.ok || response.redirected || !response.body || !previewTypes.has(type)
    || (Number.isFinite(declared) && declared>LOCAL_PREVIEW_LIMIT)) {
    void response.body?.cancel().catch(()=>{});
    throw new Error('Preview unavailable.');
  }
  let size=0;
  const bounded=response.body.pipeThrough(new TransformStream({
    /** @param {Uint8Array} chunk @param {TransformStreamDefaultController<Uint8Array>} controller */
    transform(chunk, controller) {
      size+=chunk.byteLength;
      if(size>LOCAL_PREVIEW_LIMIT) throw new Error('Preview too large.');
      controller.enqueue(chunk);
    }
  }),{signal});
  const blob=await new Response(bounded,{headers:{'Content-Type':type}}).blob();
  if(!blob.size) throw new Error('Preview unavailable.');
  return blob;
}
