// Random keys while a list of suggestions waits for its items, compared with a
// model of the rule in src/completion.ts: letters, Enter, arrows, Backspace and
// Escape, with answers that come sooner, later, empty or not in time.
//
// Usage: node test/waiting-keys.mjs [--webkit] [--programs=60] [--jobs=2]
//   [--seed=1] [--android=true|false]
// A program that fails is made shorter and printed with its number. To repeat
// it: --programs=1 --seed=<number> --android=<way>.
import assert from 'node:assert/strict';

import { check, finish, isWebKit } from './editor-page.mjs';

const option = (name, value) =>
  process.argv.find(arg => arg.startsWith(`--${name}=`))?.split('=')[1] ??
  value;
const programs = Number(option('programs', isWebKit ? 30 : 60));
const jobs = Number(option('jobs', 2));
const firstSeed = Number(option('seed', 1));
const way = option('android');

function randomOf(seed) {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

const keyNames = {
  enter: 'Enter',
  down: 'ArrowDown',
  up: 'ArrowUp',
  escape: 'Escape',
  back: 'Backspace',
  left: 'ArrowLeft',
  right: 'ArrowRight',
};

/** What the note and the list should be after each step. */
class Model {
  lines = ['ab ', 'next'];
  line = 0;
  offset = 3;
  /** The word that the plugin was asked for: `items` once it has answered. */
  search;
  /** What is on the screen. It waits while its rows belong to an older word. */
  list;
  held = [];
  dismissed = new Set();
  taken = 0;

  get text() {
    return this.lines[this.line];
  }

  get state() {
    return { lines: this.lines, caret: [this.line, this.offset] };
  }

  /** The word after the last colon before the caret, as in `finder`. */
  word() {
    const before = this.text.slice(0, this.offset);
    const start = before.lastIndexOf(':');
    const query = before.slice(start + 1);
    return start < 0 ||
      /[\p{L}\p{N}]$/u.test(before.slice(0, start)) ||
      /^\s/.test(query)
      ? undefined
      : { place: `${this.line},${start}`, start, query };
  }

  look(typed) {
    const word = this.word();
    const last =
      this.search && this.search.place === word?.place
        ? this.search
        : undefined;
    let next = last?.query === word?.query ? last : undefined;
    if (word && !next) {
      const hasSpace = /\s/.test(word.query);
      const isRefused =
        this.dismissed.has(word.place) ||
        (last ? !last.items?.length && last.items && hasSpace : hasSpace) ||
        (!last && !typed);
      next = isRefused ? undefined : word;
    }
    for (const place of this.dismissed) {
      if (place !== word?.place) this.dismissed.delete(place);
    }
    if (!next) {
      this.close();
    } else if (next !== last) {
      this.search = next;
      if (this.list) this.list.waits = true;
    }
  }

  close() {
    this.search = undefined;
    this.list = undefined;
  }

  /** A key acts on the list, or in the note if nothing can be chosen. */
  use(step) {
    const rows = this.list?.waits ? [] : (this.list?.rows ?? []);
    if (step !== 'enter') {
      if (rows.length) {
        const by = step === 'down' ? 1 : -1;
        this.list.index = (this.list.index + by + rows.length) % rows.length;
      }
      return;
    }
    const { text, offset } = this;
    if (rows.length) {
      const { start, query } = this.search;
      const item = `{${rows[this.list.index]}}`;
      const rest = text.slice(start + 1 + query.length);
      this.lines[this.line] = text.slice(0, start) + item + rest;
      this.offset = start + item.length;
      this.taken++;
    } else {
      this.lines.splice(
        this.line++,
        1,
        text.slice(0, offset),
        text.slice(offset)
      );
      this.offset = 0;
    }
    this.close();
  }

  settle() {
    for (const step of this.held.splice(0)) this.use(step);
  }

  /** Whether this says what a step does. Arrows between lines depend on fonts. */
  knows([step]) {
    const isFree = !this.held.includes('enter');
    switch (step) {
      case 'down':
      case 'up':
        return (
          isFree && !!this.list && (this.list.waits || !!this.list.rows[0])
        );
      case 'back':
      case 'left':
        return isFree && this.offset > 0;
      case 'right':
        return isFree && this.offset < this.text.length;
      case 'escape':
        return !!this.list;
      case 'answer':
        return !!this.search && !this.search.items;
      case 'late':
        return !!this.search && !this.search.items && !this.search.isLate;
      default:
        return true;
    }
  }

  run([step, value]) {
    const { text, offset } = this;
    switch (step) {
      case 'type':
        this.settle();
        this.lines[this.line] =
          this.text.slice(0, this.offset) +
          value +
          this.text.slice(this.offset);
        this.offset++;
        this.look(true);
        break;
      case 'enter':
      case 'down':
      case 'up':
        if (this.list?.waits) this.held.push(step);
        else this.use(step);
        break;
      case 'escape':
        this.settle();
        if (this.search) this.dismissed.add(this.search.place);
        this.close();
        break;
      case 'back':
        this.settle();
        this.lines[this.line] = text.slice(0, offset - 1) + text.slice(offset);
        this.offset--;
        this.look(true);
        break;
      case 'left':
      case 'right':
        this.settle();
        this.offset += step === 'left' ? -1 : 1;
        if (this.search) this.look(false);
        break;
      case 'answer':
        this.search.items = value;
        this.list = value.length ? { rows: value, index: 0 } : undefined;
        this.settle();
        break;
      case 'late':
        this.search.isLate = true;
        this.list = { rows: [], index: 0 };
        this.settle();
        break;
    }
  }
}

const weights = {
  ':': 5,
  a: 3,
  b: 3,
  ' ': 1,
  enter: 6,
  down: 4,
  up: 2,
  escape: 1,
  back: 1,
  left: 1,
  right: 1,
  answer: 7,
  late: 2,
};
const steps = Object.entries(weights).flatMap(([step, n]) =>
  Array.from({ length: n }, () => step)
);

/** Steps, each with the time after it. */
function programOf(seed) {
  const random = randomOf(seed);
  const below = n => Math.floor(random() * n);
  const model = new Model();
  const program = [];
  let title = 0;
  while (program.length < 14) {
    const name = steps[below(steps.length)];
    const step = keyNames[name] || name === 'late' ? [name] : ['type', name];
    if (name === 'answer') {
      const titles = Array.from({ length: below(4) }, () => `t${++title}`);
      step.splice(0, 2, name, titles);
    }
    const pause = [0, 0, 20, 90][below(4)];
    if (model.knows(step)) {
      model.run(step);
      program.push({ step, pause });
    }
  }
  return program;
}

const show = program =>
  program
    .map(({ step: [name, value], pause }) => {
      const what =
        name === 'type'
          ? `"${value}"`
          : name === 'answer'
            ? `answer(${value.length})`
            : (keyNames[name] ?? name);
      return pause ? `${what} ${pause}ms` : what;
    })
    .join(', ');

const prepare = page =>
  page.evaluate(async () => {
    addNote('a');
    activate('a');
    await start();
    // The time after which a list says that it is loading passes with `late()`.
    const { setTimeout, clearTimeout } = window;
    const waits = new Map();
    let id = 0;
    window.setTimeout = (run, time, ...rest) => {
      if (time !== 200) return setTimeout(run, time, ...rest);
      waits.set(--id, run);
      return id;
    };
    window.clearTimeout = id => {
      if (!waits.delete(id)) clearTimeout(id);
    };
    window.late = () => {
      const all = [...waits.values()];
      waits.clear();
      all.forEach(run => run());
    };
    let notes = 0;
    window.newNote = async () => {
      window.completion?.dispose();
      late();
      views.page.dispose();
      document.querySelector('.pane')?.remove();
      window.note = `note${++notes}`;
      addNote(note, ['ab ', 'next']);
      activate(note);
      const editor = await openEditor(note, 'left');
      const host = editor.querySelector('editor-host');
      await host.updateComplete;
      host.focus({ preventScroll: true });
      const { TextSelection } = modulesStd;
      const from = { blockId: blocks[note][0], index: 3, length: 0 };
      host.std.selection.setGroup('note', [
        new TextSelection({ from, to: null }),
      ]);
      window.question = undefined;
      window.completion = ctx.editor.registerCompletion({
        trigger: ':',
        provide: query =>
          new Promise(resolve => {
            window.question = {
              query,
              answer(titles) {
                window.question = undefined;
                resolve(titles.map(title => ({ title, text: `{${title}}` })));
              },
            };
          }),
      });
    };
    window.stateOf = () => {
      const { children } = stores[note].getModelById(blocks[note].note);
      const at = ctx.selection.get();
      return {
        lines: children.map(({ text }) => text.toString()),
        caret: at && [children.findIndex(({ id }) => id === at.id), at.offset],
      };
    };
  });

/** What an on-screen keyboard sends for Enter. */
const enterOnScreen = page =>
  page.evaluate(() => {
    const init = { bubbles: true, cancelable: true, composed: true };
    const { activeElement } = document;
    activeElement.dispatchEvent(
      new KeyboardEvent('keydown', { ...init, key: 'Unidentified' })
    );
    activeElement.dispatchEvent(
      new InputEvent('beforeinput', { ...init, inputType: 'insertParagraph' })
    );
  });

/** Undefined if the page does what the model says. */
async function run(page, program, android) {
  await page.evaluate(() => newNote());
  await page.waitForFunction(
    () =>
      document
        .querySelector('affine-paragraph rich-text')
        ?.inlineEditor?.getInlineRange()?.index === 3
  );
  const model = new Model();
  const isAsked = async () => {
    await page.waitForTimeout(android ? 150 : 25);
    return page
      .waitForFunction(
        query => window.question?.query === query,
        model.search.query,
        {
          timeout: 4000,
        }
      )
      .then(
        () => true,
        () => false
      );
  };
  for (const { step, pause } of program) {
    const [name, value] = step;
    if (!model.knows(step)) {
      continue;
    }
    // Android reads a letter and Backspace in the same moment as no change, and
    // then the items on the screen are still right.
    if (name === 'back' && android && model.list?.waits && !(await isAsked())) {
      return `The plugin was not asked for "${model.search.query}"`;
    }
    if (name === 'escape') {
      // Escape is only for a list that was there before it, or else the editor
      // selects the block. WebKit's clock counts whole milliseconds.
      await page.evaluate(() => new Promise(done => setTimeout(done, 2)));
    }
    if (name === 'type') {
      await (android
        ? page.keyboard.insertText(value)
        : page.keyboard.type(value));
    } else if (name === 'enter' && android) {
      await enterOnScreen(page);
    } else if (keyNames[name]) {
      await page.keyboard.press(keyNames[name]);
    } else if (!(await isAsked())) {
      return `The plugin was not asked for "${model.search.query}"`;
    } else if (name === 'late') {
      await page.evaluate(() => late());
    } else {
      await page.evaluate(titles => question.answer(titles), value);
    }
    model.run(step);
    // Browsers report a caret that moves by itself only with the next frame,
    // and Android draws a letter that late.
    const isSlow = ['left', 'right'].includes(name) || (android && !model.list);
    await page.waitForTimeout(isSlow ? Math.max(pause, 60) : pause);
  }
  if (model.list?.waits) {
    // The time passes, so that nothing waits any longer.
    if (!(await isAsked())) {
      return `The plugin was not asked for "${model.search.query}"`;
    }
    await page.evaluate(() => late());
    model.run(['late']);
  }
  const wanted = JSON.stringify(model.state);
  let found;
  for (let i = 0; i < 20; i++) {
    found = JSON.stringify(await page.evaluate(() => stateOf()));
    if (found === wanted) {
      return undefined;
    }
    await page.waitForTimeout(50);
  }
  return `Expected ${wanted}\n   found ${found}`;
}

let next = 0;
let failed = 0;
const ways = way
  ? [way === 'true']
  : isWebKit
    ? [false]
    : Array.from({ length: Math.max(jobs, 2) }, (_, i) => i % 2 === 1);
if (way || isWebKit) {
  while (ways.length < jobs) ways.push(ways[0]);
}

await Promise.all(
  ways.map((android, i) =>
    check(
      `random keys for a list that waits, ${i + 1}${android ? ' on Android' : ''}`,
      async page => {
        if (android) {
          await page.evaluate(() => {
            window.AffineAndroidIME = { getProtocolVersion: () => 1 };
          });
        }
        await prepare(page);
        const found = [];
        while (next < programs && failed < 5) {
          const seed = firstSeed + next++;
          let program = programOf(seed);
          let problem = await run(page, program, android);
          if (!problem) {
            continue;
          }
          failed++;
          for (let i = 0; i < program.length;) {
            const shorter = program.filter((_, j) => j !== i);
            const same = await run(page, shorter, android);
            if (same) {
              [program, problem] = [shorter, same];
            } else {
              i++;
            }
          }
          found.push(`Program ${seed}: ${show(program)}\n${problem}`);
        }
        assert.equal(found.length, 0, found.join('\n'));
      }
    )
  )
);
console.log(`${next} programs from ${firstSeed}, ${failed} wrong`);
await finish();
