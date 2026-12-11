import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import path from 'node:path';

export default defineConfig({
  root: path.resolve(__dirname, 'src'),
  base: './',
  plugins: [vue()],
  resolve: {
    alias: {
      // 强制 runtime-only 构建，确保与生产行为一致（全项目使用 h() 渲染函数）
      vue: 'vue/dist/vue.runtime.esm-bundler.js',
    },
  },
  build: {
    outDir: path.resolve(__dirname, 'dist'),
    emptyOutDir: true,
    target: 'chrome130',
    sourcemap: false,
    // 关闭模板编译器
    rollupOptions: {
      output: {
        manualChunks: undefined,
      },
    },
  },
  define: {
    __VUE_OPTIONS_API__: 'true',
    __VUE_PROD_DEVTOOLS__: 'false',
    __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false',
  },
  server: {
    port: 5174,
    strictPort: true,
    host: '127.0.0.1',
  },
});
