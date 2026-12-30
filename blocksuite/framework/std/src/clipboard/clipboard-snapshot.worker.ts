import * as lz from 'lz-string';

// One bounded job per worker. No document, clipboard or DOM APIs here.
globalThis.onmessage = ({ data }: MessageEvent<string>) => {
  globalThis.postMessage(lz.compressToEncodedURIComponent(data));
};
