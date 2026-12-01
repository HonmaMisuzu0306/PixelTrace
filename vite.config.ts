import { defineConfig } from 'vite'

export default defineConfig({
  base: './',
  define: { 'process.env.NODE_ENV': JSON.stringify('production') },
  build: {
    target: 'chrome88',
    lib: { entry: 'src/panel/main.tsx', name: 'PixelTracePanel', formats: ['iife'], fileName: () => 'panel.js', cssFileName: 'panel' },
  }
})
