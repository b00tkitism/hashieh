// Two independent fixture owners use only public host calls and their own UI.
export function activate(ctx) {
  const name = ctx.plugin.id.split('.').at(-1);
  const owners = (window.sidebarProbes ??= {});
  const state = (owners[name] = {
    mounted: 0,
    disposed: 0,
    actions: 0,
    languages: 0,
    restores: [],
  });

  const slot = ctx.ui.slots.register('app.sidebar', element => {
    state.mounted++;
    const save = document.createElement('button');
    const restore = document.createElement('button');
    save.type = restore.type = 'button';
    save.textContent = 'Mark';
    restore.textContent = 'Return';
    const group = ctx.ui.keyboardGroup(name + ' tools', [save, restore]);
    let bookmark;
    save.onclick = () => {
      save.focus();
      state.actions++;
      bookmark?.dispose();
      bookmark = ctx.ui.rememberFocus();
    };
    restore.onclick = () => {
      state.restores.push(bookmark?.restore() ?? false);
    };

    const localize = () => {
      const rtl = ctx.i18n.locale.startsWith('fa');
      group.element.dir = rtl ? 'rtl' : 'ltr';
      save.textContent = rtl ? 'ثبت' : 'Mark';
      restore.textContent = rtl ? 'بازگشت' : 'Return';
    };
    const language = ctx.i18n.onDidChange(() => {
      state.languages++;
      localize();
    });
    localize();
    element.append(group.element);

    return {
      dispose() {
        state.disposed++;
        save.onclick = restore.onclick = null;
        bookmark?.dispose();
        language.dispose();
        group.dispose();
        // Keep only the test handle needed to probe the detached button once.
        state.probeDetached = () => {
          save.click();
          delete state.probeDetached;
        };
      },
    };
  });
  state.stop = () => slot.dispose();
}
