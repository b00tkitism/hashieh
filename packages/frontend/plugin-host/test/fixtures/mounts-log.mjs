// Counts the calls that the host makes to each view.
const { log } = window;
// A second evaluation of this module is a second plugin instance.
export const instance = (log.instances = (log.instances ?? 0) + 1);
export const count = (name, event) => {
  const key = `${name}:${event}`;
  log[key] = (log[key] ?? 0) + 1;
};
export const counted = (name, mount) => (el, props) => {
  count(name, 'mount');
  const view = mount(el, props);
  return {
    update: view.update && (next => (count(name, 'update'), view.update(next))),
    dispose: () => (count(name, 'dispose'), view.dispose()),
  };
};
