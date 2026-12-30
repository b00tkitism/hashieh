// How a plugin's document access holds up on a large workspace, in the built
// web app: real encoded notes in IndexedDB, read by ctx.docs.scan while someone
// types, and one very large note with many plugin records.
//
//   yarn affine @affine/web build && node packages/frontend/plugin-host/test/scale.mjs
//
// The limits are far above what a desktop needs, so that only a change of kind
// exceeds them, such as reading everything at once or walking a note per block.
// What is over a limit of time is measured up to three times, and fails only
// if it was over every time: the block of a change shows each time, a pause of
// the machine does not.
//
// AFFINE_SCALE_WEB    directory of the build (default apps/web/dist)
// AFFINE_SCALE_NOTES  sizes, such as 1000,5000 (default 1000,5000,10000)
// AFFINE_SCALE_CPU    slow the processor down, such as 4 for a phone
// AFFINE_SCALE_REPORT also write the results to this JSON file
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';

import { chromium } from 'playwright';

import { catalogEntry, savedApproval } from './catalog-fixture.mjs';

const root = resolve(import.meta.dirname, '../../../..');
const dist = resolve(
  process.env.AFFINE_SCALE_WEB ??
    resolve(root, 'packages/frontend/apps/web/dist')
);
const origin = 'https://localhost:33219';
const sizes = (process.env.AFFINE_SCALE_NOTES ?? '1000,5000,10000')
  .split(',')
  .map(Number);
const cpu = Number(process.env.AFFINE_SCALE_CPU ?? 1);
const large = { blocks: 10_000, records: 5_000 };

/** Milliseconds and megabytes on a desktop. Times grow with a slower one. */
const limits = {
  scanPerNote: 15,
  // Without garbage collection, so that it is about the plugin's and the
  // app's own work.
  longestTask: 400,
  // With it, 32 runs on 1 or 2 processors needed 1.1 s at most: about twice that.
  longestTaskWithGc: 2_000,
  typing: 300,
  abort: 250,
  heapMB: 150,
  readLarge: 3_000,
  openLarge: 6_000,
  writeLarge: 50,
};

const id = 'org.example.scale';
const files = {
  'affine-plugin.json': JSON.stringify({
    id,
    name: 'Scale',
    version: '1.0.0',
    sdkVersion: '1.0.0',
    tier: 'stable',
    platforms: ['web'],
    main: 'dist/renderer.js',
    activation: ['onWorkspace'],
    capabilities: ['workspace.write', 'storage'],
  }),
  'dist/renderer.js': `
const Y = globalThis.__AFFINE_EXT__.modules.yjs;
${[seedNotes, seedLarge, scanAll, abortScan, measureLarge].join('\n')}
export function activate(ctx) {
  window.scale = { ctx, seedNotes, seedLarge, scanAll, abortScan, measureLarge };
  ctx.onDispose(() => { delete window.scale; });
}`,
};
const entry = catalogEntry(id, files);

// The functions below run in the page, inside the plugin. They get what they
// need from the renderer above.
/* global Y */

/** Save encoded notes as the app saves them, without opening one. */
async function seedNotes(from, to) {
  const ws = window.currentWorkspace;
  const name = (await indexedDB.databases()).find(db =>
    db.name.endsWith(`:workspace:${ws.id}`)
  ).name;
  const db = await new Promise((done, fail) => {
    const request = indexedDB.open(name);
    request.onsuccess = () => done(request.result);
    request.onerror = () => fail(request.error);
  });
  const pages = ws.rootYDoc.getMap('meta').get('pages');
  const metas = [];
  for (let n = from; n < to; n++) {
    const id = `scale${String(n).padStart(6, '0')}`;
    const doc = new Y.Doc({ guid: id });
    encodeNote(doc, id, 20, i =>
      `Note ${n} line ${i}${i === 1 ? ` #tag${n % 100}` : ''} `.padEnd(
        200,
        'This is a sample paragraph. '
      )
    );
    const bin = Y.encodeStateAsUpdate(doc);
    doc.destroy();
    const time = new Date();
    const trx = db.transaction(
      ['snapshots', 'clocks', 'indexerSync'],
      'readwrite'
    );
    trx
      .objectStore('snapshots')
      .put({ docId: id, bin, createdAt: time, updatedAt: time });
    trx.objectStore('clocks').put({ docId: id, timestamp: time });
    // AFFiNE's own search index is not measured here.
    trx
      .objectStore('indexerSync')
      .put({ docId: id, indexedClock: time, indexerVersion: 1000 });
    if (n % 200 === 0) {
      await new Promise((done, fail) => {
        trx.oncomplete = done;
        trx.onerror = () => fail(trx.error);
      });
    }
    metas.push(
      new Y.Map([
        ['id', id],
        ['title', `Note ${n}`],
        ['createDate', Date.now()],
        ['tags', new Y.Array()],
      ])
    );
  }
  db.close();
  ws.rootYDoc.transact(() => {
    // The app adds a missing one by itself, but in a transaction for each note.
    const spaces = ws.rootYDoc.getMap('spaces');
    metas.forEach((_, i) => {
      const guid = `scale${String(from + i).padStart(6, '0')}`;
      spaces.set(guid, new Y.Doc({ guid }));
    });
    pages.push(metas);
  });
  await ws.engine.doc.waitForUpdated(ws.id, AbortSignal.timeout(60_000));

  function encodeNote(doc, id, count, text) {
    const blocks = doc.getMap('blocks');
    const add = (key, flavour, children, props) =>
      blocks.set(
        key,
        new Y.Map([
          ['sys:id', key],
          ['sys:flavour', flavour],
          ['sys:version', flavour === 'affine:page' ? 2 : 1],
          ['sys:children', Y.Array.from(children)],
          ...Object.entries(props).map(([k, v]) => [`prop:${k}`, v]),
        ])
      );
    doc.transact(() => {
      const lines = Array.from({ length: count }, (_, i) => `${id}-${i}`);
      add(`${id}-page`, 'affine:page', [`${id}-note`], {
        title: new Y.Text(id),
      });
      add(`${id}-note`, 'affine:note', lines, {
        xywh: '[0,0,498,92]',
        index: 'a0',
        hidden: false,
        displayMode: 'both',
      });
      for (const [i, key] of lines.entries()) {
        add(key, 'affine:paragraph', [], {
          type: 'text',
          text: new Y.Text(text(i)),
          collapsed: false,
        });
      }
    });
  }
}

/** One note, written through the plugin API as an import would. */
async function seedLarge({ blocks, records }) {
  const { ctx } = window.scale;
  const ws = ctx.workspaces.current;
  const note = await ctx.docs.create(ws, { title: 'Large' });
  const id = note.id ?? note;
  const began = performance.now();
  const edited = ctx.docs.edit(ws, id, doc => {
    const first = doc.blocks().find(b => b.flavour === 'affine:paragraph');
    const parent = doc.parent(first.id);
    for (let i = 1; i < blocks; i++) {
      doc.insertBlock(parent, {
        flavour: 'affine:paragraph',
        text: `Line ${i} of a large note`,
      });
    }
    const lines = doc
      .blocks()
      .filter(b => b.flavour === 'affine:paragraph')
      .slice(0, records);
    for (const { id: line } of lines) {
      doc.records(line).set('card', { due: 1, ease: 2.5 });
    }
  });
  // A slow disk is no failure: the change is there and will be stored.
  await edited.catch(async error => {
    if (error.code !== 'timeout') {
      throw error;
    }
    const { doc } = window.currentWorkspace.engine;
    await doc.waitForUpdated(id, AbortSignal.timeout(120_000));
  });
  return { id, seedMs: performance.now() - began };
}

/** Read every note, and watch what that does to the page. */
async function scanAll() {
  const { ctx } = window.scale;
  const tasks = [];
  const watch = new PerformanceObserver(list =>
    list
      .getEntries()
      .forEach(task => tasks.push([task.startTime, task.duration]))
  );
  watch.observe({ entryTypes: ['longtask'] });
  const began = performance.now();
  const seen = {};
  let blocks = 0;
  let first;
  for await (const result of ctx.docs.scan(ctx.workspaces.current)) {
    first ??= performance.now() - began;
    seen[result.status] = (seen[result.status] ?? 0) + 1;
    blocks += result.blocks?.length ?? 0;
  }
  const ms = performance.now() - began;
  await new Promise(done => setTimeout(done, 100));
  watch.disconnect();
  return { ms, first, blocks, seen, tasks };
}

/** How long a scan goes on after it was cancelled. */
async function abortScan() {
  const { ctx } = window.scale;
  const controller = new AbortController();
  let aborted;
  let after = 0;
  setTimeout(() => {
    aborted = performance.now();
    controller.abort();
  }, 300);
  try {
    for await (const _ of ctx.docs.scan(ctx.workspaces.current, {
      signal: controller.signal,
    })) {
      after += aborted ? 1 : 0;
    }
  } catch {
    return { ms: performance.now() - aborted, after };
  }
  return { ms: 0, after, finished: true };
}

async function measureLarge(id, { records }, run) {
  const { ctx } = window.scale;
  const ws = ctx.workspaces.current;
  const time = async run => {
    const began = performance.now();
    const value = await run();
    return [performance.now() - began, value];
  };
  const [read, blocks] = await time(() => ctx.docs.readBlocks(ws, id));
  const [open, doc] = await time(() => ctx.docs.get(ws, id));
  const lines = doc.blocks().filter(b => b.flavour === 'affine:paragraph');
  const [parents] = await time(() => lines.forEach(b => doc.parent(b.id)));
  const [all, cards] = await time(() =>
    lines.map(b => doc.records(b.id).get('card'))
  );
  // Only the seeded lines: the writes of an earlier run gave others a card.
  const kept = cards.slice(0, records).filter(Boolean).length;
  if (kept !== records) {
    throw new Error(`${kept} of ${records} records`);
  }
  let events = 0;
  const watching = [
    doc.onDidChange(() => events++),
    doc.watchRecords(lines[0].id, () => events++),
  ];
  const writes = [];
  for (let i = 0; i < 100; i++) {
    const line = lines[(i * 97) % lines.length].id;
    const began = performance.now();
    doc.transact(() => {
      // Other values in each run, so that each one writes.
      doc.records(line).set('card', { due: run * 1000 + i, ease: 2.5 });
      doc.updateBlock(line, { type: `h${run}` });
    });
    writes.push(performance.now() - began);
    await new Promise(done => setTimeout(done, 0));
  }
  watching.forEach(each => each.dispose());
  writes.sort((a, b) => a - b);
  return {
    blocks: blocks.length,
    read,
    open,
    parents,
    records: all,
    events,
    write: writes[50],
    slowWrite: writes[95],
  };
}

/** GitHub shows its log only to who is signed in, but this to everyone. */
function annotate(text) {
  if (process.env.GITHUB_ACTIONS) {
    const line = text.slice(0, 3000).replaceAll('%', '%25');
    console.log(`::error title=scale::${line.replaceAll('\n', '%0A')}`);
  }
}
process.on('uncaughtExceptionMonitor', error =>
  annotate(String(error?.stack ?? error))
);

const browser = await chromium.launch();
const failures = [];
const report = { cpu, notes: [], large: undefined };

/**
 * `measure` returns [value, limit] by name. It runs again, at most twice, while
 * something was over its limit in every run so far.
 */
async function timed(label, measure) {
  const best = {};
  for (let run = 1; ; run++) {
    for (const [name, [value, limit]] of Object.entries(await measure(run))) {
      best[name] = [Math.min(value, best[name]?.[0] ?? value), limit * cpu];
    }
    const over = Object.entries(best)
      .filter(([, [value, limit]]) => value > limit)
      .map(
        ([name, [value, limit]]) =>
          `${label}, ${name}: ${Math.round(value)}, over ${limit}`
      );
    if (!over.length) {
      return;
    }
    if (run === 3) {
      failures.push(...over.map(text => `${text} in all ${run} runs`));
      return;
    }
    console.log(`Measuring again after run ${run}: ${over.join('; ')}`);
  }
}
try {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    serviceWorkers: 'block',
  });
  const errors = [];
  await context.addInitScript(
    ({ id, origin, approval }) => {
      localStorage.setItem('disableSharedWorker', 'true');
      localStorage.setItem('app_config', '{"onBoarding":false}');
      localStorage.setItem(
        'extensions:local:affine:trusted-plugin-server',
        origin
      );
      localStorage.setItem(`extensions:local:enabled:${id}`, approval);
      // From a key press until the frame that shows it.
      window.typing = [];
      addEventListener(
        'keydown',
        ({ timeStamp }) =>
          requestAnimationFrame(() =>
            setTimeout(() => window.typing.push(performance.now() - timeStamp))
          ),
        true
      );
    },
    { id, origin, approval: savedApproval(origin, entry) }
  );
  await context.route(/^https?:/, async route => {
    const url = new URL(route.request().url());
    const { pathname } = url;
    if (url.origin !== origin) {
      return route.abort();
    }
    if (pathname === '/api/auth/session') {
      return route.fulfill({ json: {} });
    }
    if (pathname === '/plugins/index.json') {
      return route.fulfill({ json: [entry] });
    }
    if (pathname.startsWith('/plugins/')) {
      const body = files[pathname.slice(`/plugins/${id}/`.length)];
      return route.fulfill({ body });
    }
    if (pathname.startsWith('/api/') || pathname === '/graphql') {
      return route.fulfill({ status: 404 });
    }
    const path = resolve(
      dist,
      extname(pathname) ? '.' + pathname : 'index.html'
    );
    assert(path.startsWith(dist + sep));
    return route.fulfill({ path }).catch(() => route.fulfill({ status: 404 }));
  });
  const page = await context.newPage();
  page.setDefaultTimeout(120_000);
  page.on('pageerror', error => errors.push(error.message.slice(0, 300)));
  page.on('console', message => {
    if (message.text().includes('failed to apply update')) {
      errors.push(message.text().slice(0, 300));
    }
  });
  const session = await context.newCDPSession(page);
  const paragraph = page.locator('affine-paragraph v-line').first();
  let home = origin;
  const slowDown = rate =>
    session.send('Emulation.setCPUThrottlingRate', { rate });
  const start = async () => {
    await slowDown(1);
    await page.goto(home, { waitUntil: 'domcontentloaded' });
    await paragraph.waitFor().catch(async error => {
      console.error(errors, page.url());
      console.error(
        await page.evaluate(() => document.body.innerText.slice(0, 500))
      );
      throw error;
    });
    await page.waitForFunction(() => window.scale);
    // Later starts open the same note.
    home = page.url();
    // What the start queued is not part of the scan.
    await page.waitForTimeout(4000);
    await slowDown(cpu);
  };
  const heap = async () => {
    const { usedSize } = await session.send('Runtime.getHeapUsage');
    return usedSize / 1e6;
  };
  /** Type until `job` ends. */
  const typeDuring = async job => {
    await paragraph.click();
    await page.evaluate(() => (window.typing.length = 0));
    let running = true;
    let peak = 0;
    const done = job.finally(() => (running = false));
    while (running) {
      await page.keyboard.press('x');
      peak = Math.max(peak, await heap());
      await page.waitForTimeout(60);
    }
    const value = await done;
    const delays = await page.evaluate(() =>
      window.typing.toSorted((a, b) => a - b)
    );
    return {
      value,
      peak,
      typing: delays[Math.floor(delays.length * 0.95)],
      keys: delays.length,
    };
  };

  /**
   * Scan all notes under the CPU profiler, which says when garbage was
   * collected. The longest long task, with and without that.
   */
  const scanProfiled = async () => {
    await session.send('Profiler.enable');
    await session.send('Profiler.start');
    // The profile has a clock of its own: this call shows where it stands.
    const mark = await page.evaluate(() =>
      (function scaleMark() {
        const at = performance.now();
        while (performance.now() < at + 20);
        return at;
      })()
    );
    const { tasks, ...scan } = await page.evaluate(() =>
      window.scale.scanAll()
    );
    const { profile } = await session.send('Profiler.stop');
    const named = name =>
      new Set(
        profile.nodes
          .filter(({ callFrame }) => callFrame.functionName === name)
          .map(({ id }) => id)
      );
    const marks = named('scaleMark');
    const collector = named('(garbage collector)');
    let time = profile.startTime;
    const times = profile.timeDeltas.map(delta => (time += delta));
    const first = profile.samples.findIndex(id => marks.has(id));
    assert(first >= 0, 'The profile does not show the mark');
    // Milliseconds of the page's clock.
    const at = index => mark + (times[index] - times[first]) / 1000;
    const collected = profile.samples.flatMap((id, index) =>
      collector.has(id) && index + 1 < times.length
        ? [[at(index), at(index + 1)]]
        : []
    );
    let longestTask = 0;
    let longestTaskWithGc = 0;
    for (const [start, duration] of tasks) {
      let gc = 0;
      for (const [from, to] of collected) {
        gc += Math.max(
          0,
          Math.min(to, start + duration) - Math.max(from, start)
        );
      }
      longestTask = Math.max(longestTask, duration - gc);
      longestTaskWithGc = Math.max(longestTaskWithGc, duration);
    }
    return { ...scan, longestTask, longestTaskWithGc };
  };

  await start();
  let made = 0;
  for (const size of sizes) {
    await slowDown(1);
    await page.evaluate(
      ([from, to]) => window.scale.seedNotes(from, to),
      [made, size]
    );
    made = size;
    await timed(`${size} notes`, async () => {
      await start();
      const quiet = await typeDuring(page.waitForTimeout(2000));
      await session.send('HeapProfiler.collectGarbage');
      const base = await heap();
      const run = await typeDuring(scanProfiled());
      await session.send('HeapProfiler.collectGarbage');
      const kept = (await heap()) - base;
      const abort = await page.evaluate(() => window.scale.abortScan());
      const { value: scan } = run;
      assert(scan.seen.ready >= size, JSON.stringify(scan.seen));
      assert.equal(abort.after, 0, 'Notes came after the scan was cancelled');
      const row = {
        notes: size,
        blocks: scan.blocks,
        scanMs: scan.ms,
        firstMs: scan.first,
        longestTaskMs: scan.longestTask,
        longestTaskWithGcMs: scan.longestTaskWithGc,
        typingMs: run.typing,
        typingQuietMs: quiet.typing,
        heapAddedMB: run.peak - base,
        heapKeptMB: kept,
        abortMs: abort.ms,
      };
      report.notes.push(row);
      console.log(JSON.stringify(row, (_, v) => (v > 10 ? Math.round(v) : v)));
      if (row.heapAddedMB > limits.heapMB) {
        failures.push(`${size} notes: ${row.heapAddedMB} MB more memory`);
      }
      return {
        'ms per note': [scan.ms / size, limits.scanPerNote],
        'longest task': [scan.longestTask, limits.longestTask],
        'longest task with GC': [
          scan.longestTaskWithGc,
          limits.longestTaskWithGc,
        ],
        typing: [run.typing, limits.typing],
        cancel: [abort.ms, limits.abort],
      };
    });
  }

  await slowDown(1);
  const { id: note, seedMs } = await page.evaluate(
    size => window.scale.seedLarge(size),
    large
  );
  await timed('The large note', async run => {
    await start();
    const row = {
      seedMs,
      ...(await page.evaluate(
        ([note, size, run]) => window.scale.measureLarge(note, size, run),
        [note, large, run]
      )),
    };
    report.large = row;
    console.log(JSON.stringify(row, (_, v) => (v > 10 ? Math.round(v) : v)));
    return {
      reading: [row.read, limits.readLarge],
      opening: [row.open, limits.openLarge],
      'a write': [row.write, limits.writeLarge],
    };
  });
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  if (process.env.AFFINE_SCALE_REPORT) {
    await writeFile(
      process.env.AFFINE_SCALE_REPORT,
      JSON.stringify(report, null, 2)
    );
  }
}
if (failures.length) {
  console.error(failures.join('\n'));
  annotate(failures.join('\n'));
  process.exitCode = 1;
}
