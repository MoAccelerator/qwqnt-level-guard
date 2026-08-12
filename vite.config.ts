import { defineConfig } from 'vite';
import { resolve } from 'node:path';
import { builtinModules } from 'node:module';
import viteCp from 'vite-plugin-cp';
import viteZipPack from 'unplugin-zip-pack/vite';
import Plugin from './package.json' with { type: 'json' };

const ROOT_DIR = import.meta.dirname;
const SRC_DIR = resolve(ROOT_DIR, './src');
const OUTPUT_DIR = resolve(ROOT_DIR, './dist');

const external = ['electron', ...builtinModules.flatMap(m => [m, `node:${m}`])];

const BaseConfig = defineConfig({
  root: ROOT_DIR,
  resolve: {
    alias: {
      '@': SRC_DIR,
    },
  },
});

const configs = {
  main: defineConfig({
    ...BaseConfig,

    build: {
      minify: true,
      outDir: resolve(OUTPUT_DIR, './main'),
      lib: {
        entry: resolve(SRC_DIR, './main/index.ts'),
        formats: [ 'es' ],

        fileName: () => 'index.js',
      },
      rolldownOptions: {
        external,
      },
      target: 'node23',
    },
  }),
  preload: defineConfig({
    ...BaseConfig,

    build: {
      minify: true,
      outDir: resolve(OUTPUT_DIR, './preload'),
      lib: {
        entry: resolve(SRC_DIR, './preload/index.ts'),
        formats: [ 'cjs' ],

        fileName: () => 'index.cjs',
      },
      rolldownOptions: {
        external,
      },
    },
  }),
  renderer: defineConfig({
    ...BaseConfig,

    plugins: [
      viteCp({
        targets: [{ src: './package.json', dest: 'dist' }],
      }),
      viteZipPack({
        in: OUTPUT_DIR,
        out: resolve(ROOT_DIR, `./${Plugin.name}.zip`),
      }),
    ],
    build: {
      minify: true,
      outDir: resolve(OUTPUT_DIR, './renderer'),
      lib: {
        entry: resolve(SRC_DIR, './renderer/index.ts'),
        formats: [ 'es' ],
        fileName: () => 'index.js',
      },
      rolldownOptions: {
        external,
      },
    },
  }),
};

export default defineConfig(({ mode }) => configs[mode as keyof typeof configs]);
