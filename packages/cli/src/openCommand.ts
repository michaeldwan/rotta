/**
 * The command, with its arguments, that opens `url` in the default browser on
 * this platform: one choice for `things dash` and the browser sign-in.
 */
export const openCommand = (url: string): readonly [string, ...Array<string>] =>
  process.platform === "darwin"
    ? ["open", url]
    : process.platform === "win32"
      ? ["rundll32", "url.dll,FileProtocolHandler", url]
      : ["xdg-open", url];
