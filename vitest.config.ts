import path from 'node:path';
import fs from 'node:fs';
import { defineConfig, type Plugin } from 'vitest/config';

/**
 * NodeNext 风格相对导入（`./foo.js` → `./foo.ts`）在 Vitest/Vite 下的解析插件。
 * 仅在相邻位置存在对应 .ts 文件时改写为绝对路径，避免影响依赖包内的 .js 导入。
 */
function resolveTsJsExtension(): Plugin {
  return {
    name: 'deepviewer:resolve-ts-from-js-extension',
    enforce: 'pre',
    async resolveId(source, importer) {
      if (
        !importer ||
        !(source.startsWith('./') || source.startsWith('../')) ||
        !source.endsWith('.js')
      ) {
        return null;
      }
      const candidate = source.slice(0, -3) + '.ts';
      const absCandidate = path.resolve(path.dirname(importer), candidate);
      if (!fs.existsSync(absCandidate)) {
        return null;
      }
      return absCandidate;
    },
  };
}

export default defineConfig({
  plugins: [resolveTsJsExtension()],
  test: {
    include: ['packages/*/test/**/*.test.ts', 'packages/*/src/**/*.test.ts'],
    testTimeout: 30000,
    hookTimeout: 30000,
  },
});
