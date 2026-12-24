// Yjs remembers where it was in a list or text. While it reports an update of
// another device, a listener can write before that memory has been cleared.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Y } from './load-module.mjs';
import {
  card,
  line,
  modelsOf,
  open,
  openTwo,
  shownIn,
  sync,
} from './note-fixture.mjs';

const lines = count => Array.from({ length: count }, (_, i) => `L${i}`);
/** The order of the update decides which listeners run first. */
const send = (from, to) =>
  Y.applyUpdate(
    to.document.spaceDoc,
    Y.encodeStateAsUpdate(
      from.document.spaceDoc,
      Y.encodeStateVector(to.document.spaceDoc)
    ),
    'nbstore-frontend'
  );

/** The page lists every block once, and each of them exists. */
function whole(page) {
  const blocks = page.document.spaceDoc.getMap('blocks');
  const listed = [...blocks.values()].flatMap(block =>
    block.get('sys:children').toArray()
  );
  assert.deepEqual(
    listed.filter(id => !blocks.has(id)),
    []
  );
  assert.equal(new Set(listed).size, listed.length);
  assert.equal(shownIn(page).size, blocks.size);
  modelsOf(page.store);
}

const writes = {
  'deletes a block': ({ doc, find }) => doc.deleteBlock(find('L3')),
  'moves a block': ({ doc, find, note }) =>
    doc.moveBlock(find('L3'), note, find('one')),
  'inserts a block': ({ doc, find, note }) =>
    doc.insertBlock(note, line('new'), find('L3')),
  'inserts a custom block': ({ doc, find }) =>
    doc.insertCustomBlock(card('new'), { before: find('L3') }),
  'replaces a blank line': ({ doc, find }) =>
    doc.moveBlock(find('L3'), { after: find('blank'), replaceEmpty: true }),
  'edits a text': ({ doc, find }) => {
    doc.replaceText(find('long'), 40, 5, 'NEW');
  },
};

for (const shown of [false, true]) {
  const where = shown ? 'an open' : 'a closed';
  for (const count of [8, 5]) {
    for (const name of Object.keys(writes)) {
      const what = `a listener that ${name} among ${count} lines during an update of ${where} note`;
      test(what, async t => {
        /** Both devices at the end, with the write at once or afterwards. */
        const outcome = async during => {
          const [left, right] = await openTwo(t, { shown });
          const { doc, note } = left;
          doc.transact(() => {
            lines(count).forEach(text => doc.insertBlock(note, line(text)));
            left.blank = doc.insertBlock(note, line(''));
          });
          sync(left, right);
          const one = left.find('one');
          const long = 'x'.repeat(60);
          doc.transact(() => doc.setText(left.find('two'), long));
          sync(left, right);
          const find = text =>
            text in found ? found[text]() : left.find(text);
          left.two = left.find(long);
          const found = { long: () => left.two, blank: () => left.blank };
          let ran = 0;
          const run = () => {
            ran++;
            doc.transact(() => writes[name]({ doc, note, find }));
          };
          const watch = doc.watchRecords(one, ({ source }) => {
            if (during && source !== 'plugin' && !ran) {
              run();
            }
          });
          t.after(() => watch.dispose());
          // Yjs now remembers a place at the end, and one in the text.
          left.store.addBlock('affine:paragraph', {}, note, count);
          doc.transact(() => {
            doc.replaceText(left.two, 42, 0, '|');
          });
          right.doc.transact(() => right.doc.records(one).set('done', true));
          right.store.addBlock('affine:paragraph', {}, note, 0);
          right.store.addBlock('affine:paragraph', {}, note, 0);
          right.doc.transact(() =>
            right.doc.replaceText(left.two, 0, 0, 'right ')
          );
          send(right, left);
          if (!during) {
            run();
          }
          assert.equal(ran, 1);
          send(left, right);
          [left, right].forEach(whole);
          assert.deepEqual(left.data(), right.data());
          return JSON.stringify([left.tree(), left.doc.block(left.two).text]);
        };
        assert.equal(await outcome(true), await outcome(false));
      });
    }
  }
}

/** The next search in a list of blocks goes wrong, as a fault of Yjs would. */
function breakList(page, id, key = 'sys:children') {
  const list = page.document.spaceDoc.getMap('blocks').get(id).get(key);
  let last = list._start;
  while (last.right) {
    last = last.right;
  }
  list._searchMarker = [{ p: last, index: -99, timestamp: 0 }];
  return () => (list._searchMarker = []);
}

for (const shown of [false, true]) {
  const where = shown ? 'an open' : 'a closed';
  test(`an edit that the app cannot do fails and changes nothing in ${where} note`, async t => {
    const logged = t.mock.method(console, 'error', () => {});
    const page = await open(t, { shown });
    const { doc, note, find } = page;
    let blank, rows;
    doc.transact(() => {
      lines(8).forEach(text => doc.insertBlock(note, line(text)));
      blank = doc.insertBlock(note, line(''));
      rows = doc.insertBlock(note, {
        flavour: 'affine:database',
        props: {
          columns: ['a', 'b', 'c'].map(name => ({ name, type: 'rich-text' })),
          rows: [{ title: 'r' }],
        },
      });
    });
    const database = doc.database(rows);
    const column = database.columns().at(-1).id;
    const [one, L5] = ['one', 'L5'].map(find);
    const before = page.data();
    const refused = { name: 'PluginError', code: 'unavailable' };
    const events = [];
    const watch = doc.onDidChange(event => events.push(event));
    t.after(() => watch.dispose());
    const place = { after: blank, replaceEmpty: true };
    // What fails, the list that it fails in, and whether it does so halfway.
    const edits = {
      delete: [() => doc.deleteBlock(L5), false, note],
      move: [() => doc.moveBlock(L5, one), false, note],
      replace: [() => doc.insertCustomBlock(card('y'), place), true, note],
      'delete a column': [
        () => database.deleteColumn(column),
        false,
        rows,
        'prop:columns',
      ],
    };
    for (const [name, [edit, isHalf, ...list]] of Object.entries(edits)) {
      const fails = fn => {
        assert.throws(() => doc.transact(fn), refused, name);
        assert.deepEqual(page.data(), before, name);
        assert.deepEqual(events, [], name);
      };
      fails(() => {
        doc.insertBlock(one, line('x'));
        breakList(page, ...list);
        edit();
      });
      const goOn = () => {
        const mend = breakList(page, ...list);
        assert.throws(edit, refused, name);
        mend();
        doc.insertBlock(one, line('x'));
      };
      if (isHalf) {
        // It does not help to go on as if nothing had happened.
        fails(goOn);
      } else {
        doc.transact(goOn);
        doc.transact(() => doc.deleteBlock(doc.block(one).children[0]));
        assert.deepEqual(page.data(), before, name);
        assert.equal(events.splice(0).length, 2);
      }
    }
    // What is refused before it writes anything does no harm.
    const { docCollection } = page.workspace;
    const { idGenerator } = docCollection;
    doc.transact(() => {
      docCollection.idGenerator = () => one;
      assert.throws(() => doc.insertBlock(note, line('x')), refused);
      docCollection.idGenerator = idGenerator;
      doc.deleteBlock(L5);
    });
    assert.equal(find('L5'), undefined);
    assert.equal(events.length, 1);
    assert.equal(logged.mock.callCount(), 0);
    whole(page);
  });
}

test('listeners write during updates as they would afterwards', async t => {
  const rounds = Number(process.env.BA_ROUNDS ?? 15);
  const total = { heard: 0, early: 0 };
  for (let round = 1; round <= rounds; round++) {
    /** `order` are the listeners that ran in the other case. */
    const play = async (t, order) => {
      let seed = round;
      const random = max => {
        seed = (seed * 48271) % 2147483647;
        return seed % max;
      };
      const pick = list => list[random(list.length)];
      const [left, right] = await openTwo(t, { shown: !!(round % 2) });
      // They decide the order of what both insert at one place.
      [left, right].forEach(({ document }, index) => {
        document.spaceDoc.clientID = 1 + ((index + round) % 2);
      });
      const ids = {};
      left.doc.transact(() => {
        const { doc, note } = left;
        lines(4 + random(8)).forEach(text => {
          doc.insertBlock(note, line(text, { children: [line(`in ${text}`)] }));
        });
        ids.rows = doc.insertBlock(note, {
          flavour: 'affine:database',
          props: {
            rows: lines(6).map(title => ({ title })),
          },
        });
        ids.one = left.find('one');
        doc.records(ids.one).set('key', 0);
        doc.sharedText(ids.one, 'text').set('0123456789'.repeat(4));
      });
      sync(left, right);
      const heard = [];
      let isEarly = false;
      let isReceiving = false;
      left.document.spaceDoc.on('beforeObserverCalls', () => (isEarly = true));
      left.document.spaceDoc.on('afterTransaction', () => (isEarly = false));

      /** The same edit for the same numbers and the same note. */
      const edit = ({ doc, note }) => {
        const blocks = doc.blocks();
        const nested = id => {
          const all = [id];
          for (const key of all) {
            all.push(...(doc.block(key)?.children ?? []));
          }
          return all;
        };
        const database = doc.block(ids.rows) && doc.database(ids.rows);
        const rows = database?.rows().map(({ id }) => id) ?? [];
        const text = blocks.filter(
          ({ id, flavour }) =>
            flavour === 'affine:paragraph' && !rows.includes(id)
        );
        const { id } = pick(text);
        const target = pick(
          text.filter(({ id: to }) => !nested(id).includes(to))
        );
        const at = target && {
          [pick(['before', 'after', 'parent'])]: target.id,
        };
        const shared = doc.sharedText(ids.one, 'text');
        doc.transact(() => {
          for (let i = random(3); i >= 0; i--) {
            [
              () =>
                doc.block(id) &&
                !nested(id).includes(ids.one) &&
                doc.deleteBlock(id, { recursive: true }),
              () =>
                at &&
                doc.block(id) &&
                doc.block(target.id) &&
                !nested(id).includes(target.id) &&
                doc.moveBlock(id, at),
              () =>
                doc.insertBlock(
                  note,
                  line('new'),
                  doc.block(note).children[random(4)]
                ),
              () =>
                target &&
                doc.block(target.id) &&
                doc.insertCustomBlock(card('own'), target.id),
              () => {
                const { length } = shared.value;
                const start = random(length || 1);
                const end = Math.min(length, start + random(4));
                shared.edit([
                  {
                    start,
                    expected: shared.value.slice(start, end),
                    replacement: '+',
                  },
                ]);
              },
              () => {
                const block = doc.block(ids.one);
                const start = random(block.text.length + 1);
                doc.replaceText(
                  ids.one,
                  start,
                  random(block.text.length - start + 1),
                  'word'
                );
              },
              () => database?.insertRow({ title: 'new' }, pick(rows)),
              () =>
                rows.length > 1 &&
                doc.block(rows[0]) &&
                database.moveRow(rows[0], rows.at(-1)),
            ][random(8)]();
          }
        });
      };
      const { doc } = left;
      const hear = name => {
        if (heard.length < 6) {
          heard.push(name);
          total.heard++;
          total.early += isEarly;
          edit(left);
        }
      };
      const listen = name => event => {
        if (isReceiving && !order && event.source !== 'plugin') {
          hear(name);
        }
      };
      const tokens = [
        doc.watchRecords(ids.one, listen('records')),
        doc.sharedText(ids.one, 'text').onDidChange(listen('text')),
        doc.onDidChange(listen('note')),
        doc.database(ids.rows).onDidChange(listen('database')),
        left.ctx.docs.onDidChange(left.ws, listen('notes')),
      ];
      // Both devices work alone for a while. The first one only adds.
      const add = () => {
        const count = doc.block(left.note).children.length;
        left.store.addBlock('affine:paragraph', {}, left.note, random(count));
        doc.transact(() => {
          const shared = doc.sharedText(ids.one, 'text');
          const start = random(shared.value.length);
          shared.edit([{ start, expected: '', replacement: '|' }]);
          doc.replaceText(ids.one, random(3), 0, '|');
          doc.database(ids.rows).insertRow({ title: '|' });
        });
      };
      for (let i = random(3); i >= 0; i--) {
        add();
      }
      for (let i = 1 + random(4); i >= 0; i--) {
        right.doc.transact(() => right.doc.records(ids.one).set('key', i));
        edit(right);
      }
      seed = round * 7919;
      isReceiving = true;
      send(right, left);
      isReceiving = false;
      order?.forEach(hear);
      tokens.forEach(token => token.dispose());
      send(left, right);
      assert.deepEqual(left.data(), right.data());
      whole(left);
      whole(right);
      return { heard, data: left.data() };
    };
    await t.test(`round ${round}`, async t => {
      const during = await play(t);
      const after = await play(t, during.heard);
      assert.deepEqual(during.data, after.data);
    });
  }
  t.diagnostic(JSON.stringify(total));
  assert(total.early > rounds);
});
