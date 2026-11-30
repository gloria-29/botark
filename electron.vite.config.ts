import { defineConfig } from 'electron-vite'
import { rendererAlias, rendererPlugins, sharedAlias } from './vite.shared.mts'

export default defineConfig({
  main: {
    resolve: { alias: sharedAlias },
    build: { minify: true }
  },
  preload: {
    resolve: { alias: sharedAlias },
    build: { minify: true }
  },
  renderer: {
    resolve: { alias: rendererAlias },
    plugins: rendererPlugins(),
    build: { minify: true }
  }
})
