import { PRELOAD_API_DOMAINS, type PreloadApiDomain } from '../preload-api-contract.js';

type AnyFunction = (...args: any[]) => any;
export type PreloadMethodMap = Record<string, AnyFunction>;

export type DomainApi<
  TMethodMap extends PreloadMethodMap,
  TDomain extends PreloadApiDomain,
> = {
  [TMethod in (typeof PRELOAD_API_DOMAINS)[TDomain][number] as TMethod extends keyof TMethodMap
    ? TMethod
    : never]: TMethodMap[TMethod];
};

function pickDomainApi<TMethodMap extends PreloadMethodMap, TDomain extends PreloadApiDomain>(
  methodMap: TMethodMap,
  domain: TDomain,
): DomainApi<TMethodMap, TDomain> {
  return Object.fromEntries(
    PRELOAD_API_DOMAINS[domain].map((method) => [method, methodMap[method]]),
  ) as DomainApi<TMethodMap, TDomain>;
}

export const preloadDomainBuilders = {
  walkthrough: <TMethodMap extends PreloadMethodMap>(methodMap: TMethodMap) => pickDomainApi(methodMap, 'walkthrough'),
  app: <TMethodMap extends PreloadMethodMap>(methodMap: TMethodMap) => pickDomainApi(methodMap, 'app'),
  sessions: <TMethodMap extends PreloadMethodMap>(methodMap: TMethodMap) => pickDomainApi(methodMap, 'sessions'),
  grid: <TMethodMap extends PreloadMethodMap>(methodMap: TMethodMap) => pickDomainApi(methodMap, 'grid'),
  terminal: <TMethodMap extends PreloadMethodMap>(methodMap: TMethodMap) => pickDomainApi(methodMap, 'terminal'),
  delivery: <TMethodMap extends PreloadMethodMap>(methodMap: TMethodMap) => pickDomainApi(methodMap, 'delivery'),
  config: <TMethodMap extends PreloadMethodMap>(methodMap: TMethodMap) => pickDomainApi(methodMap, 'config'),
  tools: <TMethodMap extends PreloadMethodMap>(methodMap: TMethodMap) => pickDomainApi(methodMap, 'tools'),
  profiles: <TMethodMap extends PreloadMethodMap>(methodMap: TMethodMap) => pickDomainApi(methodMap, 'profiles'),
  projects: <TMethodMap extends PreloadMethodMap>(methodMap: TMethodMap) => pickDomainApi(methodMap, 'projects'),
  userTasks: <TMethodMap extends PreloadMethodMap>(methodMap: TMethodMap) => pickDomainApi(methodMap, 'userTasks'),
  mess: <TMethodMap extends PreloadMethodMap>(methodMap: TMethodMap) => pickDomainApi(methodMap, 'mess'),
  time: <TMethodMap extends PreloadMethodMap>(methodMap: TMethodMap) => pickDomainApi(methodMap, 'time'),
  skills: <TMethodMap extends PreloadMethodMap>(methodMap: TMethodMap) => pickDomainApi(methodMap, 'skills'),
  plans: <TMethodMap extends PreloadMethodMap>(methodMap: TMethodMap) => pickDomainApi(methodMap, 'plans'),
  contexts: <TMethodMap extends PreloadMethodMap>(methodMap: TMethodMap) => pickDomainApi(methodMap, 'contexts'),
  memory: <TMethodMap extends PreloadMethodMap>(methodMap: TMethodMap) => pickDomainApi(methodMap, 'memory'),
  attachments: <TMethodMap extends PreloadMethodMap>(methodMap: TMethodMap) => pickDomainApi(methodMap, 'attachments'),
  incoming: <TMethodMap extends PreloadMethodMap>(methodMap: TMethodMap) => pickDomainApi(methodMap, 'incoming'),
  scheduler: <TMethodMap extends PreloadMethodMap>(methodMap: TMethodMap) => pickDomainApi(methodMap, 'scheduler'),
  mqtt: <TMethodMap extends PreloadMethodMap>(methodMap: TMethodMap) => pickDomainApi(methodMap, 'mqtt'),
  factory: <TMethodMap extends PreloadMethodMap>(methodMap: TMethodMap) => pickDomainApi(methodMap, 'factory'),
  recycleBin: <TMethodMap extends PreloadMethodMap>(methodMap: TMethodMap) => pickDomainApi(methodMap, 'recycleBin'),
  runtimeGroups: <TMethodMap extends PreloadMethodMap>(methodMap: TMethodMap) => pickDomainApi(methodMap, 'runtimeGroups'),
  artifacts: <TMethodMap extends PreloadMethodMap>(methodMap: TMethodMap) => pickDomainApi(methodMap, 'artifacts'),
  peers: <TMethodMap extends PreloadMethodMap>(methodMap: TMethodMap) => pickDomainApi(methodMap, 'peers'),
  voice: <TMethodMap extends PreloadMethodMap>(methodMap: TMethodMap) => pickDomainApi(methodMap, 'voice'),
  chat: <TMethodMap extends PreloadMethodMap>(methodMap: TMethodMap) => pickDomainApi(methodMap, 'chat'),
  mobile: <TMethodMap extends PreloadMethodMap>(methodMap: TMethodMap) => pickDomainApi(methodMap, 'mobile'),
  patterns: <TMethodMap extends PreloadMethodMap>(methodMap: TMethodMap) => pickDomainApi(methodMap, 'patterns'),
  keyboard: <TMethodMap extends PreloadMethodMap>(methodMap: TMethodMap) => pickDomainApi(methodMap, 'keyboard'),
  dialog: <TMethodMap extends PreloadMethodMap>(methodMap: TMethodMap) => pickDomainApi(methodMap, 'dialog'),
  system: <TMethodMap extends PreloadMethodMap>(methodMap: TMethodMap) => pickDomainApi(methodMap, 'system'),
  update: <TMethodMap extends PreloadMethodMap>(methodMap: TMethodMap) => pickDomainApi(methodMap, 'update'),
  events: <TMethodMap extends PreloadMethodMap>(methodMap: TMethodMap) => pickDomainApi(methodMap, 'events'),
} satisfies Record<PreloadApiDomain, <TMethodMap extends PreloadMethodMap>(methodMap: TMethodMap) => object>;

export type HelmPreloadApi<TMethodMap extends PreloadMethodMap> = {
  [TDomain in PreloadApiDomain]: DomainApi<TMethodMap, TDomain>;
};

export function createPreloadDomains<TMethodMap extends PreloadMethodMap>(
  methodMap: TMethodMap,
): HelmPreloadApi<TMethodMap> {
  return Object.fromEntries(
    Object.entries(preloadDomainBuilders).map(([domain, buildDomain]) => [
      domain,
      buildDomain(methodMap),
    ]),
  ) as unknown as HelmPreloadApi<TMethodMap>;
}
