// Component-test environment shims. jsdom implements no layout, so the scroll
// APIs a real browser gives every Element are simply absent — a component that
// keeps its selection in view would throw here for a reason that has nothing to
// do with the component. Stub the missing ones; never replace one jsdom does
// implement.
Element.prototype.scrollIntoView ??= () => undefined;

// ResizeObserver is the same story: it exists in every browser the dashboard runs
// in and in none of jsdom. The graph uses it to learn how much width it has to fit
// its lane into. The stub observes nothing, so a component test sees the fallback
// the graph uses before its first measurement — which is the state it renders in
// for one frame in a real browser too.
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
