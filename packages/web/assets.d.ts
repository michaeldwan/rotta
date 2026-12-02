/**
 * The dashboard's build (`mise run web-build`): each built file's bytes by its
 * path in the build, `index.html` and `_/assets/…`. The build writes the
 * module this declares, `dist/assets.js` (`@things/dashboard/assets-module`); until
 * then there is none to import.
 */
export declare const files: ReadonlyMap<string, Uint8Array>;
