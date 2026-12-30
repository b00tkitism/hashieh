// ID is defined by the test.
// The same code runs as two plugins, which only differ in their ID. Every view
// draws a text field, so a test can see whether it was mounted again.
const log = (window.viewLog ??= []);
const started = Promise.withResolvers();

// Shows whether its context works where the note is shown.
export function configure(host) {
  host.registerBlock({
    flavour: `${ID}:card`,
    version: 1,
    defaults: { title: '' },
    mount(el, { docId, props }) {
      const output = document.createElement('output');
      output.dataset.card = props.title;
      output.textContent = props.title;
      el.append(output);
      started.promise.then(async ctx => {
        const workspace = ctx.workspaces.current;
        const doc = workspace && (await ctx.docs.get(workspace, docId));
        const block = doc?.blocks().find(b => b.flavour === 'affine:paragraph');
        let write = 'none';
        try {
          if (ctx.env.shared) {
            doc.transact(() => doc.setText(block.id, 'changed'));
            write = 'done';
          }
        } catch (error) {
          write = error.code;
        }
        output.textContent = JSON.stringify({
          title: props.title,
          shared: ctx.env.shared,
          read: !!block,
          write,
        });
      }, console.error);
      return { dispose: () => el.replaceChildren() };
    },
  });
}

export function activate(ctx) {
  const name = ctx.plugin.id.slice('org.example.'.length);
  const contexts = (window.viewContexts ??= {});
  contexts[name] = ctx;
  started.resolve(ctx);
  const note = (id, event) => log.push(`${id}:${event}`);

  function panel(id, tall) {
    return (el, props) => {
      note(id, 'mount');
      const text = document.createElement('p');
      const input = document.createElement('input');
      const last = document.createElement('button');
      el.dataset.panel = id;
      last.textContent = `${id} last`;
      last.onclick = () => note(id, 'click');
      const filler = document.createElement('div');
      filler.style.height = tall ? '3000px' : '10px';
      el.append(text, input, filler, last);
      let ticks = 0;
      const stream = document.createElement('output');
      el.append(stream);
      const timer = setInterval(() => {
        stream.textContent = String(++ticks);
      }, 20);
      const show = ({ view, ...next }) => {
        text.textContent = JSON.stringify(next);
        el.view = view;
        el.route = next.route;
      };
      show(props);
      props.view?.signal.addEventListener('abort', () => note(id, 'abort'));
      props.view?.onDidChangeVisibility(visible =>
        note(id, visible ? 'visible' : 'hidden')
      );
      return {
        update(next) {
          note(id, 'update');
          show(next);
        },
        dispose() {
          note(id, 'dispose');
          clearInterval(timer);
        },
      };
    };
  }

  ctx.ui.slots.register('doc.sidebar', panel(`${name}.panel`, true));
  ctx.ui.slots.register('settings', panel(`${name}.settings`, false));
  if (ctx.ui.views) {
    ctx.ui.views.register(`${name}.board`, panel(`${name}.board`, true));
    ctx.ui.views.register(`${name}.chat`, panel(`${name}.chat`, false));
    ctx.ui.views.register(`${name}.list`, panel(`${name}.list`, false));
  }
  for (const id of ['one', 'write', 'many', 'export', 'header', 'all']) {
    ctx.commands.register(`${name}.${id}`, target => {
      (window.menuCalls ??= []).push([`${name}.${id}`, target]);
      window.onMenuCall?.(ctx);
    });
  }
}
