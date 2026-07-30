// Component-test environment shims. jsdom implements no layout, so the scroll
// APIs a real browser gives every Element are simply absent — a component that
// keeps its selection in view would throw here for a reason that has nothing to
// do with the component. Stub the missing ones; never replace one jsdom does
// implement.
Element.prototype.scrollIntoView ??= () => undefined;
