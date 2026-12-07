/**
 * Lightweight desktop mode: instead of bundling a 150 MB Chromium (Electron), open the
 * designer in an app-style window of the Chromium-family browser already installed
 * (Edge ships with Windows; Chrome/Chromium/Brave are common on macOS and Linux).
 * Falls back to the default browser. The window shares the browser's existing process,
 * so OpenLabel itself only adds the ~30–60 MB engine process.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

function candidates(): string[] {
  const env = process.env;
  if (process.platform === 'win32') {
    const roots = [env['PROGRAMFILES(X86)'], env.PROGRAMFILES, env.LOCALAPPDATA].filter(Boolean) as string[];
    const rel = [
      'Microsoft\\Edge\\Application\\msedge.exe',
      'Google\\Chrome\\Application\\chrome.exe',
      'BraveSoftware\\Brave-Browser\\Application\\brave.exe',
      'Chromium\\Application\\chrome.exe',
    ];
    return roots.flatMap((r) => rel.map((p) => join(r, p)));
  }
  if (process.platform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    ];
  }
  const dirs = (env.PATH ?? '/usr/bin').split(':');
  const names = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge', 'brave-browser'];
  return dirs.flatMap((d) => names.map((n) => join(d, n)));
}

export function openAppWindow(url: string): ChildProcess | undefined {
  const browser = process.env.OPENLABEL_BROWSER ?? candidates().find((p) => existsSync(p));
  // A browser that cannot start must not take the server down: say so and keep serving.
  const failed = (what: string) => (e: Error) => console.error(`Could not open ${what} (${e.message}); open ${url} in a browser.`);
  if (browser) {
    const child = spawn(browser, [`--app=${url}`, '--window-size=1440,900'], { stdio: 'ignore', detached: false });
    child.on('error', failed(browser));
    return child;
  }
  const opener = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]]
    : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  const child = spawn(opener[0] as string, opener[1] as string[], { stdio: 'ignore', detached: true });
  child.on('error', failed(opener[0] as string));
  child.unref();
  return undefined;
}
