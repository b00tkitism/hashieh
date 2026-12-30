/**
 * The app loads most of its files when they are needed. Without this, one that
 * is lost on a weak connection takes the page with it, or a part of the page.
 */
const load = __webpack_chunk_load__;
__webpack_chunk_load__ = id =>
  load(id).catch(async () => {
    await new Promise(resolve => setTimeout(resolve, 1000));
    return load(id);
  });
