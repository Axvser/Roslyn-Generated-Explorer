import type * as vscode from 'vscode';
import type { SidecarClient } from './sidecarClient';

export interface Config {
  sidecarPath: string;
  dotnetPath: string;
  configuration: string;
  autoRefresh: boolean;
  refreshDebounceMs: number;
  maxBufferMB: number;
  timeoutMs: number;
  maxLoadedProjects: number;
  maxDepth: number;
  autoLoadActiveProject: boolean;
  otherSolutions: boolean;
  showUnlistedProjects: boolean;
  preload: 'none' | 'visible' | 'all';
  preloadConcurrency: number;
  cache: boolean;
  cacheMaxMB: number;
  solutionWorkspace: boolean;
  csharpSemantics: boolean;
}

export interface GeneratedDoc {
  generatorAssembly: string;
  generatorType: string;
  hintName: string;
  fileName: string;
  path: string | null;
  content: string;
}

export interface TfmResult {
  tfm: string;
  analyzers: string[];
  docs: GeneratedDoc[];
  additionalFiles?: string[];
  elapsedMs: number;
  project?: string;
}

export interface SolutionProjectInfo {
  path: string;
  name: string;
  tfms: string[];
}

export interface ClassifiedSpan {
  start: number;
  length: number;
  type: string;
}

export interface SidecarResponse {
  id?: number;
  ok?: boolean;
  project?: string;
  tfm?: string;
  reason?: string;
  elapsedMs?: number;
  tfms?: string[];
  analyzers?: string[];
  docs?: GeneratedDoc[];
  results?: TfmResult[];
  projects?: SolutionProjectInfo[];
  spans?: ClassifiedSpan[];
  error?: string;
  reloaded?: boolean;
}

export interface DocInfo {
  projectPath: string;
  tfm: string;
  generatorAssembly: string;
  generatorType: string;
  hintName: string;
  path: string | null;
  fileName: string;
}

export interface TreeNode {
  kind: string;
  label?: string;
  children?: TreeNode[];
  [key: string]: any;
}

export interface RawNode {
  children: Map<string, RawNode>;
  projects: string[];
}

export interface TfmState {
  status: 'loading' | 'loaded' | 'error';
  promise: Promise<unknown> | null;
  analyzers: string[];
  docs: GeneratedDoc[];
  additionalFiles: string[];
  error: unknown;
}

export interface Session {
  projectPath: string;
  dir: string;
  client: SidecarClient | null;
  solution: boolean;
  solutionFallback: boolean;
  status: string;
  promise: Promise<unknown> | null;
  tfms: string[];
  tfmStates: Map<string, TfmState>;
  watchers: vscode.Disposable[] | null;
  timer: NodeJS.Timeout | null;
  queuedFiles: Map<string, string>;
  queuedReload: boolean;
  refreshTfms: Set<string>;
  inFlight: boolean;
  dirty: boolean;
  lastUsed: number;
  configuration: string;
  sidecarPath: string;
  dotnetPath: string;
  maxBufferMB: number;
  timeoutMs: number;
  [key: string]: any;
}

export interface SolutionSession {
  key: string;
  client: SidecarClient | null;
  status: string;
  promise: Promise<unknown> | null;
  projects: Map<string, { name: string; tfms: string[] }>;
  configuration: string;
  failed: boolean;
  [key: string]: any;
}

export interface PrimarySolution {
  path: string;
  projects: string[];
  projectSet: Set<string>;
}
