import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import * as zlib from 'zlib';
import { promisify } from 'util';
import { SidecarClient } from './sidecarClient';
import type {
  ClassifiedSpan,
  Config,
  DocInfo,
  GeneratedDoc,
  PrimarySolution,
  Session,
  SolutionProjectInfo,
  SolutionSession,
  TfmResult,
  TreeNode,
} from './types';
const SCHEME = 'rge';
const VIEW_ID = 'roslynGeneratedExplorerView';
const IGNORED_SEGMENTS = new Set(['obj', 'bin', 'node_modules', '.git']);
const CACHE_VERSION = 2;

/** @type {vscode.OutputChannel} */
let output: vscode.OutputChannel;
/** @type {vscode.StatusBarItem} */
let status: vscode.StatusBarItem;
/** @type {GeneratedTreeProvider} */
let provider: GeneratedTreeProvider;
/** @type {vscode.TreeView<any>} */
let treeView: vscode.TreeView<TreeNode>;

/** projectPath -> session */
const sessions = new Map<string, Session>();
const preloadQueue: string[] = [];
const preloadQueued = new Set<string>();
const materializedProjects = new Set<string>();
let preloadActive = 0;
let preloadSeeded = false;
let discoveryTimer: NodeJS.Timeout | null = null;
let activeLoadTimer: NodeJS.Timeout | null = null;
let discoveredProjects: string[] = [];
let primarySolution: PrimarySolution | null = null;
let solutionSession: SolutionSession | null = null;
let solutionReloadTimer: NodeJS.Timeout | null = null;
let extensionPath = '';
let lastDiscoveryFingerprint = '';
const suppressedProjectEvents = new Set<string>();

const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);
let atomicSequence = 0;

async function writeFileAtomic(
  file: string,
  data: string | Buffer,
  fallbackInPlace = true
): Promise<void> {
  const directory = path.dirname(file);
  await fs.promises.mkdir(directory, { recursive: true });
  const temp = path.join(
    directory,
    `.${path.basename(file)}.${process.pid}.${atomicSequence++}.tmp`
  );
  try {
    await fs.promises.writeFile(temp, data);
    let renameError: unknown = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await fs.promises.rename(temp, file);
        renameError = null;
        break;
      } catch (error) {
        renameError = error;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    if (renameError) {
      if (!fallbackInPlace) {
        await fs.promises.rm(temp, { force: true }).catch(() => undefined);
        throw renameError;
      }
      // Some Windows readers hold the target open; fall back to an in-place write.
      await fs.promises.writeFile(file, data);
      await fs.promises.rm(temp, { force: true }).catch(() => undefined);
    }
  } catch (error) {
    await fs.promises.rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

const cache = {
  enabled: false,
  root: null,
  pending: new Map(),
  writes: new Set(),

  configure(context) {
    const base = context.storageUri || context.globalStorageUri;
    if (!base || base.scheme !== 'file') {
      return;
    }
    this.root = path.join(base.fsPath, 'roslyn-generated-explorer-cache');
    try {
      fs.mkdirSync(this.root, { recursive: true });
    } catch {
      return;
    }
    this.enabled = config().cache !== false;
    if (this.enabled) {
      this.prune(config().cacheMaxMB * 1024 * 1024);
    }
  },

  directory(projectPath) {
    const key = crypto
      .createHash('sha1')
      .update(`${normalizePath(projectPath)}|${config().configuration}`)
      .digest('hex');
    return path.join(this.root, key);
  },

  async saveMeta(projectPath, tfms) {
    if (!this.enabled) {
      return;
    }
    const dir = this.directory(projectPath);
    try {
      await fs.promises.mkdir(dir, { recursive: true });
      await fs.promises.writeFile(
        path.join(dir, 'project.json'),
        JSON.stringify({
          version: CACHE_VERSION,
          projectPath: normalizePath(projectPath),
          configuration: config().configuration,
          savedAt: Date.now(),
          tfms,
        })
      );
    } catch {
      // cache is best effort
    }
  },

  saveTfm(projectPath, tfm, analyzers, docs) {
    if (!this.enabled) {
      return;
    }
    const dir = this.directory(projectPath);
    const file = path.join(dir, `${encodeURIComponent(tfm)}.json.gz`);
    const data = {
      version: CACHE_VERSION,
      savedAt: Date.now(),
      analyzers,
      docs,
    };
    const existing = this.pending.get(file);
    if (existing) {
      clearTimeout(existing.timer);
    }
    const timer = setTimeout(() => {
      this.pending.delete(file);
      this.write(dir, file, data);
    }, 1500);
    this.pending.set(file, { timer, dir, file, data });
  },

  write(dir, file, data) {
    const job = (async () => {
      try {
        const text = typeof data === 'string' ? data : JSON.stringify(data);
        const compressed = await gzip(Buffer.from(text, 'utf8'));
        await writeFileAtomic(file, compressed);
      } catch {
        // cache is best effort
      }
    })();
    this.writes.add(job);
    job.finally(() => this.writes.delete(job));
    return job;
  },

  async loadProject(projectPath) {
    if (!this.enabled) {
      return null;
    }
    const dir = this.directory(projectPath);
    try {
      const meta = JSON.parse(
        await fs.promises.readFile(path.join(dir, 'project.json'), 'utf8')
      );
      if (!meta || meta.version !== CACHE_VERSION || !Array.isArray(meta.tfms)) {
        return null;
      }
      const results = new Map();
      const loaded = await Promise.all(
        meta.tfms.map(async (tfm) => {
          try {
            const compressed = await fs.promises.readFile(
              path.join(dir, `${encodeURIComponent(tfm)}.json.gz`)
            );
            const data = JSON.parse((await gunzip(compressed)).toString('utf8'));
            if (data && data.version === CACHE_VERSION) {
              return {
                tfm,
                value: {
                  analyzers: data.analyzers || [],
                  docs: data.docs || [],
                },
              };
            }
          } catch {
            // a single TFM may be missing
          }
          return null;
        })
      );
      for (const entry of loaded) {
        if (entry) {
          results.set(entry.tfm, entry.value);
        }
      }
      return { tfms: meta.tfms, results };
    } catch {
      return null;
    }
  },

  async flush() {
    const jobs = [];
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      jobs.push(this.write(entry.dir, entry.file, entry.data));
    }
    this.pending.clear();
    await Promise.allSettled([...this.writes, ...jobs]);
  },

  async prune(maxBytes) {
    try {
      const entries = await fs.promises.readdir(this.root, { withFileTypes: true });
      const dirs = [];
      let total = 0;
      for (const entry of entries) {
        if (!entry.isDirectory()) {
          continue;
        }
        const dir = path.join(this.root, entry.name);
        const size = await directorySize(dir);
        const stat = await fs.promises.stat(dir);
        dirs.push({ dir, size, mtime: stat.mtimeMs });
        total += size;
      }
      dirs.sort((left, right) => left.mtime - right.mtime);
      for (const item of dirs) {
        if (total <= maxBytes) {
          break;
        }
        await fs.promises.rm(item.dir, { recursive: true, force: true });
        total -= item.size;
      }
    } catch {
      // pruning is best effort
    }
  },
};

async function directorySize(dir) {
  let total = 0;
  try {
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        total += await directorySize(full);
      } else {
        try {
          total += (await fs.promises.stat(full)).size;
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // ignore
  }
  return total;
}

class GeneratedTreeProvider implements vscode.TreeDataProvider<TreeNode> {
  roots: TreeNode[] = [];
  projectNodes = new Map<string, TreeNode>();
  projectIds = new Map<string, number>();
  nextProjectId = 1;
  contents = new Map<string, string>();
  docUris = new Map<string, Set<string>>();
  docInfo = new Map<string, DocInfo>();
  classifications = new Map<string, { hash: string; spans: ClassifiedSpan[] }>();
  materialized = new Set<string>();
  icons: any = null;
  treeEmitter = new vscode.EventEmitter<TreeNode | undefined>();
  contentEmitter = new vscode.EventEmitter<vscode.Uri>();
  semanticEmitter = new vscode.EventEmitter<void>();
  onDidChangeTreeData = this.treeEmitter.event;
  onDidChange = this.contentEmitter.event;
  onDidChangeSemanticTokens = this.semanticEmitter.event;
  constructor() {
    this.roots = [];
    this.projectNodes = new Map();
    this.projectIds = new Map();
    this.nextProjectId = 1;
    this.contents = new Map();
    this.docUris = new Map();
    this.docInfo = new Map();
    this.classifications = new Map();
    this.materialized = new Set();
    this.icons = null;
    this.treeEmitter = new vscode.EventEmitter();
    this.contentEmitter = new vscode.EventEmitter();
    this.semanticEmitter = new vscode.EventEmitter();
    this.onDidChangeTreeData = this.treeEmitter.event;
    this.onDidChange = this.contentEmitter.event;
    this.onDidChangeSemanticTokens = this.semanticEmitter.event;
  }

  idForProject(projectPath) {
    projectPath = normalizePath(projectPath);
    if (!this.projectIds.has(projectPath)) {
      this.projectIds.set(projectPath, this.nextProjectId++);
    }
    return this.projectIds.get(projectPath);
  }

  projectNode(projectPath) {
    return this.projectNodes.get(normalizePath(projectPath));
  }

  labelFor(projectPath) {
    const node = this.projectNodes.get(normalizePath(projectPath));
    return node ? node.label : path.basename(projectPath);
  }

  contentKey(projectPath, tfm) {
    return `${normalizePath(projectPath)}\u0000${tfm}`;
  }

  setGroups(groups: any[]): void {
    const keep = new Set<string>();
    for (const group of groups) {
      if (group.tree) {
        collectRawProjectPaths(group.tree, keep);
      }
      for (const projectPath of group.projects || []) {
        keep.add(normalizePath(projectPath));
      }
    }

    for (const projectPath of [...this.projectNodes.keys()]) {
      if (!keep.has(projectPath)) {
        this.projectNodes.delete(projectPath);
        this.clearProjectContents(projectPath);
      }
    }

    for (const projectPath of keep) {
      if (!this.projectNodes.has(projectPath)) {
        this.projectNodes.set(projectPath, {
          kind: 'project',
          label: path.basename(projectPath, '.csproj'),
          projectPath,
          dir: path.dirname(projectPath),
          status: 'idle',
          error: null,
          tfms: [],
          singleTfm: null,
          loaded: false,
          loading: false,
          cacheChecked: false,
          cachePromise: null,
          analyzers: [],
          docs: [],
          children: [],
        });
      }
    }

    const roots = [];
    for (const group of groups) {
      const children = group.tree
        ? buildRawChildren(group.tree, this.projectNodes)
        : (group.projects || [])
            .map((projectPath) => this.projectNodes.get(normalizePath(projectPath)))
            .filter(Boolean);
      if (!children.length) {
        continue;
      }
      roots.push({
        kind: 'dir',
        label: group.label,
        root: true,
        solution: Boolean(group.solution),
        description: String(countRawProjects(group.tree) || children.length),
        tooltip: group.tooltip || group.base,
        children,
      });
    }

    this.roots = roots.length ? roots : [{ kind: 'message', label: 'No .csproj found in this workspace.' }];
    this.treeEmitter.fire(undefined);
  }

  setProjectTfms(projectPath, tfms) {
    const node = this.projectNode(projectPath);
    if (!node) {
      return;
    }
    const single = tfms.length === 1 ? tfms[0] : null;
    const previousSingle = node.singleTfm;
    if (previousSingle && previousSingle !== single) {
      this.clearTfmContents(projectPath, previousSingle);
    }
    const existing = new Map((node.tfms || []).map((item) => [item.tfm, item]));
    const next = new Set(tfms);
    for (const old of node.tfms || []) {
      if (!next.has(old.tfm)) {
        this.clearTfmContents(projectPath, old.tfm);
      }
    }

    node.singleTfm = single;
    node.status = 'opened';
    node.error = null;
    node.loading = false;

    if (single) {
      node.tfms = [];
      if (previousSingle !== single) {
        node.loaded = false;
        node.analyzers = [];
        node.docs = [];
        node.children = [];
      }
    } else {
      node.loaded = false;
      node.tfms = tfms.map((tfm) => {
        let item = existing.get(tfm);
        if (!item) {
          item = {
            kind: 'tfm',
            label: tfm,
            tfm,
            projectPath: node.projectPath,
            loaded: false,
            loading: false,
            error: null,
            analyzers: [],
            docs: [],
            children: [],
          };
        }
        return item;
      });
      node.analyzers = [];
      node.docs = [];
      node.children = node.tfms;
    }
    this.treeEmitter.fire(node);
  }

  markProjectLoading(projectPath) {
    const node = this.projectNode(projectPath);
    if (!node) {
      return;
    }
    node.status = 'opening';
    node.error = null;
    this.treeEmitter.fire(node);
  }

  markProjectError(projectPath, error) {
    const node = this.projectNode(projectPath);
    if (!node) {
      return;
    }
    if (hasCacheData(node)) {
      node.status = 'idle';
      node.error = error;
      node.loading = false;
      this.treeEmitter.fire(node);
      return;
    }
    node.status = 'error';
    node.error = error;
    node.tfms = [];
    node.singleTfm = null;
    node.loaded = false;
    node.loading = false;
    node.analyzers = [];
    node.docs = [];
    node.children = [];
    this.clearProjectContents(projectPath);
    this.treeEmitter.fire(node);
  }

  markProjectUnloaded(projectPath) {
    const node = this.projectNode(projectPath);
    if (!node) {
      return;
    }
    node.status = 'idle';
    node.error = null;
    node.tfms = [];
    node.singleTfm = null;
    node.loaded = false;
    node.loading = false;
    node.analyzers = [];
    node.docs = [];
    node.children = [];
    this.clearProjectContents(projectPath);
    this.treeEmitter.fire(node);
  }

  markProjectEvicted(projectPath) {
    const node = this.projectNode(projectPath);
    if (!node) {
      return;
    }
    node.status = 'idle';
    node.error = null;
    node.loading = false;
    this.treeEmitter.fire(node);
  }

  markTfmLoading(projectPath, tfm) {
    const node = this.projectNode(projectPath);
    if (node && node.singleTfm === tfm) {
      node.loading = true;
      node.error = null;
      this.treeEmitter.fire(node);
      return;
    }
    const item = this.findTfm(projectPath, tfm);
    if (!item) {
      return;
    }
    item.loading = true;
    item.error = null;
    this.treeEmitter.fire(item);
  }

  markTfmError(projectPath, tfm, error) {
    const node = this.projectNode(projectPath);
    const message = { kind: 'message', label: `Failed: ${error.message || error}` };
    if (node && node.singleTfm === tfm) {
      node.loading = false;
      node.loaded = false;
      node.error = error;
      node.children = [message];
      this.treeEmitter.fire(node);
      return;
    }
    const item = this.findTfm(projectPath, tfm);
    if (!item) {
      return;
    }
    item.loading = false;
    item.error = error;
    item.children = [message];
    this.treeEmitter.fire(item);
  }

  setTfmResult(projectPath, tfm, result, persist = true) {
    projectPath = normalizePath(projectPath);
    const node = this.projectNode(projectPath);
    if (!node) {
      return;
    }
    const item = node.singleTfm === tfm ? null : node.tfms.find((candidate) => candidate.tfm === tfm);
    if (!item && node.singleTfm !== tfm) {
      return;
    }

    const key = this.contentKey(projectPath, tfm);
    const oldUris = this.docUris.get(key) || new Set<string>();
    this.clearTfmContents(projectPath, tfm);

    const uriSet = new Set<string>();
    const generated = buildGeneratedChildren(
      this,
      this.idForProject(projectPath),
      projectPath,
      tfm,
      result.docs || [],
      uriSet
    );
    const analyzers = result.analyzers || [];
    const docs = result.docs || [];
    const children = [
      {
        kind: 'analyzers',
        label: 'Analyzers',
        description: String(analyzers.length),
        projectPath,
        tfm,
        children: analyzers.map((name) => ({ kind: 'analyzer', label: name })),
      },
      {
        kind: 'generated',
        label: 'Generated',
        description: String(docs.length),
        projectPath,
        tfm,
        children: generated,
      },
    ];

    if (item) {
      item.loaded = true;
      item.loading = false;
      item.error = null;
      item.analyzers = analyzers;
      item.docs = docs;
      item.children = children;
      this.treeEmitter.fire(item);
    } else {
      node.loaded = true;
      node.loading = false;
      node.error = null;
      node.analyzers = analyzers;
      node.docs = docs;
      node.children = children;
      this.treeEmitter.fire(node);
    }

    this.docUris.set(key, uriSet);
    for (const uriKey of oldUris) {
      this.contentEmitter.fire(vscode.Uri.parse(uriKey));
    }
    for (const uriKey of uriSet) {
      this.contentEmitter.fire(vscode.Uri.parse(uriKey));
    }
    this.semanticEmitter.fire(undefined);
    if (persist && config().csharpSemantics && this.materialized.has(key)) {
      const signature = generatedSignature(projectPath, tfm);
      const previous = materializedSignatures.get(key);
      const changed = previous !== undefined && previous !== signature;
      materializedSignatures.set(key, signature);
      const job = materializeTfm(projectPath, tfm);
      if (changed) {
        job.then(() => touchProject(projectPath)).catch(() => undefined);
      } else {
        job.catch(() => undefined);
      }
    }
    if (persist) {
      cache.saveTfm(projectPath, tfm, analyzers, docs);
    }
  }

  findTfm(projectPath, tfm) {
    const node = this.projectNode(projectPath);
    return node ? node.tfms.find((candidate) => candidate.tfm === tfm) : undefined;
  }

  clearTfmContents(projectPath, tfm) {
    const key = this.contentKey(projectPath, tfm);
    const uris = this.docUris.get(key);
    if (!uris) {
      return;
    }
    for (const uriKey of uris) {
      this.contents.delete(uriKey);
      this.docInfo.delete(uriKey);
      this.classifications.delete(uriKey);
    }
    this.docUris.delete(key);
  }

  clearProjectContents(projectPath) {
    const prefix = normalizePath(projectPath) + '\u0000';
    for (const key of [...this.docUris.keys()]) {
      if (!key.startsWith(prefix)) {
        continue;
      }
      const uris = this.docUris.get(key);
      for (const uriKey of uris) {
        this.contents.delete(uriKey);
        this.docInfo.delete(uriKey);
        this.classifications.delete(uriKey);
      }
      this.docUris.delete(key);
    }
  }

  docInfoFor(uri) {
    return this.docInfo.get(uri.toString());
  }

  classificationFor(uri, text) {
    const entry = this.classifications.get(uri.toString());
    if (!entry) {
      return null;
    }
    const hash = crypto.createHash('sha1').update(text).digest('hex');
    return entry.hash === hash ? entry.spans : null;
  }

  setClassification(uri, text, spans) {
    this.classifications.set(uri.toString(), {
      hash: crypto.createHash('sha1').update(text).digest('hex'),
      spans,
    });
  }

  contentFor(uri) {
    return this.contents.get(uri.toString());
  }

  getTreeItem(element) {
    if (element.kind === 'message') {
      return new vscode.TreeItem(element.label, vscode.TreeItemCollapsibleState.None);
    }
    if (element.kind === 'dir') {
      const state = element.root
        ? vscode.TreeItemCollapsibleState.Expanded
        : vscode.TreeItemCollapsibleState.Collapsed;
      const item = new vscode.TreeItem(element.label, state);
      item.iconPath =
        element.solution && this.icons
          ? this.icons.solution
          : new vscode.ThemeIcon('folder');
      item.description = element.description;
      item.tooltip = element.tooltip;
      return item;
    }
    if (element.kind === 'project') {
      const item = new vscode.TreeItem(element.label, vscode.TreeItemCollapsibleState.Collapsed);
      item.iconPath = this.icons ? this.icons.project : new vscode.ThemeIcon('project');
      item.tooltip = element.projectPath;
      item.contextValue = 'roslynGeneratedExplorer.project';
      if (element.status === 'opening' && !hasCacheData(element)) {
        item.description = 'loading…';
      } else if (element.singleTfm) {
        item.description = element.loading && !element.loaded ? 'loading…' : element.singleTfm;
      } else if (element.tfms.length) {
        item.description = `${element.tfms.length} TFMs`;
      } else if (element.error) {
        item.description = 'error';
      }
      return item;
    }
    if (element.kind === 'tfm') {
      const item = new vscode.TreeItem(element.label, vscode.TreeItemCollapsibleState.Collapsed);
      item.iconPath = this.icons ? this.icons.framework : new vscode.ThemeIcon('symbol-parameter');
      item.contextValue = 'roslynGeneratedExplorer.tfm';
      if (element.loaded) {
        item.description = `${element.docs.length} files`;
      } else if (element.loading) {
        item.description = 'loading…';
      } else if (element.error) {
        item.description = 'error';
      }
      return item;
    }
    if (element.kind === 'analyzers') {
      const item = new vscode.TreeItem(element.label, vscode.TreeItemCollapsibleState.Collapsed);
      item.iconPath = new vscode.ThemeIcon('beaker');
      item.description = element.description;
      return item;
    }
    if (element.kind === 'analyzer') {
      const item = new vscode.TreeItem(element.label, vscode.TreeItemCollapsibleState.None);
      item.iconPath = new vscode.ThemeIcon('symbol-interface');
      return item;
    }
    if (element.kind === 'generated') {
      const item = new vscode.TreeItem(element.label, vscode.TreeItemCollapsibleState.Collapsed);
      item.iconPath = new vscode.ThemeIcon('file-code');
      item.description = element.description;
      return item;
    }

    const item = new vscode.TreeItem(element.label, vscode.TreeItemCollapsibleState.None);
    item.description = element.description;
    item.tooltip = element.tooltip;
    item.iconPath = new vscode.ThemeIcon('file-code');
    item.contextValue = 'roslynGeneratedExplorer.doc';
    item.command = {
      command: 'roslynGeneratedExplorer.open',
      title: 'Open generated file',
      arguments: [element.uri],
    };
    return item;
  }

  async getChildren(element) {
    if (!element) {
      return this.roots;
    }
    if (element.kind === 'dir') {
      return element.children || [];
    }
    if (element.kind === 'project') {
      if (!hasCacheData(element)) {
        await ensureProjectCacheLoaded(element.projectPath);
      }
      if (element.status !== 'opened') {
        if (hasCacheData(element)) {
          ensureProjectOpened(element.projectPath).catch(() => {});
          return element.children;
        }
      }

      if (element.status === 'opening') {
        const session = sessions.get(normalizePath(element.projectPath));
        if (session && session.promise) {
          try {
            await session.promise;
          } catch {
            // handled below
          }
        }
      } else if (element.status !== 'opened') {
        try {
          await ensureProjectOpened(element.projectPath);
        } catch (error) {
          return [{ kind: 'message', label: `Failed: ${error.message || error}` }];
        }
      }

      if (element.status !== 'opened') {
        return element.children && element.children.length
          ? element.children
          : [{ kind: 'message', label: 'Not loaded.' }];
      }

      if (element.singleTfm) {
        if (element.loaded) {
          return element.children;
        }
        const state = sessions
          .get(normalizePath(element.projectPath))
          ?.tfmStates.get(element.singleTfm);
        if (!state || state.status !== 'loaded') {
          try {
            await ensureTfmDocs(element.projectPath, element.singleTfm);
          } catch (error) {
            return [{ kind: 'message', label: `Failed: ${error.message || error}` }];
          }
        }
        return element.children;
      }
      return element.tfms;
    }
    if (element.kind === 'tfm') {
      if (!element.loaded) {
        await ensureProjectCacheLoaded(element.projectPath);
      }
      if (element.loaded) {
        const session = sessions.get(normalizePath(element.projectPath));
        const state = session && session.tfmStates.get(element.tfm);
        if (!state || state.status !== 'loaded') {
          ensureTfmDocs(element.projectPath, element.tfm).catch(() => {});
        }
        return element.children;
      }
      try {
        await ensureTfmDocs(element.projectPath, element.tfm);
        return element.children;
      } catch (error) {
        return [{ kind: 'message', label: `Failed: ${error.message || error}` }];
      }
    }
    if (element.kind === 'analyzers' || element.kind === 'generated') {
      return element.children || [];
    }
    return [];
  }

  dispose() {
    this.treeEmitter.dispose();
    this.contentEmitter.dispose();
    this.semanticEmitter.dispose();
  }
}

function hasCacheData(node) {
  return node.singleTfm ? node.loaded : (node.tfms || []).some((item) => item.loaded);
}

async function ensureProjectCacheLoaded(projectPath) {
  const node = provider.projectNode(projectPath);
  if (!node || hasCacheData(node)) {
    return;
  }
  if (node.cachePromise) {
    await node.cachePromise;
    return;
  }
  if (node.cacheChecked) {
    return;
  }
  node.cacheChecked = true;
  node.cachePromise = (async () => {
    let cached = await cache.loadProject(projectPath);
    if (!cached) {
      cached = await loadEmittedProject(projectPath);
    }
    if (!cached) {
      return;
    }
    if (!node.singleTfm && !(node.tfms || []).length) {
      provider.setProjectTfms(projectPath, cached.tfms);
    }
    for (const [tfm, result] of cached.results) {
      provider.setTfmResult(projectPath, tfm, result, false);
    }
    if (node.status === 'idle') {
      provider.markProjectEvicted(projectPath);
    }
  })();
  try {
    await node.cachePromise;
  } finally {
    node.cachePromise = null;
  }
}

function generatedRoot(projectPath: string): string {
  return path.join(path.dirname(normalizePath(projectPath)), 'obj', 'roslyn-generated');
}

function safeSegment(value: unknown): string {
  const text = String(value ?? '')
    .replace(/[\\/]+/g, '_')
    .replace(/[\u0000-\u001f<>:"|?*]/g, '_')
    .trim();
  if (!text || text === '.' || text === '..') {
    return '_';
  }
  return /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(text) ? `_${text}` : text;
}

function generatedDiskPath(info: DocInfo): string {
  const root = generatedRoot(info.projectPath);
  const segments: string[] = [];
  if (info.generatorAssembly) {
    segments.push(safeSegment(info.generatorAssembly));
  }
  if (info.generatorType) {
    segments.push(safeSegment(info.generatorType));
  }
  const hint = String(info.hintName || info.fileName || 'generated.g.cs')
    .split(/[\\/]+/)
    .map(safeSegment);
  if (!hint.length) {
    hint.push('generated.g.cs');
  }
  segments.push(...hint);
  const file = path.join(
    root,
    safeSegment(config().configuration),
    safeSegment(info.tfm),
    ...segments
  );
  if (!isInside(root, file)) {
    const digest = crypto.createHash('sha1').update(file).digest('hex');
    return path.join(root, safeSegment(config().configuration), safeSegment(info.tfm), `${digest}.g.cs`);
  }
  return file;
}

const materializeJobs = new Map<string, Promise<void>>();
const materializedSignatures = new Map<string, string>();

function generatedSignature(projectPath: string, tfm: string): string {
  const normalized = normalizePath(projectPath);
  const items: string[] = [];
  for (const info of provider.docInfo.values()) {
    if (normalizePath(info.projectPath) !== normalized || info.tfm !== tfm) {
      continue;
    }
    items.push(
      `${info.generatorAssembly || ''}|${info.generatorType || ''}|${info.hintName || info.fileName || ''}`
    );
  }
  return items.sort().join('\u0000');
}

function generatedFilesExist(projectPath: string, tfm: string): boolean {
  const normalized = normalizePath(projectPath);
  for (const info of provider.docInfo.values()) {
    if (normalizePath(info.projectPath) !== normalized || info.tfm !== tfm) {
      continue;
    }
    if (!fs.existsSync(generatedDiskPath(info))) {
      return false;
    }
  }
  return true;
}

async function pruneGeneratedTfm(
  projectPath: string,
  tfm: string,
  expected: Set<string>
): Promise<void> {
  const root = path.join(
    generatedRoot(projectPath),
    safeSegment(config().configuration),
    safeSegment(tfm)
  );
  const walk = async (directory: string): Promise<void> => {
    let entries;
    try {
      entries = await fs.promises.readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile() && entry.name.endsWith('.cs') && !expected.has(normalizePath(full))) {
        await fs.promises.rm(full, { force: true }).catch(() => undefined);
      }
    }
  };
  await walk(root);
}

async function writeGeneratedFile(file: string, content: string): Promise<void> {
  try {
    const stat = await fs.promises.stat(file);
    if (stat.size === Buffer.byteLength(content)) {
      const existing = await fs.promises.readFile(file, 'utf8');
      if (existing === content) {
        return;
      }
    }
  } catch {
    // missing or unreadable; write it
  }
  await writeFileAtomic(file, content);
}

function materializeTfm(projectPath, tfm): Promise<void> {
  const key = `${normalizePath(projectPath)}\u0000${tfm}`;
  const previous = materializeJobs.get(key) || Promise.resolve();
  const next = previous.catch(() => undefined).then(async () => {
    await ensureGeneratedRoot(projectPath);
    const normalized = normalizePath(projectPath);
    const expected = new Set<string>();
    for (const [uriKey, info] of provider.docInfo.entries()) {
      if (normalizePath(info.projectPath) !== normalized || info.tfm !== tfm) {
        continue;
      }
      const content = provider.contents.get(uriKey);
      if (content === undefined) {
        continue;
      }
      const file = generatedDiskPath(info);
      expected.add(normalizePath(file));
      await writeGeneratedFile(file, content);
    }
    await pruneGeneratedTfm(projectPath, tfm, expected);
  });
  materializeJobs.set(key, next);
  void next.then(
    () => {
      if (materializeJobs.get(key) === next) {
        materializeJobs.delete(key);
      }
    },
    () => {
      if (materializeJobs.get(key) === next) {
        materializeJobs.delete(key);
      }
    }
  );
  return next;
}

function extensionTargetsPath(projectPath) {
  return path.join(
    path.dirname(projectPath),
    'obj',
    `${path.basename(projectPath)}.roslyn-explorer.targets`
  );
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function unescapeXml(value: string): string {
  return value
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&');
}

const checkedExtensionTargets = new Set<string>();

async function cleanupStaleExtensionTargets(projectPaths: string[]): Promise<void> {
  for (const projectPath of projectPaths) {
    const normalized = normalizePath(projectPath);
    if (checkedExtensionTargets.has(normalized)) {
      continue;
    }
    checkedExtensionTargets.add(normalized);
    let touched = false;
    const file = extensionTargetsPath(normalized);
    let xml: string | null = null;
    try {
      xml = await fs.promises.readFile(file, 'utf8');
    } catch {
      xml = null;
    }
    if (xml !== null) {
      const match = /<RoslynGeneratedExplorerRoot>([^<]*)<\/RoslynGeneratedExplorerRoot>/.exec(xml);
      const root = match ? unescapeXml(match[1]) : '';
      if (!root || normalizePath(root) !== normalizePath(generatedRoot(normalized))) {
        try {
          await fs.promises.rm(file, { force: true });
          touched = true;
        } catch {
          // best effort
        }
      }
    }
    const legacy = path.join(path.dirname(normalized), '.roslyn-generated');
    if (fs.existsSync(legacy)) {
      try {
        await fs.promises.rm(legacy, { recursive: true, force: true });
        touched = true;
      } catch {
        // best effort
      }
    }
    if (touched) {
      try {
        await touchProject(normalized);
      } catch {
        // best effort
      }
    }
  }
}

async function ensureGeneratedRoot(projectPath: string): Promise<void> {
  const root = generatedRoot(projectPath);
  await fs.promises.mkdir(root, { recursive: true });
  try {
    await fs.promises.writeFile(
      path.join(root, '.gitignore'),
      '# Roslyn Generated Explorer materialized sources\n*\n',
      { flag: 'wx' }
    );
  } catch {
    // already present
  }
}

async function ensureExplorerExclude(): Promise<void> {
  await moveSettingToUser('files', 'exclude');
  await moveSettingToUser('explorer', 'autoRevealExclude');
}

async function moveSettingToUser(section: string, key: string): Promise<void> {
  const config = vscode.workspace.getConfiguration(section);
  if (typeof config.update !== 'function' || typeof config.inspect !== 'function') {
    return;
  }
  const inspected = config.inspect<Record<string, boolean>>(key);
  if (!inspected) {
    return;
  }
  const defaults = inspected.defaultValue || {};
  const workspaceValue = inspected.workspaceValue;
  if (workspaceValue && typeof workspaceValue === 'object') {
    const cleaned: Record<string, boolean> = { ...workspaceValue };
    for (const [pattern, value] of Object.entries(cleaned)) {
      if (
        defaults[pattern] === value ||
        pattern === '**/.roslyn-generated' ||
        pattern === '**/obj/roslyn-generated'
      ) {
        delete cleaned[pattern];
      }
    }
    if (Object.keys(cleaned).length !== Object.keys(workspaceValue).length) {
      try {
        await config.update(
          key,
          Object.keys(cleaned).length ? cleaned : undefined,
          vscode.ConfigurationTarget.Workspace
        );
      } catch {
        // best effort
      }
    }
  }
  const globalValue = inspected.globalValue || {};
  if (
    globalValue['**/obj/roslyn-generated'] &&
    globalValue['**/.roslyn-generated'] === undefined
  ) {
    return;
  }
  const next: Record<string, boolean> = { ...globalValue };
  delete next['**/.roslyn-generated'];
  next['**/obj/roslyn-generated'] = true;
  try {
    await config.update(key, next, vscode.ConfigurationTarget.Global);
  } catch {
    // best effort
  }
}

async function ensureExtensionTargets(projectPath: string): Promise<boolean> {
  await ensureGeneratedRoot(projectPath);
  const file = extensionTargetsPath(projectPath);
  const root = escapeXml(generatedRoot(projectPath));
  const configuration = escapeXml(safeSegment(config().configuration));
  const xml = `<Project>
  <PropertyGroup>
    <RoslynGeneratedExplorerRoot>${root}</RoslynGeneratedExplorerRoot>
  </PropertyGroup>
  <Target Name="RoslynGeneratedExplorerDesignTimeGenerated"
          BeforeTargets="CoreCompile"
          Condition="'$(DesignTimeBuild)' == 'true' and '$(RoslynGeneratedExplorerSidecar)' != 'true'">
    <ItemGroup>
      <Compile Include="$(RoslynGeneratedExplorerRoot)/${configuration}/$(TargetFramework)/**/*.cs" />
      <Analyzer Remove="@(Analyzer)" />
    </ItemGroup>
  </Target>
</Project>
`;
  let existing: string | null = null;
  try {
    existing = await fs.promises.readFile(file, 'utf8');
  } catch {
    existing = null;
  }
  materializedProjects.add(normalizePath(projectPath));
  if (existing === xml) {
    return false;
  }
  await writeFileAtomic(file, xml);
  return true;
}

const touchJobs = new Map<string, Promise<void>>();

function touchProject(projectPath: string): Promise<void> {
  const normalized = normalizePath(projectPath);
  const previous = touchJobs.get(normalized) || Promise.resolve();
  const next = previous.catch(() => undefined).then(() => doTouchProject(normalized));
  touchJobs.set(normalized, next);
  const cleanup = () => {
    if (touchJobs.get(normalized) === next) {
      touchJobs.delete(normalized);
    }
  };
  void next.then(cleanup, cleanup);
  return next;
}

async function doTouchProject(normalized: string): Promise<void> {
  suppressedProjectEvents.add(normalized);
  setTimeout(() => suppressedProjectEvents.delete(normalized), 5000);
  try {
    const first = await fs.promises.stat(normalized);
    const original = await fs.promises.readFile(normalized);
    const second = await fs.promises.stat(normalized);
    if (
      first.mtimeMs !== second.mtimeMs ||
      first.size !== second.size ||
      original.length !== second.size
    ) {
      return;
    }
    // Replacing the file with identical bytes fires the project-system watcher
    // without changing the project content.
    await writeFileAtomic(normalized, original, true);
  } catch {
    // best effort
  }
}

async function removeExtensionTargets() {
  const projects = [...materializedProjects];
  materializedProjects.clear();
  checkedExtensionTargets.clear();
  for (const projectPath of projects) {
    try {
      await fs.promises.rm(extensionTargetsPath(projectPath), { force: true });
    } catch {
      // best effort
    }
    await touchProject(projectPath);
  }
}

async function ensureCSharpSemantics(info, uri): Promise<boolean> {
  const key = `${normalizePath(info.projectPath)}\u0000${info.tfm}`;
  if (provider.materialized.has(key)) {
    const file = generatedDiskPath(info);
    if (!fs.existsSync(file)) {
      const content = provider.contents.get(uri.toString());
      if (content !== undefined) {
        await fs.promises.mkdir(path.dirname(file), { recursive: true });
        await fs.promises.writeFile(file, content);
      }
    }
    return false;
  }
  provider.materialized.add(key);
  const hadAllFiles = generatedFilesExist(info.projectPath, info.tfm);
  await materializeTfm(info.projectPath, info.tfm);
  materializedSignatures.set(key, generatedSignature(info.projectPath, info.tfm));
  const targetsChanged = await ensureExtensionTargets(info.projectPath);
  if (targetsChanged || !hadAllFiles) {
    await touchProject(info.projectPath);
    return true;
  }
  return false;
}

let csharpApiPromise: Promise<any | null> | null = null;

async function getCSharpApi(): Promise<any | null> {
  if (!csharpApiPromise) {
    csharpApiPromise = (async () => {
      try {
        const extension = vscode.extensions.getExtension('ms-dotnettools.csharp');
        return extension ? await extension.activate() : null;
      } catch {
        return null;
      }
    })();
  }
  return csharpApiPromise;
}

async function waitForProjectMembership(filePath: string, timeoutMs = 30000): Promise<boolean> {
  const api = await getCSharpApi();
  const send = api?.experimental?.sendServerRequest;
  if (typeof send !== 'function') {
    return true;
  }
  if (typeof api.initializationFinished === 'function') {
    try {
      await api.initializationFinished();
    } catch {
      // continue; the request below will fail fast if the server is unavailable
    }
  }
  const uri = vscode.Uri.file(filePath).toString();
  const token = new vscode.CancellationTokenSource().token;
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const result = await send(
        { method: 'textDocument/_vs_getProjectContexts' },
        { _vs_textDocument: { uri } },
        token
      );
      const contexts = result?._vs_projectContexts || [];
      if (
        contexts.some(
          (context) => context && context._vs_id && !context._vs_is_miscellaneous
        )
      ) {
        return true;
      }
    } catch {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return false;
}

async function classifyViaSidecar(info) {  const projectPath = normalizePath(info.projectPath);
  const session = sessions.get(projectPath);
  try {
    if (
      session &&
      session.solution &&
      solutionSession &&
      solutionSession.client &&
      !solutionSession.client.closed
    ) {
      const result = await solutionSession.client.request('classify', {
        project: info.projectPath,
        tfm: info.tfm,
        document: info.hintName,
      });
      return result.spans || null;
    }
    if (session && session.client && !session.client.closed) {
      const result = await session.client.request('classify', {
        tfm: info.tfm,
        document: info.hintName,
      });
      return result.spans || null;
    }
  } catch (error) {
    output.appendLine(`classification failed for ${info.hintName}: ${error.message || error}`);
  }
  return null;
}

async function loadEmittedProject(projectPath) {
  const configuration = config().configuration;
  const objRoot = path.join(path.dirname(projectPath), 'obj', configuration);
  let entries;
  try {
    entries = await fs.promises.readdir(objRoot, { withFileTypes: true });
  } catch {
    return null;
  }

  const tfms = [];
  const results = new Map();
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    const tfm = entry.name;
    const generatedRoot = path.join(objRoot, tfm, 'generated');
    let isDirectory = false;
    try {
      isDirectory = (await fs.promises.stat(generatedRoot)).isDirectory();
    } catch {
      isDirectory = false;
    }
    if (!isDirectory) {
      continue;
    }
    const docs = await readEmittedDocs(generatedRoot);
    if (!docs.length) {
      continue;
    }
    tfms.push(tfm);
    results.set(tfm, { analyzers: [], docs });
  }

  if (!tfms.length) {
    return null;
  }
  return { tfms, results };
}

async function readEmittedDocs(root) {
  const docs = [];
  const walk = async (directory) => {
    let entries;
    try {
      entries = await fs.promises.readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
        continue;
      }
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.cs')) {
        continue;
      }
      const relative = path.relative(root, full);
      const segments = relative.split(/[\\/]/).filter(Boolean);
      if (segments.length < 3) {
        continue;
      }
      let content;
      try {
        content = await fs.promises.readFile(full, 'utf8');
      } catch {
        continue;
      }
      docs.push({
        generatorAssembly: segments[0],
        generatorType: segments[1],
        hintName: segments.slice(2).join('/'),
        fileName: path.basename(full),
        path: full,
        content,
      });
    }
  };
  await walk(root);
  return docs;
}

function finalizeDir(node) {
  const children = [];
  for (const child of node.childrenMap.values()) {
    if (child.childrenMap) {
      children.push({ kind: 'dir', label: child.label, children: finalizeDir(child) });
    } else {
      children.push(child);
    }
  }
  children.sort(compareNodes);
  return children;
}

function compareNodes(a, b) {  if (a.kind === 'dir' && b.kind !== 'dir') {
    return -1;
  }
  if (a.kind !== 'dir' && b.kind === 'dir') {
    return 1;
  }
  return String(a.label).localeCompare(String(b.label), undefined, {
    numeric: true,
    sensitivity: 'base',
  });
}

function collectRawProjectPaths(raw, set) {
  if (!raw) {
    return;
  }
  for (const projectPath of raw.projects || []) {
    set.add(normalizePath(projectPath));
  }
  for (const child of (raw.children || new Map()).values()) {
    collectRawProjectPaths(child, set);
  }
}

function countRawProjects(raw) {
  if (!raw) {
    return 0;
  }
  let count = (raw.projects || []).length;
  for (const child of (raw.children || new Map()).values()) {
    count += countRawProjects(child);
  }
  return count;
}

function buildRawChildren(raw, projectNodes) {
  const children = [];
  for (const [name, child] of (raw.children || new Map()).entries()) {
    const nested = buildRawChildren(child, projectNodes);
    if (nested.length) {
      children.push({ kind: 'dir', label: name, children: nested });
    }
  }
  for (const projectPath of raw.projects || []) {
    const node = projectNodes.get(normalizePath(projectPath));
    if (node) {
      children.push(node);
    }
  }
  children.sort(compareNodes);
  return children;
}

function folderSegments(name) {
  return String(name || '')
    .split('/')
    .filter(Boolean);
}

function buildRawSolutionTree(parsed) {
  const root = { children: new Map(), projects: [] };
  const ensure = (segments) => {
    let node = root;
    for (const segment of segments) {
      let child = node.children.get(segment);
      if (!child) {
        child = { children: new Map(), projects: [] };
        node.children.set(segment, child);
      }
      node = child;
    }
    return node;
  };

  for (const folder of parsed.folders) {
    ensure(folderSegments(folder));
  }
  for (const project of parsed.projects) {
    ensure(folderSegments(project.folder)).projects.push(normalizePath(project.path));
  }
  pruneRawTree(root);
  return root;
}

function pruneRawTree(node) {
  for (const [name, child] of [...node.children.entries()]) {
    pruneRawTree(child);
    if (!child.projects.length && !child.children.size) {
      node.children.delete(name);
    }
  }
}

function stripClaimed(node, claimed) {
  node.projects = node.projects.filter((projectPath) => !claimed.has(normalizePath(projectPath)));
  for (const child of node.children.values()) {
    stripClaimed(child, claimed);
  }
  pruneRawTree(node);
}

function hasRawProjects(raw) {
  return countRawProjects(raw) > 0;
}

function buildPhysicalRawTree(projects, base) {
  const root = { children: new Map(), projects: [] };
  for (const projectPath of projects) {
    const normalized = normalizePath(projectPath);
    let relative = path.relative(base, normalized);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
      relative = normalized;
    }
    const segments = relative.split(/[\\/]/).filter(Boolean);
    let node = root;
    for (let i = 0; i < segments.length - 1; i++) {
      const segment = segments[i];
      let child = node.children.get(segment);
      if (!child) {
        child = { children: new Map(), projects: [] };
        node.children.set(segment, child);
      }
      node = child;
    }
    node.projects.push(normalized);
  }
  return root;
}

function parseSolutionFile(solutionPath) {
  let text;
  try {
    text = fs.readFileSync(solutionPath, 'utf8');
  } catch {
    return { projects: [], folders: [] };
  }
  const base = path.dirname(solutionPath);
  const parsed = solutionPath.toLowerCase().endsWith('.slnx')
    ? parseSlnx(text, base)
    : parseSln(text, base);
  const projects = parsed.projects
    .map((project) => ({ ...project, path: normalizePath(project.path) }))
    .filter(
      (project) =>
        project.path.toLowerCase().endsWith('.csproj') && fs.existsSync(project.path)
    );
  return { projects, folders: parsed.folders };
}

function parseSlnx(text, base) {
  const projects = [];
  const folders = new Set<string>();
  const stack = [];
  const tagPattern = /<(\/?)(Folder|Project)\b([^>]*?)(\/?)>/gi;
  let match;
  while ((match = tagPattern.exec(text))) {
    const closing = match[1] === '/';
    const tag = match[2].toLowerCase();
    const attrs = match[3] || '';
    const selfClosing = match[4] === '/';

    if (closing) {
      if (tag === 'folder') {
        stack.pop();
      }
      continue;
    }

    if (tag === 'folder') {
      let name = attrValue(attrs, 'Name');
      if (name && !name.startsWith('/')) {
        const parent = stack[stack.length - 1] || '';
        name = parent.replace(/\/+$/, '') + '/' + name;
      }
      if (name && !name.startsWith('/')) {
        name = '/' + name;
      }
      if (name) {
        folders.add(name);
      }
      if (!selfClosing) {
        stack.push(name);
      }
    } else {
      const projectPath = attrValue(attrs, 'Path');
      if (projectPath) {
        projects.push({
          path: path.resolve(base, projectPath),
          folder: stack[stack.length - 1] || '',
        });
      }
    }
  }
  return { projects, folders: [...folders] };
}

function parseSln(text, base) {
  const folderType = '2150E333-8FDC-42A3-9474-1A3956D46DE8';
  const entries = new Map<string, any>();
  const projectPattern =
    /Project\("\{([^}]+)\}"\)\s*=\s*"([^"]+)",\s*"([^"]+)",\s*"\{([^}]+)\}"/g;
  let match;
  while ((match = projectPattern.exec(text))) {
    entries.set(match[4].toLowerCase(), {
      type: match[1].toUpperCase(),
      name: match[2],
      path: match[3],
      guid: match[4].toLowerCase(),
    });
  }

  const nested = new Map<string, string>();
  const nestedSection = /GlobalSection\(NestedProjects\)\s*=\s*preSolution([\s\S]*?)EndGlobalSection/i.exec(
    text
  );
  if (nestedSection) {
    const pairPattern = /\{([^}]+)\}\s*=\s*\{([^}]+)\}/g;
    while ((match = pairPattern.exec(nestedSection[1]))) {
      nested.set(match[1].toLowerCase(), match[2].toLowerCase());
    }
  }

  const folderPath = (guid, seen = new Set()) => {
    const parent = nested.get(guid);
    if (!parent || seen.has(parent)) {
      return [];
    }
    seen.add(parent);
    const entry = entries.get(parent);
    return entry ? [...folderPath(parent, seen), entry.name] : [];
  };

  const projects = [];
  const folders = new Set<string>();
  for (const entry of entries.values()) {
    if (entry.type === folderType) {
      folders.add('/' + [...folderPath(entry.guid), entry.name].join('/') + '/');
    } else if (entry.path.toLowerCase().endsWith('.csproj')) {
      projects.push({
        path: path.resolve(base, entry.path),
        folder: '/' + folderPath(entry.guid).join('/') + '/',
      });
    }
  }
  return { projects, folders: [...folders] };
}

function attrValue(attrs, name) {
  const pattern = new RegExp('\\b' + name + '\\s*=\\s*"([^"]*)"', 'i');
  const match = pattern.exec(attrs);
  return match ? match[1] : '';
}

function buildShortTypes(docs) {
  const byAssembly = new Map();
  for (const doc of docs) {
    if (!doc.generatorAssembly || !doc.generatorType) {
      continue;
    }
    if (!byAssembly.has(doc.generatorAssembly)) {
      byAssembly.set(doc.generatorAssembly, new Set());
    }
    byAssembly.get(doc.generatorAssembly).add(doc.generatorType);
  }

  const short = new Map();
  for (const [assembly, types] of byAssembly) {
    const lists = [...types].map((type) => type.split('.'));
    let prefix = 0;
    while (
      lists.every(
        (parts) => parts.length > prefix + 1 && parts[prefix] === lists[0][prefix]
      )
    ) {
      prefix++;
    }
    for (const type of types) {
      const parts = type.split('.');
      const value = parts.slice(prefix).join('.') || parts[parts.length - 1];
      short.set(assembly + '\u0000' + type, value);
    }
  }
  return short;
}

function buildGeneratedChildren(treeProvider, projectId, projectPath, tfm, docs, uriSet) {
  const shortTypes = buildShortTypes(docs);
  const root = { childrenMap: new Map() };

  for (const doc of docs) {
    const segments = [];
    if (doc.generatorAssembly) {
      segments.push(doc.generatorAssembly);
    }
    if (doc.generatorType) {
      const key = doc.generatorAssembly + '\u0000' + doc.generatorType;
      segments.push(shortTypes.get(key) || doc.generatorType);
    }
    const hint = String(doc.hintName || doc.fileName || 'generated.g.cs');
    const hintSegments = hint.split(/[\\/]+/).filter(Boolean);
    if (!hintSegments.length) {
      hintSegments.push('generated.g.cs');
    }
    segments.push(...hintSegments);

    let node = root;
    for (let i = 0; i < segments.length - 1; i++) {
      const segment = segments[i];
      let child = node.childrenMap.get(segment);
      if (!child) {
        child = { kind: 'dir', label: segment, childrenMap: new Map() };
        node.childrenMap.set(segment, child);
      }
      node = child;
    }

    const label = segments[segments.length - 1];
    const uriPath = [String(projectId), tfm, ...segments]
      .map((segment) => encodeURIComponent(segment))
      .join('/');
    const uri = vscode.Uri.parse(`${SCHEME}:/${uriPath}`);
    const uriKey = uri.toString();
    treeProvider.contents.set(uriKey, doc.content);
    treeProvider.docInfo.set(uriKey, {
      projectPath,
      tfm,
      generatorAssembly: doc.generatorAssembly,
      generatorType: doc.generatorType,
      hintName: doc.hintName,
      path: doc.path,
      fileName: doc.fileName,
    });
    uriSet.add(uriKey);
    node.childrenMap.set(label + '\u0000' + doc.hintName, {
      kind: 'doc',
      label,
      description: `${(doc.content.length / 1024).toFixed(1)} KB`,
      tooltip: doc.path || doc.hintName,
      uri,
    });
  }

  return finalizeDir(root);
}

export function activate(context: vscode.ExtensionContext): void {
  output = vscode.window.createOutputChannel('Roslyn Generated Explorer');
  output.appendLine(
    'activated; workspace folders: ' +
      ((vscode.workspace.workspaceFolders || []).map((folder) => folder.uri.fsPath).join(', ') ||
        '(none)')
  );
  status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  status.command = 'roslynGeneratedExplorer.show';
  cache.configure(context);
  extensionPath = context.extensionPath;
  provider = new GeneratedTreeProvider();
  lastDiscoveryFingerprint = '';
  void ensureExplorerExclude();
  if (context.extensionPath) {
    const icon = (name) => vscode.Uri.file(path.join(context.extensionPath, 'media', name));
    provider.icons = {
      project: {
        light: icon('csharp-project.svg'),
        dark: icon('csharp-project.dark.svg'),
      },
      solution: {
        light: icon('solution.svg'),
        dark: icon('solution.dark.svg'),
      },
      framework: {
        light: icon('framework.svg'),
        dark: icon('framework.dark.svg'),
      },
    };
  }

  treeView = vscode.window.createTreeView(VIEW_ID, {
    treeDataProvider: provider,
    showCollapseAll: true,
  });

  const contentRegistration = vscode.workspace.registerTextDocumentContentProvider(SCHEME, {
    onDidChange: provider.onDidChange,
    provideTextDocumentContent: (uri) => provider.contentFor(uri) || '',
  });

  const semanticTypes = [
    'namespace',
    'type',
    'class',
    'interface',
    'struct',
    'enum',
    'typeParameter',
    'parameter',
    'variable',
    'property',
    'enumMember',
    'event',
    'function',
    'method',
    'macro',
    'keyword',
    'modifier',
    'comment',
    'string',
    'number',
    'regexp',
    'operator',
  ];
  const semanticLegend = new vscode.SemanticTokensLegend(semanticTypes, []);
  
  const classificationToToken = {
    keyword: 'keyword',
    'class name': 'class',
    'interface name': 'interface',
    'struct name': 'struct',
    'enum name': 'enum',
    'delegate name': 'type',
    'type parameter name': 'typeParameter',
    'namespace name': 'namespace',
    'method name': 'method',
    'property name': 'property',
    'event name': 'event',
    'field name': 'property',
    'constant name': 'enumMember',
    'local name': 'variable',
    'parameter name': 'parameter',
    comment: 'comment',
    'xml doc comment': 'comment',
    string: 'string',
    'string - escape character': 'string',
    number: 'number',
    operator: 'operator',
    'preprocessor keyword': 'macro',
  };
  const encodeSemanticTokens = (document, spans) => {
    const builder = new vscode.SemanticTokensBuilder(semanticLegend);
    let previousEnd = -1;
    for (const span of spans) {
      if (!span || span.length <= 0 || span.start < previousEnd) {
        continue;
      }
      const tokenType = classificationToToken[span.type];
      
      if (tokenType === undefined) {
        continue;
      }
      previousEnd = span.start + span.length;
      const start = document.positionAt(span.start);
      const end = document.positionAt(span.start + span.length);
      builder.push(new vscode.Range(start, end), tokenType, []);
    }
    return builder.build();
  };
  const semanticRegistration = vscode.languages.registerDocumentSemanticTokensProvider(
    { language: 'roslyn-generated-csharp', scheme: SCHEME },
    {
      onDidChangeSemanticTokens: provider.onDidChangeSemanticTokens,
      provideDocumentSemanticTokens: async (document) => {
        const info = provider.docInfoFor(document.uri);
        if (!info) {
          return null;
        }
        const cached = provider.classificationFor(document.uri, document.getText());
        if (cached) {
          return encodeSemanticTokens(document, cached);
        }
        try {
          await ensureTfmDocs(info.projectPath, info.tfm);
        } catch (error) {
          output.appendLine(`classification setup failed: ${error.message || error}`);
          return null;
        }
        const current = provider.contentFor(document.uri);
        if (current === undefined || current !== document.getText()) {
          return null;
        }
        const spans = await classifyViaSidecar(info);
        if (!spans) {
          return null;
        }
        provider.setClassification(document.uri, document.getText(), spans);
        return encodeSemanticTokens(document, spans);
      },
    },
    semanticLegend
  );

  context.subscriptions.push(
    output,
    status,
    treeView,
    provider,
    contentRegistration,
    semanticRegistration,
    vscode.commands.registerCommand('roslynGeneratedExplorer.show', show),
    vscode.commands.registerCommand('roslynGeneratedExplorer.showForFile', (uri) => show(uri)),
    vscode.commands.registerCommand('roslynGeneratedExplorer.refresh', refresh),
    vscode.commands.registerCommand('roslynGeneratedExplorer.unload', unload),
    vscode.commands.registerCommand('roslynGeneratedExplorer.open', async (uri) => {
      const info = provider.docInfoFor(uri);
      if (info && config().csharpSemantics) {
        try {
          await ensureExplorerExclude();
          const reloading = await ensureCSharpSemantics(info, uri);
          const filePath = generatedDiskPath(info);
          if (reloading) {
            vscode.window.setStatusBarMessage(
              'Roslyn Generated Explorer: waiting for the C# project to include the generated file…',
              35000
            );
            const ready = await waitForProjectMembership(filePath);
            if (!ready) {
              output.appendLine(
                `project membership was not confirmed for ${info.hintName}; opening anyway`
              );
            }
          }
          const fileUri = vscode.Uri.file(filePath);
          const document = await vscode.workspace.openTextDocument(fileUri);
          await ensureExplorerExclude();
          await vscode.window.showTextDocument(document, { preview: true });
          vscode.window.setStatusBarMessage(
            'Roslyn Generated Explorer: generated sources added to the C# design-time project',
            6000
          );
          return;
        } catch (error) {
          output.appendLine(`C# semantics setup failed: ${error.stack || error}`);
        }
      }
      const document = await vscode.workspace.openTextDocument(uri);
      await vscode.languages.setTextDocumentLanguage(document, 'roslyn-generated-csharp');
      await vscode.window.showTextDocument(document, { preview: true });
    }),
    vscode.workspace.onDidChangeTextDocument((event) => queueDocument(event.document)),
    vscode.workspace.onDidSaveTextDocument((document) => queueDocument(document)),
    vscode.window.onDidChangeActiveTextEditor(() => scheduleActiveLoad()),
    vscode.workspace.onDidChangeConfiguration((event) => onConfigurationChanged(event))
  );

  const projectDiscoveryWatcher = vscode.workspace.createFileSystemWatcher(
    '**/*.{csproj,sln,slnx}'
  );
  projectDiscoveryWatcher.onDidCreate((uri) => {
    scheduleDiscovery();
    if (/\.slnx?$/i.test(uri.fsPath)) {
      scheduleSolutionReload();
    }
  });
  projectDiscoveryWatcher.onDidDelete(scheduleDiscovery);
  projectDiscoveryWatcher.onDidChange((uri) => {
    if (suppressedProjectEvents.has(normalizePath(uri.fsPath))) {
      return;
    }
    scheduleDiscovery();
    if (/\.slnx?$/i.test(uri.fsPath)) {
      scheduleSolutionReload();
    }
  });
  context.subscriptions.push(projectDiscoveryWatcher);

  const expandRegistration = treeView.onDidExpandElement((event) => {
    const paths = collectProjectPaths(event.element);
    if (paths.length) {
      enqueuePreload(paths, true);
    }
  });
  context.subscriptions.push(expandRegistration);

  const visibilityRegistration = treeView.onDidChangeVisibility((event) => {
    if (event.visible) {
      maybeSeedPreload();
      maybeStartSolution();
    }
  });
  context.subscriptions.push(visibilityRegistration);

  discoverProjects().then((projects) => {
    if (projects.length) {
      cleanupStaleExtensionTargets(projects).catch(() => undefined);
    }
    maybeSeedPreload();
    maybeStartSolution();
    if (projects.length && config().autoLoadActiveProject) {
      scheduleActiveLoad(0);
    }
  });
}

async function discoverProjects() {
  try {
    const settings = config();
    const folders = (vscode.workspace.workspaceFolders || []).map((folder) =>
      normalizePath(folder.uri.fsPath)
    );
    if (!folders.length) {
      const active = projectFromActiveEditor();
      if (active) {
        folders.push(path.dirname(active));
      }
    }

    const allProjects = new Set<string>();
    const solutionFiles = new Set<string>();
    for (const folder of folders) {
      const found = await scanRoot(folder, settings.maxDepth);
      for (const projectPath of found.projects) {
        allProjects.add(normalizePath(projectPath));
      }
      for (const solutionPath of found.solutions) {
        solutionFiles.add(normalizePath(solutionPath));
      }
    }

    const solutions = [...solutionFiles].sort().map((solutionPath) => {
      const parsed = parseSolutionFile(solutionPath);
      for (const project of parsed.projects) {
        allProjects.add(project.path);
      }
      return {
        path: solutionPath,
        name: path.basename(solutionPath),
        dir: path.dirname(solutionPath),
        parsed,
      };
    });

    const groups = [];
    if (solutions.length) {
      const primary = [...solutions].sort(
        (left, right) => right.parsed.projects.length - left.parsed.projects.length
      )[0];
      const primaryProjects = primary.parsed.projects.map((project) =>
        normalizePath(project.path)
      );
      primarySolution = {
        path: normalizePath(primary.path),
        projects: primaryProjects,
        projectSet: new Set(primaryProjects),
      };
      const claimed = new Set<string>();

      const primaryTree = buildRawSolutionTree(primary.parsed);
      collectRawProjectPaths(primaryTree, claimed);
      for (const [name, child] of primaryTree.children.entries()) {
        if (hasRawProjects(child)) {
          groups.push({
            label: name,
            tooltip: primary.path,
            solution: false,
            tree: child,
          });
        }
      }
      if (primaryTree.projects.length) {
        groups.push({
          label: path.basename(primary.name, path.extname(primary.name)),
          tooltip: primary.path,
          solution: false,
          tree: { children: new Map(), projects: primaryTree.projects },
        });
      }

      for (const solution of solutions) {
        if (solution === primary) {
          continue;
        }
        if (!settings.otherSolutions) {
          continue;
        }
        const tree = buildRawSolutionTree(solution.parsed);
        stripClaimed(tree, claimed);
        if (!hasRawProjects(tree)) {
          continue;
        }
        collectRawProjectPaths(tree, claimed);
        groups.push({
          label: path.basename(solution.name, path.extname(solution.name)),
          tooltip: solution.path,
          solution: true,
          tree,
        });
      }

      const others = [...allProjects].filter((projectPath) => !claimed.has(projectPath));
      if (others.length && settings.showUnlistedProjects) {
        const base = folders[0] || path.dirname(others[0]);
        groups.push({
          label: 'Other projects',
          tooltip: base,
          solution: false,
          tree: buildPhysicalRawTree(others, base),
        });
      }
    } else {
      primarySolution = null;
      for (const folder of folders) {
        const projects = [...allProjects].filter((projectPath) => isInside(folder, projectPath));
        if (projects.length) {
          groups.push({
            label: path.basename(folder),
            tooltip: folder,
            solution: false,
            tree: buildPhysicalRawTree(projects, folder),
          });
        }
      }
      const outside = [...allProjects].filter(
        (projectPath) => !folders.some((folder) => isInside(folder, projectPath))
      );
      if (outside.length) {
        groups.push({
          label: 'Projects',
          tooltip: path.dirname(outside[0]),
          solution: false,
          tree: buildPhysicalRawTree(outside, path.dirname(outside[0])),
        });
      }
    }

    const solutionKey = primarySolution
      ? primarySolution.path + '\u0000' + primarySolution.projects.join('|')
      : '';
    if (solutionSession && solutionSession.key !== solutionKey) {
      resetSolutionSession();
    }

    discoveredProjects = [...allProjects].sort();
    const fingerprint = discoveryFingerprint(discoveredProjects, solutions, groups);
    if (fingerprint === lastDiscoveryFingerprint) {
      return discoveredProjects;
    }
    lastDiscoveryFingerprint = fingerprint;
    provider.setGroups(groups);
    const visible = groups.reduce(
      (sum, group) =>
        sum + (group.tree ? countRawProjects(group.tree) : (group.projects || []).length),
      0
    );
    for (const projectPath of [...sessions.keys()]) {
      if (!allProjects.has(projectPath)) {
        unloadSession(projectPath);
      }
    }

    output.appendLine(
      `discovered ${discoveredProjects.length} project(s), visible ${visible}, ` +
        `${solutions.length} solution(s), ${groups.length} group(s)`
    );
    status.text = `$(symbol-class) Roslyn Generated Explorer: ${visible} projects`;
    status.tooltip = `${discoveredProjects.length} discovered, ${solutions.length} solution(s)`;
    status.show();
    return discoveredProjects;
  } catch (error) {
    output.appendLine(`discovery failed: ${error.stack || error}`);
    return [];
  }
}

function discoveryFingerprint(projects: string[], solutions: any[], groups: any[]): string {
  const treeFingerprint = (node: any, name: string): any => {
    if (!node || !node.children) {
      return null;
    }
    return {
      name,
      projects: node.projects || [],
      children: [...node.children.entries()].map(([childName, child]: [string, any]) =>
        treeFingerprint(child, childName)
      ),
    };
  };

  return JSON.stringify({
    projects,
    solutions: solutions.map((solution) => ({
      path: solution.path,
      projects: solution.parsed.projects.map((project: any) => project.path),
    })),
    groups: groups.map((group) => ({
      label: group.label,
      solution: group.solution,
      tooltip: group.tooltip,
      projects: group.projects || [],
      tree: group.tree ? treeFingerprint(group.tree, group.label) : null,
    })),
  });
}

async function scanRoot(root, maxDepth) {
  const projects = [];
  const solutions = [];
  const walk = async (directory, depth) => {
    if (depth > maxDepth) {
      return;
    }
    let entries;
    try {
      entries = await fs.promises.readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        continue;
      }
      if (entry.isDirectory()) {
        if (IGNORED_SEGMENTS.has(entry.name) || entry.name.startsWith('.')) {
          continue;
        }
        await walk(path.join(directory, entry.name), depth + 1);
      } else if (entry.isFile()) {
        const name = entry.name.toLowerCase();
        if (name.endsWith('.csproj')) {
          projects.push(path.join(directory, entry.name));
        } else if (name.endsWith('.sln') || name.endsWith('.slnx')) {
          solutions.push(path.join(directory, entry.name));
        }
      }
    }
  };
  await walk(root, 0);
  return { projects, solutions };
}

function scheduleDiscovery() {
  if (discoveryTimer) {
    clearTimeout(discoveryTimer);
  }
  discoveryTimer = setTimeout(() => {
    discoveryTimer = null;
    discoverProjects();
  }, 500);
}

function scheduleActiveLoad(delay = 500) {
  if (activeLoadTimer) {
    clearTimeout(activeLoadTimer);
  }
  activeLoadTimer = setTimeout(() => {
    activeLoadTimer = null;
    if (!config().autoLoadActiveProject) {
      return;
    }
    const projectPath = projectFromActiveEditor();
    if (projectPath && provider.projectNode(projectPath)) {
      ensureProjectOpened(projectPath).catch(() => {});
    }
  }, delay ?? 500);
}

function projectFromActiveEditor() {
  const editor = vscode.window.activeTextEditor;
  if (!editor || editor.document.uri.scheme !== 'file') {
    return null;
  }
  return findProjectFor(editor.document.uri.fsPath);
}

function sessionFor(projectPath: string): Session {
  projectPath = normalizePath(projectPath);
  let session = sessions.get(projectPath);
  if (!session) {
    session = {
      projectPath,
      dir: path.dirname(projectPath),
      client: null,
      solution: false,
      solutionFallback: false,
      status: 'idle',
      promise: null,
      tfms: [],
      tfmStates: new Map(),
      watchers: null,
      additionalFiles: new Set(),
      additionalWatchers: new Map(),
      timer: null,
      queuedFiles: new Map(),
      queuedReload: false,
      refreshTfms: new Set(),
      inFlight: false,
      dirty: false,
      lastUsed: 0,
      configuration: '',
      sidecarPath: '',
      dotnetPath: '',
      maxBufferMB: 0,
      timeoutMs: 0,
    };
    sessions.set(projectPath, session);
  }
  return session;
}

function resolveSidecarPath(configuredPath: string): string {
  const dllName = 'RoslynGeneratedExplorer.Sidecar.dll';
  const candidates: string[] = [];
  if (configuredPath) {
    candidates.push(configuredPath);
  }
  if (extensionPath) {
    candidates.push(path.join(extensionPath, 'sidecar-dist', dllName));
    candidates.push(
      path.join(
        extensionPath,
        'sidecar',
        'RoslynGeneratedExplorer.Sidecar',
        'bin',
        'Debug',
        'net10.0',
        dllName
      )
    );
    candidates.push(
      path.join(
        extensionPath,
        'sidecar',
        'RoslynGeneratedExplorer.Sidecar',
        'bin',
        'Release',
        'net10.0',
        dllName
      )
    );
  }
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return configuredPath || candidates[0] || dllName;
}

async function ensureClient(session, settings) {
  const sidecarPath = resolveSidecarPath(settings.sidecarPath);
  const current =
    session.client &&
    !session.client.closed &&
    session.sidecarPath === sidecarPath &&
    session.dotnetPath === settings.dotnetPath &&
    session.configuration === settings.configuration &&
    session.maxBufferMB === settings.maxBufferMB &&
    session.timeoutMs === settings.timeoutMs;

  if (current) {
    return session.client;
  }

  if (session.client) {
    session.client.stop();
  }
  session.client = new SidecarClient({
    sidecarPath,
    dotnetPath: settings.dotnetPath,
    cwd: session.dir,
    maxBytes: settings.maxBufferMB * 1024 * 1024,
    timeoutMs: settings.timeoutMs,
    onStderr: (text) => output.append(text),
  });
  await session.client.start();
  session.sidecarPath = sidecarPath;
  session.dotnetPath = settings.dotnetPath;
  session.configuration = settings.configuration;
  session.maxBufferMB = settings.maxBufferMB;
  session.timeoutMs = settings.timeoutMs;
  return session.client;
}

function ensureProjectOpened(projectPath: string, options: any = {}) {
  projectPath = normalizePath(projectPath);
  const session = sessionFor(projectPath);
  session.lastUsed = Date.now();
  if (session.promise) {
    return session.promise;
  }
  if (session.status === 'opened' && !options.force) {
    return Promise.resolve(session);
  }

  if (!options.forceSolutionFallback && isSolutionProject(projectPath)) {
    session.solution = true;
    session.status = 'opening';
    provider.markProjectLoading(projectPath);

    session.promise = (async () => {
      await ensureSolutionOpened();
      const info = solutionSession.projects.get(projectPath);
      if (!info) {
        throw new Error(
          `project '${path.basename(projectPath)}' is not part of the solution workspace`
        );
      }
      session.tfms = info.tfms || [];
      session.status = 'opened';
      provider.setProjectTfms(projectPath, session.tfms);
      cache.saveMeta(projectPath, session.tfms);
      output.appendLine(
        `[${new Date().toLocaleTimeString()}] solution project ` +
          `${provider.labelFor(projectPath)} tfms=${session.tfms.join(',')}`
      );
      if (session.tfms.length) {
        ensureTfmDocs(projectPath, session.tfms[0]).catch((error) =>
          output.appendLine(
            `[${projectPath}] preview load failed: ${error.message || error}`
          )
        );
      }
      evictSessions(projectPath);
      return session;
    })()
      .catch((error) => {
        if (
          error &&
          typeof error.message === 'string' &&
          error.message.includes('not part of the solution workspace')
        ) {
          session.solution = false;
          session.solutionFallback = true;
          session.status = 'idle';
          session.promise = null;
          return ensureProjectOpened(projectPath, {
            ...options,
            forceSolutionFallback: true,
          });
        }
        if (solutionSession && solutionSession.failed) {
          session.solution = false;
          session.status = 'idle';
          session.promise = null;
          output.appendLine(
            `solution mode failed; falling back to per-project daemon for ${projectPath}`
          );
          return ensureProjectOpened(projectPath, {
            ...options,
            forceSolutionFallback: true,
          });
        }
        session.status = 'error';
        provider.markProjectError(projectPath, error);
        output.appendLine(`[${projectPath}] ${error.stack || error}`);
        throw error;
      })
      .finally(() => {
        session.promise = null;
      });

    return session.promise;
  }

  session.solution = false;
  const settings = config();
  session.status = 'opening';
  provider.markProjectLoading(projectPath);

  session.promise = (async () => {
    await ensureClient(session, settings);
    const result = await session.client.request('open', {
      project: projectPath,
      configuration: settings.configuration,
    });
    session.tfms = result.tfms || [];
    session.status = 'opened';
    provider.setProjectTfms(projectPath, session.tfms);
    cache.saveMeta(projectPath, session.tfms);
    output.appendLine(
      `[${new Date().toLocaleTimeString()}] opened ${provider.labelFor(projectPath)} ` +
        `tfms=${session.tfms.join(',')} ${result.elapsedMs || 0}ms`
    );
    if (session.tfms.length) {
      ensureTfmDocs(projectPath, session.tfms[0]).catch((error) =>
        output.appendLine(`[${projectPath}] preview load failed: ${error.message || error}`)
      );
    }
    evictSessions(projectPath);
    return session;
  })()
    .catch((error) => {
      session.status = 'error';
      provider.markProjectError(projectPath, error);
      output.appendLine(`[${projectPath}] ${error.stack || error}`);
      throw error;
    })
    .finally(() => {
      session.promise = null;
    });

  return session.promise;
}

function ensureTfmDocs(projectPath, tfm) {
  projectPath = normalizePath(projectPath);
  const session = sessionFor(projectPath);
  let state = session.tfmStates.get(tfm);
  if (state && state.status === 'loaded') {
    return Promise.resolve(state);
  }
  if (state && state.promise) {
    return state.promise;
  }

  state = {
    status: 'loading',
    promise: null,
    analyzers: [],
    docs: [],
    additionalFiles: [],
    error: null,
  };
  session.tfmStates.set(tfm, state);

  state.promise = (async () => {
    await ensureProjectOpened(projectPath);
    provider.markTfmLoading(projectPath, tfm);
    const client = session.solution ? solutionSession && solutionSession.client : session.client;
    if (!client || client.closed) {
      throw new Error('sidecar is not running');
    }
    const result = session.solution
      ? await client.request('docs', { project: projectPath, tfm })
      : await client.request('docs', { tfm });
    state.status = 'loaded';
    state.analyzers = result.analyzers || [];
    state.docs = result.docs || [];
    state.error = null;
    provider.setTfmResult(projectPath, tfm, {
      analyzers: state.analyzers,
      docs: state.docs,
    });
    output.appendLine(
      `[${new Date().toLocaleTimeString()}] docs ${provider.labelFor(projectPath)} ${tfm} ` +
        `analyzers=${state.analyzers.length} docs=${state.docs.length} ${result.elapsedMs || 0}ms`
    );
    return state;
  })()
    .catch((error) => {
      state.status = 'error';
      state.error = error;
      provider.markTfmError(projectPath, tfm, error);
      output.appendLine(`[${projectPath}] ${tfm}: ${error.message || error}`);
      throw error;
    })
    .finally(() => {
      state.promise = null;
    });

  return state.promise;
}

function loadedTfmNames(session) {
  return [...session.tfmStates.entries()]
    .filter(([, state]) => state.status === 'loaded')
    .map(([tfm]) => tfm);
}

function applyTfmResult(session, result) {
  const state = session.tfmStates.get(result.tfm) || {
    status: 'loaded',
    promise: null,
    analyzers: [],
    docs: [],
    additionalFiles: [],
    error: null,
  };
  state.status = 'loaded';
  state.analyzers = result.analyzers || [];
  state.docs = result.docs || [];
  state.additionalFiles = result.additionalFiles || [];
  state.error = null;
  session.tfmStates.set(result.tfm, state);
  watchAdditionalFiles(session, state.additionalFiles);
  provider.setTfmResult(session.projectPath, result.tfm, {
    analyzers: state.analyzers,
    docs: state.docs,
  });
}

async function reloadProject(projectPath) {
  projectPath = normalizePath(projectPath);
  const session = sessionFor(projectPath);
  session.lastUsed = Date.now();

  if (session.status !== 'opened') {
    await ensureProjectOpened(projectPath);
    return;
  }

  const pending = [...session.tfmStates.values()]
    .map((state) => state.promise)
    .filter(Boolean);
  if (pending.length) {
    await Promise.allSettled(pending);
  }

  const tfms = loadedTfmNames(session);
  const client = session.solution ? solutionSession && solutionSession.client : session.client;
  if (!client || client.closed) {
    throw new Error('sidecar is not running');
  }

  if (session.solution) {
    const result = await client.request('reload', {
      targets: tfms.map((tfm) => ({ project: projectPath, tfm })),
    });
    updateSolutionProjects(result.projects);
    if (solutionSession) {
      const info = solutionSession.projects.get(projectPath);
      if (info) {
        session.tfms = info.tfms || session.tfms;
      }
    }
    provider.setProjectTfms(projectPath, session.tfms);
    const returned = new Set<string>();
    for (const item of result.results || []) {
      returned.add(item.tfm);
      applyTfmResult(session, item);
    }
    for (const tfm of tfms) {
      if (!returned.has(tfm) && session.tfms.includes(tfm)) {
        session.tfmStates.delete(tfm);
        ensureTfmDocs(projectPath, tfm).catch(() => {});
      }
    }
    for (const tfm of [...session.tfmStates.keys()]) {
      if (!session.tfms.includes(tfm)) {
        session.tfmStates.delete(tfm);
        provider.clearTfmContents(projectPath, tfm);
      }
    }
  } else {
    const result = await client.request('reload', { tfms });
    session.tfms = result.tfms || session.tfms;
    provider.setProjectTfms(projectPath, session.tfms);

    const returned = new Set<string>();
    for (const item of result.results || []) {
      returned.add(item.tfm);
      applyTfmResult(session, item);
    }
    for (const tfm of tfms) {
      if (!returned.has(tfm) && session.tfms.includes(tfm)) {
        session.tfmStates.delete(tfm);
        ensureTfmDocs(projectPath, tfm).catch(() => {});
      }
    }
    for (const tfm of [...session.tfmStates.keys()]) {
      if (!session.tfms.includes(tfm)) {
        session.tfmStates.delete(tfm);
        provider.clearTfmContents(projectPath, tfm);
      }
    }
  }

  output.appendLine(
    `[${new Date().toLocaleTimeString()}] reloaded ${provider.labelFor(projectPath)} ` +
      `tfms=${session.tfms.join(',')}`
  );
}

function watchAdditionalFiles(session, files: string[]): void {
  if (!config().autoRefresh) {
    return;
  }
  if (!session.additionalWatchers) {
    session.additionalWatchers = new Map();
  }
  for (const raw of files) {
    const file = normalizePath(raw);
    if (!file || session.additionalWatchers.has(file)) {
      continue;
    }
    session.additionalFiles?.add(file);
    try {
      const watcher = vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(path.dirname(file), path.basename(file))
      );
      const mark = () => {
        if (!config().autoRefresh) {
          return;
        }
        session.queuedReload = true;
        scheduleSessionRefresh(session);
      };
      watcher.onDidChange(mark);
      watcher.onDidCreate(mark);
      watcher.onDidDelete(mark);
      session.additionalWatchers.set(file, watcher);
    } catch {
      // best effort
    }
  }
}

function ensureWatchers(session) {
  if (session.watchers || !config().autoRefresh) {
    return;
  }

  const sourceWatcher = vscode.workspace.createFileSystemWatcher(
    new vscode.RelativePattern(session.dir, '**/*.cs')
  );
  sourceWatcher.onDidChange((uri) => queueFileForPath(uri.fsPath));
  sourceWatcher.onDidCreate((uri) => queueFileForPath(uri.fsPath));
  sourceWatcher.onDidDelete((uri) => queueReloadForPath(uri.fsPath));

  const projectWatcher = vscode.workspace.createFileSystemWatcher(
    new vscode.RelativePattern(session.dir, '**/*.{csproj,props,targets}')
  );
  projectWatcher.onDidChange((uri) => queueReloadForPath(uri.fsPath));
  projectWatcher.onDidCreate((uri) => queueReloadForPath(uri.fsPath));
  projectWatcher.onDidDelete((uri) => queueReloadForPath(uri.fsPath));

  const sdkWatcher = vscode.workspace.createFileSystemWatcher(
    new vscode.RelativePattern(session.dir, '**/global.json')
  );
  sdkWatcher.onDidChange(() => restartSession(session));
  sdkWatcher.onDidCreate(() => restartSession(session));
  sdkWatcher.onDidDelete(() => restartSession(session));

  session.watchers = [sourceWatcher, projectWatcher, sdkWatcher];
}

function disposeWatchers(session) {
  if (session.additionalWatchers) {
    for (const watcher of session.additionalWatchers.values()) {
      watcher.dispose();
    }
    session.additionalWatchers.clear();
  }
  if (session.additionalFiles) {
    session.additionalFiles.clear();
  }
  if (!session.watchers) {
    return;
  }
  for (const watcher of session.watchers) {
    watcher.dispose();
  }
  session.watchers = null;
}

function unloadSession(projectPath: string, options: any = {}) {
  projectPath = normalizePath(projectPath);
  const session = sessions.get(projectPath);
  if (!session) {
    return;
  }
  if (session.timer) {
    clearTimeout(session.timer);
  }
  disposeWatchers(session);
  if (session.client) {
    session.client.stop();
  }
  sessions.delete(projectPath);
  if (options.keepData) {
    provider.markProjectEvicted(projectPath);
  } else {
    provider.markProjectUnloaded(projectPath);
  }
}

function evictSessions(exceptPath) {
  const max = config().maxLoadedProjects;
  const active = projectFromActiveEditor();
  const candidates = [...sessions.values()].filter((session) => {
    if (
      (session.status !== 'opened' && session.status !== 'opening') ||
      session.projectPath === exceptPath ||
      session.projectPath === active ||
      session.promise ||
      session.inFlight
    ) {
      return false;
    }
    return ![...session.tfmStates.values()].some((state) => state.promise);
  });
  let loadedCount = [...sessions.values()].filter(
    (session) => session.status === 'opened'
  ).length;
  candidates.sort((a, b) => a.lastUsed - b.lastUsed);
  while (loadedCount > max && candidates.length) {
    const victim = candidates.shift();
    unloadSession(victim.projectPath, { keepData: true });
    loadedCount--;
  }
}

function collectProjectPaths(element) {
  if (!element) {
    return [];
  }
  if (element.kind === 'project') {
    return [element.projectPath];
  }
  if (element.kind === 'dir') {
    const paths = [];
    for (const child of element.children || []) {
      paths.push(...collectProjectPaths(child));
    }
    return paths;
  }
  return [];
}

function enqueuePreload(projectPaths: string[], front = false) {
  if (config().preload === 'none') {
    return;
  }
  const paths = [...new Set(projectPaths.map(normalizePath))].filter((projectPath) =>
    Boolean(provider.projectNode(projectPath))
  );
  const fresh = paths.filter((projectPath) => !preloadQueued.has(projectPath));
  if (!fresh.length) {
    return;
  }
  for (const projectPath of fresh) {
    preloadQueued.add(projectPath);
  }
  if (front) {
    preloadQueue.unshift(...fresh);
  } else {
    preloadQueue.push(...fresh);
  }
  pumpPreload();
}

function pumpPreload() {
  if (config().preload === 'none') {
    preloadQueue.length = 0;
    preloadQueued.clear();
    return;
  }
  const limit = config().preloadConcurrency;
  while (preloadActive < limit && preloadQueue.length) {
    const projectPath = preloadQueue.shift();
    preloadQueued.delete(projectPath);
    if (!provider.projectNode(projectPath)) {
      continue;
    }
    const session = sessions.get(projectPath);
    if (session && (session.status === 'opened' || session.status === 'opening')) {
      continue;
    }
    preloadActive++;
    ensureProjectOpened(projectPath)
      .catch(() => {})
      .finally(() => {
        preloadActive--;
        pumpPreload();
      });
  }
}

function seedPreload() {
  const mode = config().preload;
  if (mode === 'none') {
    return;
  }
  if (mode === 'all') {
    enqueuePreload([...provider.projectNodes.keys()]);
    return;
  }
  const paths = [];
  for (const root of provider.roots) {
    if (root.kind !== 'dir') {
      continue;
    }
    for (const child of root.children || []) {
      if (child.kind === 'project') {
        paths.push(child.projectPath);
      }
    }
  }
  enqueuePreload(paths);
}

function maybeSeedPreload() {
  if (preloadSeeded || !treeView || !treeView.visible) {
    return;
  }
  preloadSeeded = true;
  seedPreload();
}

function solutionKey() {
  return primarySolution
    ? primarySolution.path + '\u0000' + primarySolution.projects.join('|')
    : '';
}

function isSolutionProject(projectPath) {
  if (!config().solutionWorkspace || !primarySolution || solutionSession?.failed) {
    return false;
  }
  const normalized = normalizePath(projectPath);
  const session = sessions.get(normalized);
  if (session && session.solutionFallback) {
    return false;
  }
  return primarySolution.projectSet.has(normalized);
}

function resetSolutionSession() {
  if (solutionReloadTimer) {
    clearTimeout(solutionReloadTimer);
    solutionReloadTimer = null;
  }
  if (solutionSession && solutionSession.client) {
    solutionSession.client.stop();
  }
  solutionSession = null;
  for (const session of sessions.values()) {
    if (session.solution) {
      session.status = 'idle';
      session.tfmStates.clear();
      session.solutionFallback = false;
    }
  }
}

function ensureSolutionOpened() {
  if (!config().solutionWorkspace || !primarySolution) {
    return Promise.reject(new Error('solution workspace is disabled'));
  }
  const settings = config();
  const key = solutionKey();
  if (
    solutionSession &&
    solutionSession.key === key &&
    solutionSession.status === 'opened' &&
    solutionSession.configuration === settings.configuration &&
    solutionSession.client &&
    !solutionSession.client.closed
  ) {
    return Promise.resolve(solutionSession);
  }
  if (solutionSession && solutionSession.promise) {
    return solutionSession.promise;
  }
  if (
    solutionSession &&
    (solutionSession.key !== key ||
      solutionSession.configuration !== settings.configuration ||
      (solutionSession.client && solutionSession.client.closed))
  ) {
    resetSolutionSession();
  }
  if (!solutionSession) {
    solutionSession = {
      key,
      client: null,
      status: 'idle',
      promise: null,
      projects: new Map(),
      configuration: settings.configuration,
      failed: false,
    };
  }

  solutionSession.status = 'opening';
  solutionSession.promise = (async () => {
    solutionSession.client = new SidecarClient({
      sidecarPath: resolveSidecarPath(settings.sidecarPath),
      dotnetPath: settings.dotnetPath,
      cwd: path.dirname(primarySolution.path),
      maxBytes: settings.maxBufferMB * 1024 * 1024,
      timeoutMs: settings.timeoutMs,
      mode: '--solution-daemon',
      onStderr: (text) => output.append(text),
    });
    await solutionSession.client.start();
    const result = await solutionSession.client.request('openSolution', {
      solution: primarySolution.path,
      configuration: settings.configuration,
      projects: primarySolution.projects,
    });
    solutionSession.projects = new Map();
    for (const info of result.projects || []) {
      solutionSession.projects.set(normalizePath(info.path), {
        name: info.name,
        tfms: info.tfms || [],
      });
    }
    solutionSession.status = 'opened';
    updateSolutionProjects(result.projects);
    output.appendLine(
      `[${new Date().toLocaleTimeString()}] solution opened: ` +
        `${solutionSession.projects.size} project(s) ${result.elapsedMs || 0}ms`
    );
    return solutionSession;
  })()
    .catch((error) => {
      if (solutionSession) {
        solutionSession.status = 'error';
        solutionSession.failed = true;
        if (solutionSession.client) {
          solutionSession.client.stop();
        }
      }
      output.appendLine(`solution open failed: ${error.stack || error}`);
      throw error;
    })
    .finally(() => {
      if (solutionSession) {
        solutionSession.promise = null;
      }
    });

  return solutionSession.promise;
}

function updateSolutionProjects(projects) {
  if (!solutionSession || !Array.isArray(projects)) {
    return;
  }
  const map = new Map();
  for (const info of projects) {
    map.set(normalizePath(info.path), {
      name: info.name,
      tfms: info.tfms || [],
    });
  }
  solutionSession.projects = map;
  for (const [projectPath, info] of map) {
    if (provider.projectNode(projectPath)) {
      provider.setProjectTfms(projectPath, info.tfms);
    }
  }
}

function maybeStartSolution() {
  if (!config().solutionWorkspace || !primarySolution) {
    return;
  }
  if (!treeView || !treeView.visible) {
    return;
  }
  ensureSolutionOpened().catch(() => {});
}

async function restartSession(session) {
  const projectPath = session.projectPath;
  if (session.solution) {
    resetSolutionSession();
    for (const other of sessions.values()) {
      if (other.solution) {
        other.status = 'idle';
        other.tfmStates.clear();
      }
    }
    await ensureProjectOpened(projectPath).catch((error) => {
      output.appendLine(`restart failed for ${projectPath}: ${error.message || error}`);
    });
    return;
  }
  unloadSession(projectPath);
  await ensureProjectOpened(projectPath).catch((error) => {
    output.appendLine(`restart failed for ${projectPath}: ${error.message || error}`);
  });
}

function scheduleSolutionReload() {
  if (solutionReloadTimer) {
    clearTimeout(solutionReloadTimer);
  }
  solutionReloadTimer = setTimeout(async () => {
    solutionReloadTimer = null;
    if (!solutionSession || solutionSession.status !== 'opened' || !solutionSession.client) {
      return;
    }
    const targets = [];
    for (const session of sessions.values()) {
      if (!session.solution) {
        continue;
      }
      for (const tfm of loadedTfmNames(session)) {
        targets.push({ project: session.projectPath, tfm });
      }
    }
    try {
      const result = await solutionSession.client.request('reload', { targets });
      updateSolutionProjects(result.projects);
      for (const session of sessions.values()) {
        if (!session.solution) {
          continue;
        }
        const info = solutionSession.projects.get(session.projectPath);
        if (info) {
          session.tfms = info.tfms || session.tfms;
        }
        session.status = 'opened';
        session.tfmStates.clear();
        provider.setProjectTfms(session.projectPath, session.tfms);
      }
      for (const item of result.results || []) {
        const session = sessions.get(normalizePath(item.project));
        if (session && session.solution) {
          applyTfmResult(session, item);
        }
      }
      output.appendLine(
        `[${new Date().toLocaleTimeString()}] solution reloaded after project change`
      );
    } catch (error) {
      output.appendLine(`solution reload failed: ${error.message || error}`);
    }
  }, 2000);
}

function queueDocument(document) {
  if (!config().autoRefresh || document.uri.scheme !== 'file') {
    return;
  }
  const filePath = normalizePath(document.uri.fsPath);
  if (!isSourceFile(filePath)) {
    return;
  }
  const session = ownerSessionFor(filePath) || solutionSessionForPath(filePath);
  if (!session) {
    return;
  }
  session.queuedFiles.set(filePath, document.getText());
  for (const tfm of loadedTfmNames(session)) {
    session.refreshTfms.add(tfm);
  }
  scheduleSessionRefresh(session);
}

function queueFileForPath(fsPath) {
  fsPath = normalizePath(fsPath);
  if (!config().autoRefresh || !isSourceFile(fsPath) || isIgnored(fsPath)) {
    return;
  }
  const session = ownerSessionFor(fsPath) || solutionSessionForPath(fsPath);
  if (!session) {
    return;
  }
  try {
    const open = vscode.workspace.textDocuments.find((document) => document.uri.fsPath === fsPath);
    session.queuedFiles.set(fsPath, open ? open.getText() : fs.readFileSync(fsPath, 'utf8'));
    for (const tfm of loadedTfmNames(session)) {
      session.refreshTfms.add(tfm);
    }
    scheduleSessionRefresh(session);
  } catch {
    queueReloadForPath(fsPath);
  }
}

function queueReloadForPath(fsPath) {
  if (!config().autoRefresh) {
    return;
  }
  fsPath = normalizePath(fsPath);
  if (isIgnored(fsPath) || suppressedProjectEvents.has(fsPath)) {
    return;
  }
  const changedDir = isDirectory(fsPath) ? fsPath : path.dirname(fsPath);
  for (const session of sessions.values()) {
    if (session.status !== 'opened') {
      continue;
    }
    if (session.projectPath === fsPath) {
      session.queuedReload = true;
      scheduleSessionRefresh(session);
      continue;
    }
    if (isInside(session.dir, fsPath) || isInside(changedDir, session.dir)) {
      session.queuedReload = true;
      scheduleSessionRefresh(session);
    }
  }

  if (
    config().solutionWorkspace &&
    solutionSession &&
    solutionSession.status === 'opened' &&
    /\.(csproj|props|targets)$/i.test(fsPath)
  ) {
    scheduleSolutionReload();
  }
}

function scheduleSessionRefresh(session) {
  if (session.timer) {
    clearTimeout(session.timer);
  }
  session.timer = setTimeout(() => {
    session.timer = null;
    flushSession(session);
  }, config().refreshDebounceMs);
}

async function flushSession(session) {
  const client = session.solution ? solutionSession && solutionSession.client : session.client;
  if (!client || client.closed) {
    session.queuedFiles.clear();
    session.queuedReload = false;
    session.refreshTfms.clear();
    return;
  }
  if (!config().autoRefresh) {
    session.queuedFiles.clear();
    session.queuedReload = false;
    session.refreshTfms.clear();
    return;
  }
  if (session.promise || session.inFlight) {
    session.dirty = true;
    return;
  }

  const pending = [...session.tfmStates.values()]
    .map((state) => state.promise)
    .filter(Boolean);
  if (pending.length) {
    await Promise.allSettled(pending);
  }

  const files = [...session.queuedFiles.entries()].map(([filePath, text]) => ({
    path: filePath,
    text,
  }));
  const reload = session.queuedReload;
  const tfms = [...session.refreshTfms].filter(
    (tfm) => session.tfmStates.get(tfm)?.status === 'loaded'
  );
  session.queuedFiles.clear();
  session.queuedReload = false;
  session.refreshTfms.clear();
  if (!files.length && !reload) {
    return;
  }

  session.inFlight = true;
  try {
    if (session.solution) {
      const targets = tfms.map((tfm) => ({ project: session.projectPath, tfm }));
      if (reload) {
        const result = await client.request('reload', { targets });
        updateSolutionProjects(result.projects);
        if (solutionSession) {
          const info = solutionSession.projects.get(session.projectPath);
          if (info) {
            session.tfms = info.tfms || session.tfms;
          }
        }
        provider.setProjectTfms(session.projectPath, session.tfms);
        for (const item of result.results || []) {
          applyTfmResult(session, item);
        }
        for (const tfm of [...session.tfmStates.keys()]) {
          if (!session.tfms.includes(tfm)) {
            session.tfmStates.delete(tfm);
            provider.clearTfmContents(session.projectPath, tfm);
          }
        }
      } else if (!tfms.length) {
        await client.request('update', { files, applyOnly: true });
      } else {
        const result = await client.request('update', { files, targets });
        updateSolutionProjects(result.projects);
        if (solutionSession) {
          const info = solutionSession.projects.get(session.projectPath);
          if (info) {
            session.tfms = info.tfms || session.tfms;
          }
        }
        for (const item of result.results || []) {
          applyTfmResult(session, item);
        }
      }
    } else if (reload) {
      const result = await client.request('reload', { tfms });
      session.tfms = result.tfms || session.tfms;
      provider.setProjectTfms(session.projectPath, session.tfms);
      for (const item of result.results || []) {
        applyTfmResult(session, item);
      }
      for (const tfm of [...session.tfmStates.keys()]) {
        if (!session.tfms.includes(tfm)) {
          session.tfmStates.delete(tfm);
          provider.clearTfmContents(session.projectPath, tfm);
        }
      }
    } else if (!tfms.length) {
      await client.request('update', { files, applyOnly: true });
    } else {
      const result = await client.request('update', { files, tfms });
      for (const item of result.results || []) {
        applyTfmResult(session, item);
      }
    }
    session.lastUsed = Date.now();
    output.appendLine(
      `[${new Date().toLocaleTimeString()}] refreshed ${provider.labelFor(session.projectPath)} ` +
        `tfms=${tfms.join(',') || '(workspace only)'}`
    );
  } catch (error) {
    output.appendLine(
      `[${session.projectPath}] auto-refresh failed: ${error.message || error}`
    );
  } finally {
    session.inFlight = false;
    if (session.dirty || session.queuedFiles.size || session.queuedReload) {
      session.dirty = false;
      scheduleSessionRefresh(session);
    }
  }
}

function ownerSessionFor(fsPath) {
  if (isIgnored(fsPath)) {
    return null;
  }
  let best = null;
  for (const session of sessions.values()) {
    if (session.status !== 'opened') {
      continue;
    }
    if (!isInside(session.dir, fsPath)) {
      continue;
    }
    if (!best || session.dir.length > best.dir.length) {
      best = session;
    }
  }
  return best;
}

function solutionSessionForPath(fsPath) {
  if (
    !config().solutionWorkspace ||
    !solutionSession ||
    solutionSession.status !== 'opened' ||
    !primarySolution
  ) {
    return null;
  }
  let best = null;
  for (const projectPath of primarySolution.projects) {
    const dir = path.dirname(projectPath);
    if (!isInside(dir, fsPath)) {
      continue;
    }
    if (!best || dir.length > best.dir.length) {
      best = { projectPath, dir };
    }
  }
  if (!best) {
    return null;
  }
  const session = sessionFor(best.projectPath);
  if (!session.solution) {
    session.solution = true;
    const info = solutionSession.projects.get(best.projectPath);
    session.tfms = info ? info.tfms : [];
    session.status = 'opened';
  }
  return session;
}

async function show(arg: any = undefined): Promise<void> {
  try {
    const projectPath = await resolveProject(arg);
    if (projectPath) {
      const node = provider.projectNode(projectPath);
      if (!node) {
        vscode.window.showWarningMessage(
          `Roslyn Generated Explorer: ${path.basename(projectPath)} is not part of the visible solution tree. ` +
            'Enable roslynGeneratedExplorer.showUnlistedProjects to include it.'
        );
      } else {
        await ensureProjectOpened(projectPath);
        await treeView.reveal(node, { expand: true, select: true, focus: true });
      }
    }
    await vscode.commands.executeCommand(`${VIEW_ID}.focus`);
  } catch (error) {
    output.appendLine(String(error && error.stack ? error.stack : error));
    vscode.window.showErrorMessage(`Roslyn Generated Explorer: ${error.message || error}`);
  }
}

async function refresh(arg) {
  const projectPath =
    (arg && arg.projectPath) ||
    (treeView.selection[0] && treeView.selection[0].projectPath) ||
    projectFromActiveEditor() ||
    (sessions.size === 1 ? [...sessions.keys()][0] : null);

  if (!projectPath) {
    await show();
    return;
  }
  if (!provider.projectNode(projectPath)) {
    await show(projectPath);
    return;
  }

  try {
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Roslyn Generated Explorer: reloading ${path.basename(projectPath)}`,
        cancellable: false,
      },
      async () => {
        await reloadProject(projectPath);
      }
    );
  } catch (error) {
    output.appendLine(String(error && error.stack ? error.stack : error));
    vscode.window.showErrorMessage(`Roslyn Generated Explorer: ${error.message || error}`);
  }
}

function unload(arg) {
  const projectPath =
    (arg && arg.projectPath) ||
    (treeView.selection[0] && treeView.selection[0].projectPath);
  if (projectPath) {
    unloadSession(projectPath);
  }
}

async function resolveProject(arg) {
  if (typeof arg === 'string' && arg.endsWith('.csproj')) {
    return normalizePath(arg);
  }
  if (arg && arg.fsPath && arg.fsPath.endsWith('.csproj')) {
    return normalizePath(arg.fsPath);
  }

  const active = projectFromActiveEditor();
  if (active && provider.projectNode(active)) {
    return active;
  }

  if (treeView.selection[0] && treeView.selection[0].projectPath) {
    return treeView.selection[0].projectPath;
  }

  if (
    discoveredProjects.length === 1 &&
    provider.projectNode(discoveredProjects[0])
  ) {
    return discoveredProjects[0];
  }

  return null;
}

function findProjectFor(filePath) {
  if (!filePath) {
    return null;
  }
  let dir = path.dirname(filePath);
  const root = path.parse(dir).root;
  while (true) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return null;
    }
    const project = entries.find((entry) => entry.isFile() && entry.name.endsWith('.csproj'));
    if (project) {
      return normalizePath(path.join(dir, project.name));
    }
    if (dir === root) {
      return null;
    }
    dir = path.dirname(dir);
  }
}

function isSourceFile(fsPath) {
  return fsPath.toLowerCase().endsWith('.cs');
}

function normalizePath(value) {
  return path.resolve(value);
}

function isIgnored(fsPath) {
  return fsPath
    .split(/[\\/]/)
    .some((part) => IGNORED_SEGMENTS.has(part));
}

function isDirectory(fsPath) {
  try {
    return fs.statSync(fsPath).isDirectory();
  } catch {
    return false;
  }
}

function isInside(parent, child) {
  const normalize = (value) =>
    process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
  const parentPath = normalize(parent);
  const childPath = normalize(child);
  return childPath === parentPath || childPath.startsWith(parentPath + path.sep);
}

function onConfigurationChanged(event) {
  if (!event.affectsConfiguration('rge')) {
    return;
  }
  if (
    event.affectsConfiguration('roslynGeneratedExplorer.maxDepth') ||
    event.affectsConfiguration('roslynGeneratedExplorer.otherSolutions') ||
    event.affectsConfiguration('roslynGeneratedExplorer.showUnlistedProjects')
  ) {
    scheduleDiscovery();
  }

  if (event.affectsConfiguration('roslynGeneratedExplorer.csharpSemantics')) {
    if (!config().csharpSemantics) {
      provider.materialized.clear();
      removeExtensionTargets().catch(() => {});
    }
  }

  if (
    event.affectsConfiguration('roslynGeneratedExplorer.cache') ||
    event.affectsConfiguration('roslynGeneratedExplorer.cacheMaxMB')
  ) {
    cache.enabled = config().cache && Boolean(cache.root);
    if (cache.enabled) {
      cache.prune(config().cacheMaxMB * 1024 * 1024);
    }
  }

  if (
    event.affectsConfiguration('roslynGeneratedExplorer.preload') ||
    event.affectsConfiguration('roslynGeneratedExplorer.preloadConcurrency')
  ) {
    if (config().preload === 'none') {
      preloadQueue.length = 0;
      preloadQueued.clear();
      preloadSeeded = false;
    } else {
      preloadSeeded = false;
      maybeSeedPreload();
      pumpPreload();
    }
  }
  if (event.affectsConfiguration('roslynGeneratedExplorer.autoRefresh')) {
    for (const session of sessions.values()) {
      if (config().autoRefresh) {
        ensureWatchers(session);
      } else {
        disposeWatchers(session);
        session.queuedFiles.clear();
        session.queuedReload = false;
        session.refreshTfms.clear();
      }
    }
  }

  const clientSettings = [
    'sidecarPath',
    'dotnetPath',
    'configuration',
    'maxBufferMB',
    'requestTimeoutMs',
    'solutionWorkspace',
  ].some((key) => event.affectsConfiguration(`roslynGeneratedExplorer.${key}`));

  if (clientSettings) {
    const active = projectFromActiveEditor();
    resetSolutionSession();
    for (const projectPath of [...sessions.keys()]) {
      unloadSession(projectPath);
    }
    if (active) {
      ensureProjectOpened(active).catch(() => {});
    }
  }

  if (event.affectsConfiguration('roslynGeneratedExplorer.maxLoadedProjects')) {
    evictSessions(null);
  }
}

function config(): Config {
  const configuration = vscode.workspace.getConfiguration('roslynGeneratedExplorer');
  return {
    sidecarPath: configuration.get('sidecarPath'),
    dotnetPath: configuration.get('dotnetPath') || 'dotnet',
    configuration: configuration.get('configuration') || 'Debug',
    autoRefresh: configuration.get('autoRefresh') !== false,
    refreshDebounceMs: Math.max(0, configuration.get('refreshDebounceMs') ?? 350),
    maxBufferMB: Math.max(1, configuration.get('maxBufferMB') ?? 256),
    timeoutMs: Math.max(1000, configuration.get('requestTimeoutMs') ?? 120000),
    maxLoadedProjects: Math.max(1, configuration.get('maxLoadedProjects') ?? 4),
    maxDepth: Math.max(1, configuration.get('maxDepth') ?? 16),
    autoLoadActiveProject: configuration.get('autoLoadActiveProject') !== false,
    otherSolutions: configuration.get('otherSolutions') === true,
    showUnlistedProjects: configuration.get('showUnlistedProjects') === true,
    preload: configuration.get('preload') || 'visible',
    preloadConcurrency: Math.max(1, configuration.get('preloadConcurrency') ?? 2),
    cache: configuration.get('cache') !== false,
    cacheMaxMB: Math.max(1, configuration.get('cacheMaxMB') ?? 256),
    solutionWorkspace: configuration.get('solutionWorkspace') !== false,
    csharpSemantics: configuration.get('csharpSemantics') !== false,
  };
}

export async function deactivate(): Promise<void> {
  preloadQueue.length = 0;
  preloadQueued.clear();
  if (solutionReloadTimer) {
    clearTimeout(solutionReloadTimer);
    solutionReloadTimer = null;
  }
  if (solutionSession && solutionSession.client) {
    solutionSession.client.stop();
    solutionSession = null;
  }
  for (const projectPath of [...sessions.keys()]) {
    unloadSession(projectPath);
  }
  if (discoveryTimer) {
    clearTimeout(discoveryTimer);
  }
  if (activeLoadTimer) {
    clearTimeout(activeLoadTimer);
  }
  await removeExtensionTargets();
  await cache.flush();
}
