/// <reference types="vite/client" />

// Window globals (helm, gamepadCli, sessionStore, helmPlatform) are declared in src/electron/preload.ts.
import type {} from '../src/electron/preload';

declare module '*.vue' {
  import type { DefineComponent } from 'vue';
  const component: DefineComponent<{}, {}, any>;
  export default component;
}

