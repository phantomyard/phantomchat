import {defineConfig} from 'vitest/config';
import solidPlugin from 'vite-plugin-solid';
import handlebars from 'vite-plugin-handlebars';
import basicSsl from '@vitejs/plugin-basic-ssl';
import {visualizer} from 'rollup-plugin-visualizer';
import checker from 'vite-plugin-checker';
// import devtools from 'solid-devtools/vite'
import autoprefixer from 'autoprefixer';
import {resolve} from 'path';
import {existsSync, copyFileSync, readFileSync, writeFileSync} from 'fs';
import {ServerOptions} from 'vite';
import {watchLangFile} from './watch-lang.js';
import path from 'path';

const rootDir = resolve(__dirname);
const pkgVersion = JSON.parse(readFileSync(path.join(rootDir, 'package.json'), 'utf8')).version as string;
// Versioning scheme: 1.0.<build_number>. CI sets APP_VERSION=1.0.${github.run_number}
// (a monotonic, never-regressing build counter). Local/dev builds fall back to the
// package.json version. This single value feeds the in-app version, the /version and
// /version.json endpoints, and the sidebar update-available poll.
const appVersion = process.env.APP_VERSION || pkgVersion;
// Build number = the trailing segment of the 1.0.<build_number> scheme. This feeds
// App.build (import.meta.env.VITE_BUILD). It MUST be a finite integer: the state
// migration in loadState.ts compares state.build against this, and an undefined/NaN
// value makes that comparison always-true, re-running the migration (and wiping
// local-only state like filtersArr/folders) on every single boot.
const buildNumber = parseInt(appVersion.split('.').pop(), 10) || 0;
const certsDir = path.join(rootDir, 'certs');
const ENV_LOCAL_FILE_PATH = path.join(rootDir, '.env.local');
const LANG_PACK_LOCAL_FILE_PATH = path.join(rootDir, 'src', 'langPackLocalVersion.ts');

const isDEV = process.env.NODE_ENV === 'development';
if(!existsSync(LANG_PACK_LOCAL_FILE_PATH)) {
  copyFileSync(path.join(rootDir, 'src', 'langPackLocalVersion.example.ts'), LANG_PACK_LOCAL_FILE_PATH);
}

if(isDEV) {
  if(!existsSync(ENV_LOCAL_FILE_PATH)) {
    copyFileSync(path.join(rootDir, '.env.local.example'), ENV_LOCAL_FILE_PATH);
  }

  watchLangFile();
}

const handlebarsPlugin = handlebars({
  context: {
    title: 'PhantomChat',
    description: 'PhantomChat is a privacy-first messaging app with end-to-end encryption and anonymous relay-based delivery.',
    url: 'https://chat.phantomyard.ai/',
    origin: 'https://chat.phantomyard.ai/'
  }
});

const USE_SSL = process.env.VITE_SSL === 'true';
const USE_SIGNED_CERTS = USE_SSL && false;
const USE_SELF_SIGNED_CERTS = USE_SSL && !USE_SIGNED_CERTS;

// * mkdir certs; cd certs
// * mkcert web.telegram.org
// * chmod 644 web.telegram.org-key.pem
// * nano /etc/hosts
// * 127.0.0.1 web.telegram.org
const host = process.env.VITE_HOST ?? (USE_SSL ? 'web.telegram.org' : 'localhost');
const serverOptions: ServerOptions = {
  host,
  port: USE_SSL ? 443 : 8080,
  sourcemapIgnoreList(sourcePath, sourcemapPath) {
    return sourcePath.includes('node_modules') ||
      sourcePath.includes('logger') ||
      sourcePath.includes('eventListenerBase');
  },
  https: USE_SIGNED_CERTS ? {
    key: path.join(certsDir, (typeof host === 'string' ? host : 'web.telegram.org') + '-key.pem'),
    cert: path.join(certsDir, (typeof host === 'string' ? host : 'web.telegram.org') + '.pem')
  } : undefined
};

const SOLID_SRC_PATH = 'src/solid/packages/solid';
const SOLID_BUILT_PATH = 'src/vendor/solid';
const USE_SOLID_SRC = false;
const SOLID_PATH = USE_SOLID_SRC ? SOLID_SRC_PATH : SOLID_BUILT_PATH;
const USE_OWN_SOLID = existsSync(resolve(rootDir, SOLID_PATH));

const NO_MINIFY = false;
const BASIC_SSL_CONFIG: Parameters<typeof basicSsl>[0] = USE_SELF_SIGNED_CERTS ? {
  name: typeof host === 'string' ? host : undefined,
  certDir: certsDir
} : undefined;

const ADDITIONAL_ALIASES = {
  'solid-transition-group': resolve(rootDir, 'src/vendor/solid-transition-group'),
  '@components': resolve(rootDir, 'src/components'),
  '@helpers': resolve(rootDir, 'src/helpers'),
  '@hooks': resolve(rootDir, 'src/hooks'),
  '@stores': resolve(rootDir, 'src/stores'),
  '@lib': resolve(rootDir, 'src/lib'),
  '@appManagers': resolve(rootDir, 'src/lib/appManagers'),
  '@richTextProcessor': resolve(rootDir, 'src/lib/richTextProcessor'),
  '@environment': resolve(rootDir, 'src/environment'),
  '@customEmoji': resolve(rootDir, 'src/lib/customEmoji'),
  '@rlottie': resolve(rootDir, 'src/lib/rlottie'),
  '@config': resolve(rootDir, 'src/config'),
  '@vendor': resolve(rootDir, 'src/vendor'),
  '@layer': resolve(rootDir, 'src/layer'),
  '@types': resolve(rootDir, 'src/types'),
  '@': resolve(rootDir, 'src')
};

if(USE_OWN_SOLID) {
  console.log('using own solid', SOLID_PATH, 'built', !USE_SOLID_SRC);
} else {
  console.log('using original solid');
}

// Tests of the retired Electron shell and its packaging. PR checks skip them;
// they go away together with electron/.
const RETIRED_ELECTRON_TESTS = [
  'electron/**',
  'scripts/{after-install,merge-update-feed,restamp-update-feed}.test.ts',
  'src/tests/desktopCsp.test.ts',
  'src/tests/electronBuilderConfig.test.ts',
  'src/tests/electronSmoke{Cleanup,FirstWindowTimeout,OfflineProfile,StopAwaitsExit}.test.ts',
  'src/tests/{promote,publish}ReleaseScript.test.ts'
];

export default defineConfig({
  define: {
    'import.meta.env.VITE_VERSION': JSON.stringify(appVersion),
    'import.meta.env.VITE_VERSION_FULL': JSON.stringify(appVersion),
    'import.meta.env.VITE_BUILD': JSON.stringify(buildNumber),
    '__BUILD_VERSION__': JSON.stringify(appVersion)
  },
  plugins: [
    // Emit the version endpoints into the build output from the single appVersion
    // source. `version` (plain text) is polled by the sidebar update-available check;
    // `version.json` is a curlable health/release endpoint. Overwrites the static
    // public/version copy so the two can never drift.
    {
      name: 'phantomchat-version-emit',
      apply: 'build',
      closeBundle() {
        const outDir = path.join(rootDir, 'dist');
        if(!existsSync(outDir)) return;
        writeFileSync(path.join(outDir, 'version'), appVersion);
        writeFileSync(path.join(outDir, 'version.json'), JSON.stringify({
          version: appVersion,
          builtAt: new Date().toISOString()
        }) + '\n');
      }
    },
    // devtools({
    //   /* features options - all disabled by default */
    //   autoname: true // e.g. enable autoname
    // }),
    process.env.VITEST ? undefined : checker({
      typescript: true,
      eslint: {
        // for example, lint .ts and .tsx
        lintCommand: 'eslint "./src/**/*.{ts,tsx}" --ignore-pattern "/src/solid/*" --ignore-pattern "src/tests/**"',
        useFlatConfig: true
      }
    }),
    solidPlugin(),
    handlebarsPlugin as any,
    USE_SELF_SIGNED_CERTS ? basicSsl(BASIC_SSL_CONFIG) : undefined,
    process.env.ANALYZE ? visualizer({
      gzipSize: true,
      template: 'treemap'
    }) : undefined
  ].filter(Boolean),
  test: {
    // include: ['**/*.{test,spec}.?(c|m)[jt]s?(x)'],
    exclude: [
      ...(process.env.SKIP_ELECTRON_TESTS ? RETIRED_ELECTRON_TESTS : []),
      '**/node_modules/**',
      '**/.channel-build/**',
      '**/dist/**',
      '**/cypress/**',
      '**/.{idea,git,cache,output,temp}/**',
      '**/{karma,rollup,webpack,vite,vitest,jest,ava,babel,nyc,cypress,tsup,build}.config.*',
      '**/solid/**',
      '**/src/tests/phantomchat/e2e-chat.test.ts',
      '**/src/tests/phantomchat/e2e-onboarding-integration.test.ts',
      '**/src/tests/phantomchat/e2e-ui-flow.test.ts',
      '**/src/tests/phantomchat/e2e-kind0-profile.test.ts',
      // Playwright E2E (imports @playwright/test + e2e/ browser helpers) that
      // lacks the e2e- prefix the rest of the list keyed on, so it slipped into
      // the unit run and crashed collection with "Playwright Test did not
      // expect test.describe()". Same browser-E2E tier as the e2e- files above.
      '**/src/tests/phantomchat/reactions-nip25.test.ts',
      '**/src/tests/phantomchat/i2p.test.ts',
      // Explorer browser/subprocess E2E: these launch Playwright Chromium or
      // spawn the `explorer:driver` (needs a running app server), so they
      // belong in a dedicated e2e job, not the jsdom unit gate. The 12 pure
      // explorer logic tests (ipc, selector-resolver, signature, …) still run.
      '**/src/tests/explorer/capture.test.ts',
      '**/src/tests/explorer/driver-intent.test.ts',
      '**/src/tests/explorer/expectations.test.ts',
      '**/src/tests/explorer/invariants.test.ts',
      '**/src/tests/explorer/mark-status.test.ts',
      '**/.gsd/**',
      '**/.worktrees/**',
      '**/.claude/**',
    ],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov'],
      include: ['src/**/*.ts'],
      exclude: ['**/*.d.ts', 'src/vendor/**']
    },
    environment: 'jsdom',
    testTransformMode: {web: ['.[jt]sx?$']},
    // deps: {registerNodeLoader: true},
    // Run each test file in its own isolated worker so global state
    // (crypto polyfills, relay sockets, jsdom) can't leak between files.
    // Previously threads/isolate were disabled for speed, but that caused
    // cross-file contamination (ERR_INVALID_ARG_TYPE in crypto, hook
    // timeout cascades in relay-pool). Correctness wins over a few seconds.
    threads: true,
    isolate: true,
    globals: true,
    setupFiles: ['./src/tests/setup.ts']
  },
  server: serverOptions,
  base: '',
  optimizeDeps: {
    entries: ['index.html']
  },
  build: {
    target: 'es2020',
    sourcemap: false,
    assetsDir: '',
    copyPublicDir: true,
    emptyOutDir: true,
    minify: NO_MINIFY ? false : undefined,
    rollupOptions: {
      output: {
        sourcemapIgnoreList: serverOptions.sourcemapIgnoreList
      }
      // input: {
      //   main: './index.html',
      //   sw: './src/index.service.ts'
      // }
    }
    // cssCodeSplit: true
  },
  worker: {
    format: 'es',
    plugins: () => [solidPlugin()]
  },
  css: {
    devSourcemap: true,
    postcss: {
      plugins: [
        autoprefixer({}) // add options if needed
      ]
    }
  },
  resolve: {
    // conditions: ['development', 'browser'],
    alias: USE_OWN_SOLID ? {
      'rxcore': resolve(rootDir, SOLID_PATH, 'web/core'),
      'solid-js/jsx-runtime': resolve(rootDir, SOLID_PATH, 'jsx'),
      'solid-js/web': resolve(rootDir, SOLID_PATH, 'web'),
      'solid-js/store': resolve(rootDir, SOLID_PATH, 'store'),
      'solid-js': resolve(rootDir, SOLID_PATH),
      ...ADDITIONAL_ALIASES
    } : ADDITIONAL_ALIASES
  }
});
