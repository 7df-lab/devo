import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
const path = (value) => fileURLToPath(new URL(value, import.meta.url));
export default defineConfig({
  root: path('./'),
  plugins: [
    {
      name: 'skill-fixture-data-boundary',
      enforce: 'pre',
      resolveId(source, importer) {
        const owner = importer?.replaceAll('\\', '/');
        if ((source === '../../services/connection-manager' && owner?.includes('/components/sidebar/')) ||
            (source === './connection-manager' && owner?.endsWith('/services/worktree-service.ts'))) {
          return path('./sidebar-data.ts');
        }
        // These production modules only use pure Native item helpers, not transport.
        if (source === '@devo-ai/sdk/v2/client' &&
            ['/components/chat/session-task-list.tsx', '/atoms/messages.ts',
             '/components/chat/chat-turn.tsx', '/components/chat/turn-activity.tsx',
             '/components/chat/turn-activity-model.ts', '/atoms/derived/session-chat.ts'].some(suffix =>
              importer?.replaceAll('\\', '/').endsWith(suffix))) {
          return path('../packages/devo-ai-sdk/src/v2/native-item.ts');
        }
        if (source === '../../services/connection-manager' &&
            importer?.replaceAll('\\', '/').endsWith('/components/chat/skill-picker-dialog.tsx')) {
          return '\0skill-fixture-connection';
        }
      },
      load(id) {
        if (id === '\0skill-fixture-connection') {
          // The data boundary only handles the error fixture directory; other calls throw.
          return `export { getProjectClient } from ${JSON.stringify(path("./skill-error-data.ts"))};`;
        }
      },
    },
    react(), tailwindcss(),
  ],
  resolve: {
    alias: {
      '@devo/ui': path('../packages/ui/src'),
      '@devo-ai/sdk/v2/skills': path('../packages/devo-ai-sdk/src/v2/skills.ts'),
      '@': path('../src/renderer'),
    },
  },
  server: { host: '127.0.0.1', port: 1421, strictPort: true, fs: { allow: [path('../')] } },
  build: { outDir: 'dist' },
});
