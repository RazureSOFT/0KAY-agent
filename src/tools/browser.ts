import { spawn, type ChildProcess } from 'child_process';
import { execFile } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { egressOrDirect } from './helpers.js';
import { readable } from './readable.js';
import { looksLikeAppShell, missingBrowserMessage } from './browser_fallback.js';

const execFileAsync = promisify(execFile);

export interface BrowserStatus {
  available: boolean;
  running: boolean;
  headless: boolean;
  url: string;
  title: string;
  tabs: number;
  canGoBack: boolean;
  canGoForward: boolean;
  viewportWidth: number;
  viewportHeight: number;
  executable: string;
  error: string;
  updatedAt: string;
}

interface PendingCall {
  resolve: (value: any) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

type CdpEventHandler = (method: string, params: any) => void;

class CdpConnection {
  private socket: WebSocket;
  private nextId = 1;
  private pending = new Map<number, PendingCall>();
  private handler: CdpEventHandler | null;

  private constructor(socket: WebSocket, handler: CdpEventHandler | null) {
    this.socket = socket;
    this.handler = handler;
    this.socket.addEventListener('message', (event) => {
      let message: any;
      try { message = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data)); } catch { return; }
      if (message.id && this.pending.has(message.id)) {
        const call = this.pending.get(message.id)!;
        this.pending.delete(message.id);
        clearTimeout(call.timer);
        if (message.error) call.reject(new Error(message.error.message || 'CDP error'));
        else call.resolve(message.result);
      } else if (message.method && this.handler) {
        this.handler(message.method, message.params);
      }
    });
  }

  static connect(url: string, timeoutMs = 15000, handler: CdpEventHandler | null = null): Promise<CdpConnection> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url);
      const timer = setTimeout(() => { try { socket.close(); } catch { } reject(new Error('CDP connect timeout')); }, timeoutMs);
      socket.addEventListener('open', () => { clearTimeout(timer); resolve(new CdpConnection(socket, handler)); }, { once: true });
      socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('CDP connect failed')); }, { once: true });
    });
  }

  send(method: string, params: Record<string, any> = {}, timeoutMs = 30000): Promise<any> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`CDP ${method} timed out`)); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  close(): void {
    for (const call of this.pending.values()) { clearTimeout(call.timer); call.reject(new Error('CDP closed')); }
    this.pending.clear();
    try { this.socket.close(); } catch { }
  }
}

const CHROME_CANDIDATES: Record<string, string[]> = {
  win32: [
    `${process.env['ProgramFiles'] || 'C:\\Program Files'}\\Google\\Chrome\\Application\\chrome.exe`,
    `${process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'}\\Google\\Chrome\\Application\\chrome.exe`,
    `${process.env['LocalAppData'] || ''}\\Google\\Chrome\\Application\\chrome.exe`,
    `${process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'}\\Microsoft\\Edge\\Application\\msedge.exe`,
    `${process.env['ProgramFiles'] || 'C:\\Program Files'}\\Microsoft\\Edge\\Application\\msedge.exe`,
  ],
  darwin: [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  ],
  linux: [],
};

const LINUX_COMMANDS = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge'];

/**
 * The attribute a snapshot stamps on the elements it numbered.
 *
 * A model reading a page can invent a CSS selector that matches nothing, and
 * cannot see the DOM it is guessing about. A snapshot hands it short handles
 * instead — `e12` — and the handle is a real attribute on a real element, so
 * "click e12" either finds exactly the node the model was shown or fails saying
 * the page moved. That is a different failure from "the selector did not match",
 * which the model cannot tell apart from "there is no such button".
 */
const REF_ATTR = 'data-0kay-ref';

/**
 * Roles and tags a snapshot lists: what a person can act on or read as a landmark.
 *
 * `label` is deliberately absent. A label is not actionable, and its text is
 * already the accessible name of the control it belongs to — listing it puts a
 * second node with the same name directly above the real one, and the first node
 * with a name is what a reader (or a model) picks. Filling the label instead of
 * the input then looks like it worked and changed nothing.
 */
const SNAPSHOT_SELECTOR = [
  'a[href]', 'button', 'input', 'select', 'textarea', 'summary',
  '[role]', '[onclick]', '[contenteditable=""]', '[contenteditable="true"]',
  '[tabindex]:not([tabindex="-1"])', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', '[aria-live]',
].join(',');

export class BrowserController {
  private process: ChildProcess | null = null;
  private cdp: CdpConnection | null = null;
  private port = 0;
  private profileDir = '';
  private headless = true;
  private executable = '';
  private targetId = '';
  private frame: { data: string; at: number } | null = null;
  private screenshots: string[] = [];
  private status: BrowserStatus = {
    available: false, running: false, headless: true, url: '', title: '', tabs: 0, canGoBack: false, canGoForward: false, viewportWidth: 0, viewportHeight: 0, executable: '', error: '', updatedAt: new Date().toISOString(),
  };

  private async findExecutable(): Promise<string> {
    if (this.executable) return this.executable;
    const explicit = process.env.OKAY_BROWSER_PATH || process.env.CHROME_PATH || '';
    if (explicit) { this.executable = explicit; this.status.available = true; return explicit; }
    const candidates = CHROME_CANDIDATES[process.platform] || [];
    for (const candidate of candidates) {
      if (candidate && await fs.stat(candidate).then(() => true).catch(() => false)) { this.executable = candidate; this.status.available = true; return candidate; }
    }
    if (process.platform === 'linux') {
      for (const command of LINUX_COMMANDS) {
        try { const { stdout } = await execFileAsync('which', [command]); const found = String(stdout).trim(); if (found) { this.executable = found; this.status.available = true; return found; } } catch { }
      }
    }
    this.status.available = false;
    return '';
  }

  getStatus(): BrowserStatus {
    return { ...this.status, executable: this.executable, updatedAt: this.status.updatedAt };
  }

  async probe(): Promise<BrowserStatus> {
    await this.findExecutable();
    return this.getStatus();
  }

  private async connectToTarget(id: string): Promise<void> {
    this.cdp?.close();
    this.cdp = null;
    this.frame = null;
    this.targetId = id;
    await this.ensureConnection();
  }

  private async tabsResult(): Promise<any> {
    if (!this.process) return { tabs: [] };
    await this.ensureConnection().catch(() => null);
    const pages = (await this.pageList()).filter((t) => t.type === 'page');
    return { tabs: pages.map((t) => ({ id: t.id, url: t.url || '', title: t.title || '', active: t.id === this.targetId })) };
  }

  private async newTab(args: Record<string, any>): Promise<any> {
    await this.ensureConnection();
    const url = String(args.url || 'about:blank');
    const res = await fetch(`http://127.0.0.1:${this.port}/json/new?${encodeURIComponent(url)}`, { method: 'PUT', signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw new Error(`new tab failed: ${res.status}`);
    const target: any = await res.json();
    if (target?.id) await this.connectToTarget(target.id);
    return { id: target?.id || '', url: target?.url || url };
  }

  private async activateTab(args: Record<string, any>): Promise<any> {
    const id = String(args.id || '');
    if (!id) throw new Error('id is required');
    await fetch(`http://127.0.0.1:${this.port}/json/activate/${id}`, { signal: AbortSignal.timeout(5000) }).catch(() => {});
    await this.connectToTarget(id);
    return { activated: id };
  }

  private async closeTab(args: Record<string, any>): Promise<any> {
    const id = String(args.id || '');
    if (!id) throw new Error('id is required');
    await fetch(`http://127.0.0.1:${this.port}/json/close/${id}`, { signal: AbortSignal.timeout(8000) }).catch(() => {});
    if (id === this.targetId) {
      const pages = (await this.pageList()).filter((t) => t.type === 'page' && t.id !== id);
      const next = pages.find((t) => !/^(edge|chrome|devtools|about):/i.test(String(t.url || ''))) || pages[0];
      if (next) await this.connectToTarget(next.id);
      else { this.cdp?.close(); this.cdp = null; this.frame = null; this.targetId = ''; }
    }
    await this.refreshStatus().catch(() => {});
    return { closed: id };
  }

  private async frameResult(): Promise<any> {
    if (!this.process) return { image: '', mime: 'image/jpeg', at: 0 };
    await this.ensureConnection();
    let frame = this.frame;
    if (!frame) {
      try { const shot = await this.screenshot({ format: 'jpeg' }); frame = { data: shot.base64, at: Date.now() }; } catch { }
    }
    return { image: frame?.data || '', mime: 'image/jpeg', at: frame?.at || 0 };
  }

  private touch(patch: Partial<BrowserStatus>): void {
    this.status = { ...this.status, ...patch, executable: this.executable, headless: this.headless, updatedAt: new Date().toISOString() };
  }

  private async launch(): Promise<void> {
    const executable = await this.findExecutable();
    if (!executable) throw new Error(missingBrowserMessage('start'));
    this.headless = true;
    this.profileDir = await fs.mkdtemp(path.join(os.tmpdir(), '0kay-browser-'));
    const args = [
      '--headless=new',
      '--remote-debugging-port=0',
      `--user-data-dir=${this.profileDir}`,
      '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
      '--disable-extensions', '--disable-popup-blocking', '--disable-gpu',
      '--disable-sync', '--no-service-autorun', '--disable-component-update',
      '--disable-features=msEdgeSyncPromo,msSyncPromo,EdgeCollectionsPromo,msEdgeWelcomePage,SigninPromo',
      '--window-size=1280,800',
      'about:blank',
    ];
    this.process = spawn(executable, args, { stdio: 'ignore', windowsHide: true, detached: false });
    this.process.on('exit', () => this.cleanupAfterExit());
    const proc = this.process;
    await new Promise<void>((resolve, reject) => {
      const onExit = (code: number | null) => reject(new Error(`browser exited during startup (code ${code ?? 'signal'})`));
      const onError = (error: Error) => reject(new Error(`browser failed to start: ${error.message}`));
      proc.once('exit', onExit);
      proc.once('error', onError);
      this.readDevToolsPort().then(
        () => { proc.off('exit', onExit); proc.off('error', onError); resolve(); },
        (error: Error) => reject(error),
      );
    });
    await this.waitForDevTools();
    this.touch({ available: true, running: true, error: '' });
  }

  private async readDevToolsPort(timeoutMs = 20000): Promise<void> {
    const marker = path.join(this.profileDir, 'DevToolsActivePort');
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const text = await fs.readFile(marker, 'utf8');
        const port = Number(text.split(/\r?\n/, 1)[0]);
        if (Number.isInteger(port) && port > 0) { this.port = port; return; }
      } catch { }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error('browser did not write DevToolsActivePort in time');
  }

  private async waitForDevTools(timeoutMs = 20000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let lastError = '';
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`http://127.0.0.1:${this.port}/json/version`, { signal: AbortSignal.timeout(2000) });
        if (res.ok) return;
      } catch (error: any) { lastError = error?.message || String(error); }
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    throw new Error(`browser DevTools endpoint did not come up: ${lastError}`);
  }

  private async pageTarget(): Promise<{ id: string; webSocketDebuggerUrl: string; url: string; title: string } | null> {
    try {
      const res = await fetch(`http://127.0.0.1:${this.port}/json/list`, { signal: AbortSignal.timeout(3000) });
      if (!res.ok) return null;
      const targets: any[] = await res.json();
      const pages = targets.filter((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      return pages.find((t) => t.id === this.targetId)
        || pages.find((t) => !/^(edge|chrome|devtools|about):/i.test(String(t.url || '')))
        || pages[0]
        || null;
    } catch { return null; }
  }

  private async ensureConnection(): Promise<CdpConnection> {
    if (this.cdp && this.process && !this.process.killed) return this.cdp;
    if (!this.process) await this.launch();
    let target = await this.pageTarget();
    if (!target) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      target = await this.pageTarget();
    }
    if (!target) throw new Error('no browser page target available');
    this.targetId = target.id || '';
    this.cdp = await CdpConnection.connect(target.webSocketDebuggerUrl, 15000, (method, params) => this.onCdpEvent(method, params));
    await this.cdp.send('Page.enable').catch(() => {});
    await this.cdp.send('Runtime.enable').catch(() => {});
    await this.startScreencast();
    return this.cdp;
  }

  private onCdpEvent(method: string, params: any): void {
    if (method !== 'Page.screencastFrame') return;
    const data = params?.data;
    if (typeof data === 'string' && data) this.frame = { data, at: Date.now() };
    const sessionId = params?.sessionId;
    if (sessionId !== undefined) this.cdp?.send('Page.screencastFrameAck', { sessionId }, 5000).catch(() => {});
  }

  private async startScreencast(): Promise<void> {
    if (!this.cdp) return;
    try {
      await this.cdp.send('Page.startScreencast', { format: 'jpeg', quality: 55, maxWidth: 960, maxHeight: 600, everyNthFrame: 1 });
    } catch { }
  }

  latestFrame(): { data: string; at: number } | null {
    return this.frame;
  }

  private async refreshStatus(): Promise<void> {
    const targets = await this.pageList();
    const pages = targets.filter((t) => t.type === 'page');
    const active = pages.find((t) => t.id === this.targetId) || pages.find((t) => !/^(edge|chrome|devtools|about):/i.test(String(t.url || ''))) || pages[0];
    let canGoBack = false;
    let canGoForward = false;
    let viewportWidth = this.status.viewportWidth;
    let viewportHeight = this.status.viewportHeight;
    if (this.cdp) {
      try {
        const history = await this.cdp.send('Page.getNavigationHistory', {}, 4000);
        const index = Number(history?.currentIndex ?? 0);
        const total = Array.isArray(history?.entries) ? history.entries.length : 0;
        canGoBack = index > 0;
        canGoForward = total > 0 && index < total - 1;
      } catch { }
      try {
        const metrics = await this.cdp.send('Page.getLayoutMetrics', {}, 4000);
        const view = metrics?.cssVisualViewport || metrics?.visualViewport || metrics?.cssLayoutViewport || metrics?.layoutViewport;
        if (view?.clientWidth) { viewportWidth = Math.round(Number(view.clientWidth)); viewportHeight = Math.round(Number(view.clientHeight)); }
      } catch { }
    }
    this.touch({ running: !!this.process, tabs: pages.length, canGoBack, canGoForward, viewportWidth, viewportHeight, url: active?.url || this.status.url, title: active?.title || this.status.title });
  }

  private async pageList(): Promise<any[]> {
    try {
      const res = await fetch(`http://127.0.0.1:${this.port}/json/list`, { signal: AbortSignal.timeout(3000) });
      if (!res.ok) return [];
      return await res.json();
    } catch { return []; }
  }

  private cleanupAfterExit(): void {
    this.cdp?.close();
    this.cdp = null;
    this.process = null;
    this.frame = null;
    void this.clearScreenshots();
    const profile = this.profileDir;
    this.profileDir = '';
    if (profile) fs.rm(profile, { recursive: true, force: true }).catch(() => {});
    this.touch({ running: false, tabs: 0, url: '', title: '' });
  }

  private async evaluate(expression: string, timeoutMs = 30000): Promise<any> {
    const cdp = await this.ensureConnection();
    const result = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, timeoutMs);
    if (result?.exceptionDetails) throw new Error(result.exceptionDetails.text || 'page evaluation failed');
    return result?.result?.value;
  }

  private async readyState(): Promise<string> {
    return String(await this.evaluate('document.readyState').catch(() => 'complete'));
  }

  private raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(signal.reason instanceof Error ? signal.reason : new Error('browser action aborted'));
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener('abort', onAbort, { once: true });
      promise.then(
        (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
        (error: Error) => { signal.removeEventListener('abort', onAbort); reject(error); },
      );
    });
  }

  async action(command: string, args: Record<string, any>, signal?: AbortSignal): Promise<any> {
    try {
      const run = this.run(command, args);
      const result = await (signal ? this.raceAbort(run, signal) : run);
      await this.refreshStatus().catch(() => {});
      this.touch({ error: '' });
      return result;
    } catch (error: any) {
      this.touch({ error: error?.message || String(error) });
      throw error;
    }
  }

  private async run(command: string, args: Record<string, any>): Promise<any> {
    switch (command) {
      case 'status': return this.probe();
      case 'start': { if (!this.process) await this.launch(); return this.getStatus(); }
      case 'stop': case 'close': { await this.close(); return { closed: true }; }
      case 'goto': case 'open': return this.goto(String(args.url || ''), Number(args.timeout) || 30000);
      case 'screenshot': return this.screenshot(args);
      case 'frame': return this.frameResult();
      case 'mouse': return this.mouse(args);
      case 'wheel': return this.wheel(args);
      case 'tabs': return this.tabsResult();
      case 'newtab': return this.newTab(args);
      case 'activate': return this.activateTab(args);
      case 'closetab': return this.closeTab(args);
      case 'text': return this.readText(args);
      case 'html': return this.readHtml(args);
      case 'click': return this.click(args);
      case 'dblclick': return this.click({ ...args, count: 2 });
      case 'hover': return this.hover(args);
      case 'select': return this.select(args);
      case 'check': return this.check(args, true);
      case 'uncheck': return this.check(args, false);
      case 'fill': return this.fill(args);
      case 'snapshot': return this.snapshot(args);
      case 'find': return this.find(args);
      case 'dialog': return this.dialog(args);
      case 'type': return this.type(args);
      case 'press': return this.press(args);
      case 'eval': return { value: await this.evaluate(String(args.expression || '')) };
      case 'wait': return this.wait(args);
      case 'back': await this.evaluate('history.back(); true'); await this.settle(); return { url: await this.currentUrl() };
      case 'forward': await this.evaluate('history.forward(); true'); await this.settle(); return { url: await this.currentUrl() };
      case 'reload': await this.evaluate('location.reload(); true').catch(() => {}); await this.settle(); return { url: await this.currentUrl() };
      default: throw new Error(`unknown browser action: ${command}`);
    }
  }

  private async settle(ms = 800): Promise<void> { await new Promise((resolve) => setTimeout(resolve, ms)); }

  private async currentUrl(): Promise<string> {
    return String(await this.evaluate('location.href').catch(() => this.status.url));
  }

  private async goto(url: string, timeoutMs: number): Promise<any> {
    if (!/^https?:\/\//i.test(url)) throw new Error('url must be an http(s) URL');
    // No engine: read it over HTTP instead of refusing. "What does this page
    // say" is answerable without a browser for most pages, and refusing was
    // making a model give up on something it could have done.
    if (!(await this.findExecutable())) return this.fetchFallback(url, timeoutMs);
    const cdp = await this.ensureConnection();
    await cdp.send('Page.navigate', { url }, timeoutMs).catch(() => {});
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const state = await this.readyState();
      if (state === 'complete' || state === 'interactive') break;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    await this.settle(300);
    return { url: await this.currentUrl(), title: String(await this.evaluate('document.title').catch(() => '')) };
  }

  /** The last URL read over HTTP, for text/html when there is no engine. */
  private lastFetch: { url: string; finalUrl: string } | null = null;

  /**
   * Read a URL without a browser.
   *
   * Goes through egressOrDirect, not fetch, so this path is subject to the same
   * SSRF guard as every other outbound call — a fallback that bypassed the guard
   * would be a way to reach the metadata endpoint that the browser path cannot.
   */
  private async fetchFallback(url: string, timeoutMs: number): Promise<any> {
    const response = await egressOrDirect(url, {
      method: 'GET',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(Math.max(1000, timeoutMs)),
    }, timeoutMs);
    const body = await response.text().catch(() => '');
    const contentType = response.headers.get('content-type') || '';
    const extracted = readable(body, contentType);
    // Remember where we are, so a following `text`/`html` knows what to read.
    this.lastFetch = { url, finalUrl: response.url || url };
    this.touch({ url: response.url || url, title: extracted.title || '' });
    const shell = looksLikeAppShell(body, extracted.content);
    return {
      fetched: true,
      url,
      finalUrl: response.url || url,
      status: response.status,
      contentType,
      title: extracted.title || '',
      text: extracted.content,
      ...(shell
        ? { note: 'the HTML carries almost no text and looks like an app shell; this page fills itself in with JavaScript, so a browser is needed to read its real content' }
        : {}),
    };
  }

  /** Run a browser action, or refuse clearly when the action needs an engine. */
  private requireEngine(command: string): void {
    throw new Error(missingBrowserMessage(command));
  }

  /** Read the current page's text — over HTTP when there is no engine. */
  private async readText(args: Record<string, any>): Promise<any> {
    if (!(await this.findExecutable())) {
      // With a URL but no engine, this is a fetch. Without one there is nothing
      // to read, and saying so beats an obscure DevTools failure.
      const url = String(args.url || this.lastFetch?.finalUrl || '');
      if (!url) this.requireEngine('text');
      const page = await this.fetchFallback(url, Number(args.timeout) || 30000);
      return { url: page.finalUrl, text: page.text, fetched: true, ...(page.note ? { note: page.note } : {}) };
    }
    return { url: await this.currentUrl(), text: String(await this.evaluate('document.body ? document.body.innerText : ""')) };
  }

  /** Read the current page's HTML — a fetch when there is no engine. */
  private async readHtml(args: Record<string, any>): Promise<any> {
    if (!(await this.findExecutable())) {
      const url = String(args.url || this.lastFetch?.finalUrl || '');
      if (!url) this.requireEngine('html');
      const response = await egressOrDirect(url, {
        method: 'GET',
        headers: { Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8' },
        redirect: 'follow',
        signal: AbortSignal.timeout(Number(args.timeout) || 30000),
      }, Number(args.timeout) || 30000);
      const body = await response.text().catch(() => '');
      this.lastFetch = { url, finalUrl: response.url || url };
      return {
        url: response.url || url,
        html: body,
        fetched: true,
        note: 'this is the raw HTML as served; a browser would run the page\'s JavaScript before it was read',
      };
    }
    return { url: await this.currentUrl(), html: String(await this.evaluate('document.documentElement ? document.documentElement.outerHTML : ""')) };
  }

  private async screenshot(args: Record<string, any>): Promise<any> {
    const cdp = await this.ensureConnection();
    const format = args.format === 'jpeg' ? 'jpeg' : 'png';
    const result = await cdp.send('Page.captureScreenshot', { format, captureBeyondViewport: !!args.fullPage }, 40000);
    const data: string = result?.data || '';
    const filename = path.join(os.tmpdir(), `0kay-browser-${Date.now()}.${format === 'jpeg' ? 'jpg' : 'png'}`);
    await fs.writeFile(filename, Buffer.from(data, 'base64')).catch(() => {});
    this.trackScreenshot(filename);
    return { path: filename, mime: format === 'jpeg' ? 'image/jpeg' : 'image/png', base64: data, url: await this.currentUrl() };
  }

  private trackScreenshot(file: string): void {
    this.screenshots.push(file);
    while (this.screenshots.length > 20) {
      const stale = this.screenshots.shift()!;
      fs.rm(stale, { force: true }).catch(() => {});
    }
  }

  private async clearScreenshots(): Promise<void> {
    const files = this.screenshots;
    this.screenshots = [];
    await Promise.all(files.map((file) => fs.rm(file, { force: true }).catch(() => {})));
  }

  /**
   * The selector an action acts on: a ref from the last snapshot, or a CSS
   * selector.
   *
   * A ref is not expanded into a CSS string the caller has to trust — it is an
   * attribute stamped by the snapshot, so a ref that is no longer on the page
   * matches nothing and fails. That distinction is the point: "no element for
   * e12" means the page moved since the snapshot, while "no element for .submit"
   * means the selector was invented, and a caller that cannot tell those apart
   * retries the wrong thing.
   */
  private target(args: Record<string, any>): string {
    const ref = args.ref ? String(args.ref).trim() : '';
    if (ref) {
      if (!/^e\d+$/.test(ref)) throw new Error(`ref must look like e12, got ${JSON.stringify(ref)}`);
      return `[${REF_ATTR}="${ref}"]`;
    }
    return args.selector ? String(args.selector) : '';
  }

  /** Why a target was not found, in the terms the caller can act on. */
  private missingTarget(selector: string): string {
    if (selector.startsWith(`[${REF_ATTR}=`)) {
      return `${selector} is not on the page any more — the page changed since that snapshot; take a new one`;
    }
    return `selector not found: ${selector}`;
  }

  /** Centre point of an element, scrolled into view. Throws when it is not there. */
  private async boxFor(selector: string): Promise<{ x: number; y: number }> {
    const box = await this.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      el.scrollIntoView({ block: 'center' });
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    if (!box) throw new Error(this.missingTarget(selector));
    return box;
  }

  private async click(args: Record<string, any>): Promise<any> {
    const selector = this.target(args);
    let x = Number(args.x); let y = Number(args.y);
    if (selector) {
      const box = await this.boxFor(selector);
      x = box.x; y = box.y;
    }
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('click needs a selector, a ref, or x/y');
    const cdp = await this.ensureConnection();
    const button = args.button === 'right' ? 'right' : 'left';
    const count = Math.max(1, Math.min(Number(args.count) || 1, 3));
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, clickCount: count });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount: count });
    await this.settle(300);
    return { clicked: selector || `${x},${y}`, count };
  }

  private async hover(args: Record<string, any>): Promise<any> {
    const selector = this.target(args);
    if (!selector) throw new Error('hover needs a selector or a ref');
    const box = await this.boxFor(selector);
    const cdp = await this.ensureConnection();
    // A real mouse move, not a synthetic mouseover event: menus that open on
    // hover are usually driven by pointer position, and a dispatched event does
    // not move the pointer they are watching.
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y });
    await this.settle(250);
    return { hovered: selector };
  }

  private async select(args: Record<string, any>): Promise<any> {
    const selector = this.target(args);
    if (!selector) throw new Error('select needs a selector or a ref');
    const wanted = String(args.value ?? args.text ?? '');
    const result = await this.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return { ok: false, reason: 'not found' };
      if (el.tagName !== 'SELECT') return { ok: false, reason: 'not a select element' };
      const wanted = ${JSON.stringify(wanted)};
      const options = Array.prototype.slice.call(el.options);
      // Value first, then visible label: a caller reading the page sees the
      // label, and the value is often an opaque id it never saw.
      let hit = options.filter((o) => o.value === wanted)[0];
      if (!hit) hit = options.filter((o) => String(o.textContent || '').trim() === wanted)[0];
      if (!hit) return { ok: false, reason: 'no option ' + wanted, options: options.map((o) => ({ value: o.value, label: String(o.textContent || '').trim() })) };
      el.value = hit.value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true, value: el.value };
    })()`);
    if (!result?.ok) {
      const choices = Array.isArray(result?.options) ? ` (options: ${result.options.map((o: any) => o.label).join(', ')})` : '';
      throw new Error(`select failed: ${result?.reason || 'unknown'}${choices}`);
    }
    await this.settle(150);
    return result;
  }

  private async check(args: Record<string, any>, wanted: boolean): Promise<any> {
    const selector = this.target(args);
    if (!selector) throw new Error(`${wanted ? 'check' : 'uncheck'} needs a selector or a ref`);
    const result = await this.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return { ok: false, reason: 'not found' };
      if (!('checked' in el)) return { ok: false, reason: 'not a checkbox or radio' };
      if (el.checked !== ${wanted}) el.click();
      return { ok: true, checked: el.checked };
    })()`);
    if (!result?.ok) throw new Error(`check failed: ${result?.reason || 'unknown'}`);
    await this.settle(150);
    return result;
  }

  private async fill(args: Record<string, any>): Promise<any> {
    const selector = this.target(args);
    if (!selector) throw new Error('fill needs a selector or a ref');
    const text = String(args.text ?? args.value ?? '');
    const result = await this.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return { ok: false, reason: 'not found' };
      el.focus();
      if ('value' in el) el.value = ${JSON.stringify(text)};
      else el.textContent = ${JSON.stringify(text)};
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true };
    })()`);
    if (!result?.ok) throw new Error(`fill failed: ${result?.reason || 'unknown'}`);
    if (args.submit) {
      await this.press({ key: 'Enter', selector });
    }
    await this.settle(150);
    return { filled: selector, length: text.length, submitted: !!args.submit };
  }

  private async dialog(args: Record<string, any>): Promise<any> {
    const cdp = await this.ensureConnection();
    const accept = args.accept !== false;
    const promptText = typeof args.text === 'string' ? args.text : undefined;
    try {
      await cdp.send('Page.handleJavaScriptDialog', { accept, ...(promptText !== undefined ? { promptText } : {}) });
    } catch (error) {
      throw new Error(`no dialog is open, or it could not be handled: ${error instanceof Error ? error.message : String(error)}`);
    }
    await this.settle(150);
    return { dialog: accept ? 'accepted' : 'dismissed' };
  }

  private async type(args: Record<string, any>): Promise<any> {
    const text = String(args.text ?? '');
    if (!text) throw new Error('text is required');
    const selector = this.target(args);
    if (selector) {
      const focused = await this.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.focus(); return true; })()`);
      if (!focused) throw new Error(this.missingTarget(selector));
    }
    const cdp = await this.ensureConnection();
    await cdp.send('Input.insertText', { text });
    await this.settle(200);
    return { typed: text.length };
  }

  /**
   * Number the page and describe what is on it.
   *
   * Returns both a node list and a compact rendering of it. The rendering is
   * what a model actually reads: raw HTML of a real page is thousands of tokens
   * of markup around a dozen controls, and the controls are the only part it can
   * act on. Every listed node gets a ref, which is what makes the follow-up
   * `click e12` land on the node that was shown rather than on a selector the
   * model invented from a description.
   */
  private async snapshot(args: Record<string, any>): Promise<any> {
    if (!this.process) return { url: '', title: '', count: 0, nodes: [], text: 'no browser is running — start it first' };
    await this.ensureConnection();
    const limit = Math.max(1, Math.min(Number(args.limit) || 300, 2000));
    const nodes = await this.evaluate(`(() => {
      const ATTR = ${JSON.stringify(REF_ATTR)};
      // Refs are renumbered from scratch: a stale ref from an older snapshot
      // must not keep pointing at a node this snapshot did not show.
      const stale = document.querySelectorAll('[' + ATTR + ']');
      for (let i = 0; i < stale.length; i++) stale[i].removeAttribute(ATTR);
      const SEL = ${JSON.stringify(SNAPSHOT_SELECTOR)};
      const clean = (value) => String(value == null ? '' : value).split(/\\s+/).filter(Boolean).join(' ').trim();
      const nameOf = (el) => {
        const aria = el.getAttribute('aria-label');
        if (aria && aria.trim()) return clean(aria);
        const tag = el.tagName.toLowerCase();
        if (tag === 'input' || tag === 'select' || tag === 'textarea') {
          if (el.labels && el.labels.length) {
            const fromLabel = clean(el.labels[0].textContent);
            if (fromLabel) return fromLabel;
          }
          const placeholder = el.getAttribute('placeholder');
          if (placeholder && placeholder.trim()) return clean(placeholder);
          if (typeof el.value === 'string' && el.value) return clean(el.value);
          return '';
        }
        const own = clean(el.innerText || el.textContent);
        if (own) return own.slice(0, 160);
        const image = el.querySelector ? el.querySelector('img[alt]') : null;
        return image ? clean(image.getAttribute('alt')) : '';
      };
      const roleOf = (el) => {
        const explicit = el.getAttribute('role');
        if (explicit) return explicit;
        const tag = el.tagName.toLowerCase();
        if (tag === 'a') return 'link';
        if (tag === 'button') return 'button';
        if (tag === 'select') return 'combobox';
        if (tag === 'textarea') return 'textbox';
        if (tag === 'summary') return 'disclosure';
        if (tag === 'label') return 'label';
        if (tag.length === 2 && tag[0] === 'h' && '123456'.indexOf(tag[1]) >= 0) return 'heading';
        if (tag === 'input') {
          const kind = String(el.getAttribute('type') || 'text').toLowerCase();
          if (kind === 'checkbox') return 'checkbox';
          if (kind === 'radio') return 'radio';
          if (kind === 'submit' || kind === 'button' || kind === 'reset' || kind === 'image') return 'button';
          if (kind === 'search') return 'searchbox';
          if (kind === 'range') return 'slider';
          return 'textbox';
        }
        return tag;
      };
      const shown = (el) => {
        if (el.getClientRects().length === 0) return false;
        const style = getComputedStyle(el);
        return style.visibility !== 'hidden' && style.display !== 'none';
      };
      const out = [];
      let n = 0;
      const all = document.querySelectorAll(SEL);
      for (let i = 0; i < all.length && out.length < ${limit}; i++) {
        const el = all[i];
        if (!shown(el)) continue;
        const ref = 'e' + (++n);
        el.setAttribute(ATTR, ref);
        const node = { ref: ref, role: roleOf(el), name: nameOf(el), tag: el.tagName.toLowerCase() };
        if (el.tagName === 'A') node.href = el.getAttribute('href') || '';
        // Only where it means something. A checked property exists on every
        // input element, so testing for the property reported an email field as
        // unchecked — a state a text field does not have.
        if (node.role === 'checkbox' || node.role === 'radio') node.checked = !!el.checked;
        if (el.disabled) node.disabled = true;
        if (typeof el.value === 'string' && el.value) node.value = el.value.slice(0, 120);
        const kind = el.getAttribute('type');
        if (kind) node.type = kind;
        out.push(node);
      }
      return out;
    })()`);
    const list = Array.isArray(nodes) ? nodes : [];
    const lines = list.map((node: any) => this.renderNode(node));
    return {
      url: await this.currentUrl().catch(() => ''),
      title: String(await this.evaluate('document.title').catch(() => '')),
      count: list.length,
      nodes: list,
      text: lines.join('\n'),
    };
  }

  /** One snapshot node as the line a reader sees. `find` searches this same text. */
  private renderNode(node: any): string {
    const bits = [`- ${node.ref} ${node.role}`];
    if (node.name) bits.push(`"${node.name}"`);
    if (node.href) bits.push(`-> ${node.href}`);
    if (node.type) bits.push(`[type=${node.type}]`);
    if (typeof node.checked === 'boolean') bits.push(node.checked ? '[checked]' : '[unchecked]');
    if (node.disabled) bits.push('[disabled]');
    return bits.join(' ');
  }

  /**
   * Search the current page for a control by its text.
   *
   * Takes a fresh snapshot first, because the refs it returns have to be refs
   * that exist right now — a search that answered with handles from an older
   * snapshot would be handing back stale ones.
   */
  private async find(args: Record<string, any>): Promise<any> {
    const query = String(args.query ?? args.text ?? '').trim();
    const pattern = String(args.regex ?? '').trim();
    if (!query && !pattern) throw new Error('find needs a query or a regex');
    if (pattern.length > 200) throw new Error('regex is too long to evaluate safely');
    let test: (value: string) => boolean;
    if (pattern) {
      const delimited = /^\/(.*)\/([a-z]*)$/.exec(pattern);
      try {
        const re = delimited ? new RegExp(delimited[1], delimited[2]) : new RegExp(pattern);
        test = (value: string) => re.test(value);
      } catch (error) {
        throw new Error(`regex is not valid: ${error instanceof Error ? error.message : String(error)}`);
      }
    } else {
      const needle = query.toLowerCase();
      test = (value: string) => value.toLowerCase().includes(needle);
    }
    const snap = await this.snapshot({ limit: args.limit ?? 2000 });
    // Matched against the rendered line, not against role and name joined some
    // other way: what a caller searches for is what it was shown, so the query
    // it writes while reading the snapshot has to be the query that works.
    const matches = (snap.nodes || []).filter((node: any) => test(this.renderNode(node)));
    return { count: matches.length, matches, url: snap.url, title: snap.title };
  }

  private async mouse(args: Record<string, any>): Promise<any> {
    const cdp = await this.ensureConnection();
    const x = Number(args.x) || 0;
    const y = Number(args.y) || 0;
    const button = args.button === 'right' ? 'right' : args.button === 'middle' ? 'middle' : 'left';
    const kind = args.type === 'down' ? 'mousePressed' : args.type === 'up' ? 'mouseReleased' : 'mouseMoved';
    const params: Record<string, any> = { type: kind, x, y, button, clickCount: kind === 'mouseMoved' ? 0 : 1 };
    if (args.buttons !== undefined) params.buttons = Number(args.buttons) || 0;
    await cdp.send('Input.dispatchMouseEvent', params);
    return { ok: true };
  }

  private async wheel(args: Record<string, any>): Promise<any> {
    const cdp = await this.ensureConnection();
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseWheel', x: Number(args.x) || 0, y: Number(args.y) || 0,
      deltaX: Number(args.deltaX) || 0, deltaY: Number(args.deltaY) || 0,
    });
    return { ok: true };
  }

  private async press(args: Record<string, any>): Promise<any> {
    const key = String(args.key || '').trim();
    if (!key) throw new Error('key is required');
    const cdp = await this.ensureConnection();
    const parts = key.split('+').map((part) => part.trim().toLowerCase()).filter(Boolean);
    let modifiers = 0;
    let main = '';
    for (const part of parts) {
      if (part === 'ctrl' || part === 'control') modifiers |= 2;
      else if (part === 'alt') modifiers |= 1;
      else if (part === 'meta' || part === 'cmd' || part === 'win') modifiers |= 4;
      else if (part === 'shift') modifiers |= 8;
      else main = part;
    }
    if (!main) throw new Error(`no key in "${key}"`);
    const named: Record<string, number> = {
      enter: 13, return: 13, tab: 9, escape: 27, esc: 27, backspace: 8, delete: 46,
      arrowup: 38, up: 38, arrowdown: 40, down: 40, arrowleft: 37, left: 37, arrowright: 39, right: 39,
      space: 32, pageup: 33, pagedown: 34, home: 36, end: 35,
    };
    if (/^[a-z]$/.test(main)) named[main] = main.toUpperCase().charCodeAt(0);
    else if (/^[0-9]$/.test(main)) named[main] = 48 + Number(main);
    else if (/^f([1-9]|1[0-2])$/.test(main)) named[main] = 111 + Number(main.slice(1));
    const code = named[main];
    if (code === undefined) {
      if (parts.length > 1) throw new Error(`unsupported key: ${main}`);
      await cdp.send('Input.insertText', { text: key });
    } else {
      await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', modifiers, windowsVirtualKeyCode: code, key: main });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', modifiers, windowsVirtualKeyCode: code, key: main });
    }
    await this.settle(150);
    return { pressed: key };
  }

  private async wait(args: Record<string, any>): Promise<any> {
    const selector = String(args.selector || '');
    const timeoutMs = Math.max(0, Math.min(Number(args.timeout) || 10000, 120000));
    if (!selector) { await this.settle(Math.min(timeoutMs, 5000)); return { waited: true }; }
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = await this.evaluate(`!!document.querySelector(${JSON.stringify(selector)})`).catch(() => false);
      if (found) return { found: true, selector };
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    throw new Error(`timed out waiting for selector: ${selector}`);
  }

  async close(): Promise<void> {
    if (this.cdp) { try { await this.cdp.send('Page.stopScreencast', {}, 2000); } catch { } }
    this.cdp?.close();
    this.cdp = null;
    this.frame = null;
    if (this.process) {
      const proc = this.process;
      this.process = null;
      try { proc.kill(); } catch { }
      if (process.platform === 'win32' && proc.pid) execFileAsync('taskkill', ['/pid', String(proc.pid), '/T', '/F']).catch(() => {});
    }
    if (this.profileDir) { await fs.rm(this.profileDir, { recursive: true, force: true }).catch(() => {}); this.profileDir = ''; }
    await this.clearScreenshots();
    this.touch({ running: false, tabs: 0, url: '', title: '' });
  }
}

export const browserController = new BrowserController();
